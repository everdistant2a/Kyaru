//! Pure, unit-testable `PauseManager` state machine coordinating multi-reason
//! game pause refcounting, `PauseSpan` tracking, atomic crash journal
//! persistence, startup recovery, and out-of-process watchdog guard lifecycle.

use std::collections::{BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;

use super::guard::{GuardClient, GuardMessage, GuardSpawnConfig};
use super::journal::{
    clear_journal, journal_path, read_journal, write_journal, PauseJournal, PAUSE_JOURNAL_VERSION,
};
use super::{
    CorkedAudioStream, DiscoverOutcome, PauseBackend, PauseReason, PauseSpan, PauseStatusSnapshot,
    RecoveryReport, ResumeResult, SuspendOutcome, SuspendedTarget, SystemPauseBackend,
};

const MAX_COMPLETED_SPANS: usize = 256;
/// Keep pause spans for at least 3 minutes so even the maximum 120s audio ring
/// window always has complete pause metadata.
const PAUSE_SPAN_HORIZON_MS: i64 = 180_000;

pub type PauseClock = Arc<dyn Fn() -> i64 + Send + Sync>;

fn system_clock() -> PauseClock {
    Arc::new(|| chrono::Utc::now().timestamp_millis())
}

pub struct PauseManager<B: PauseBackend = SystemPauseBackend> {
    backend: B,
    clock: PauseClock,
    journal_file: Option<PathBuf>,
    guard_config: Option<GuardSpawnConfig>,
    guard: Option<GuardClient>,
    active_reasons: BTreeSet<PauseReason>,
    target_pid: Option<u32>,
    suspended_targets: Vec<SuspendedTarget>,
    corked_audio: Vec<CorkedAudioStream>,
    paused_since_ms: Option<i64>,
    completed_spans: VecDeque<PauseSpan>,
    notice: Option<String>,
    recovered_pids: Vec<u32>,
}

impl std::fmt::Debug for PauseManager<SystemPauseBackend> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PauseManager")
            .field("target_pid", &self.target_pid)
            .field("active_reasons", &self.active_reasons)
            .field("suspended_count", &self.suspended_targets.len())
            .field("corked_audio_count", &self.corked_audio.len())
            .field("paused_since_ms", &self.paused_since_ms)
            .finish()
    }
}

impl PauseManager<SystemPauseBackend> {
    /// Creates a production `PauseManager` backed by the native OS backend,
    /// UTC wall clock, `<app_data_dir>/play/pause_journal.json`, and the
    /// out-of-process EOF watchdog helper.
    pub fn new(app_data_dir: PathBuf) -> Self {
        Self::with_backend(
            Some(app_data_dir),
            SystemPauseBackend,
            system_clock(),
            GuardSpawnConfig::default_for_current_exe(),
        )
    }
}

impl<B: PauseBackend> PauseManager<B> {
    /// Creates a `PauseManager` with injectable backend, clock, journal root,
    /// and optional watchdog guard configuration (used by tests and production).
    pub fn with_backend(
        app_data_dir: Option<PathBuf>,
        backend: B,
        clock: PauseClock,
        guard_config: Option<GuardSpawnConfig>,
    ) -> Self {
        Self {
            backend,
            clock,
            journal_file: app_data_dir.map(|dir| journal_path(&dir)),
            guard_config,
            guard: None,
            active_reasons: BTreeSet::new(),
            target_pid: None,
            suspended_targets: Vec::new(),
            corked_audio: Vec::new(),
            paused_since_ms: None,
            completed_spans: VecDeque::new(),
            notice: None,
            recovered_pids: Vec::new(),
        }
    }

    pub fn is_paused(&self) -> bool {
        !self.suspended_targets.is_empty()
    }

    pub fn has_reason(&self, reason: PauseReason) -> bool {
        self.active_reasons.contains(&reason)
    }

    pub fn active_reasons(&self) -> Vec<PauseReason> {
        self.active_reasons.iter().copied().collect()
    }

    pub fn target_pid(&self) -> Option<u32> {
        self.target_pid
    }

    pub fn dismiss_notice(&mut self) {
        self.notice = None;
        self.recovered_pids.clear();
    }

    pub fn status_snapshot(&self) -> PauseStatusSnapshot {
        PauseStatusSnapshot {
            paused: self.is_paused(),
            supported: self.backend.is_supported(),
            target_pid: self.target_pid,
            suspended_pids: self.suspended_targets.iter().map(|t| t.pid).collect(),
            active_reasons: self.active_reasons(),
            notice: self.notice.clone(),
            recovered_pids: self.recovered_pids.clone(),
            corked_audio: !self.corked_audio.is_empty(),
            paused_since_ms: self.paused_since_ms,
        }
    }

    /// Returns recent completed pause spans plus an open span up to the current
    /// clock timestamp if the target is currently paused.
    pub fn pause_spans(&self) -> Vec<PauseSpan> {
        let now = (self.clock)();
        let cutoff = now.saturating_sub(PAUSE_SPAN_HORIZON_MS);
        let mut out: Vec<PauseSpan> = self
            .completed_spans
            .iter()
            .copied()
            .filter(|s| s.is_valid() && s.end_ms > cutoff)
            .collect();
        if let Some(start) = self.paused_since_ms {
            if now > start {
                out.push(PauseSpan::new(start, now));
            }
        }
        out
    }

    /// Inspects `<app_data_dir>/play/pause_journal.json` on startup, verifies
    /// every recorded PID's live process start timestamp, resumes only verified
    /// matching PIDs (never signaling a recycled PID), uncorks any recorded
    /// audio streams, and clears the stale journal.
    pub fn recover_stale_journal(&mut self) -> RecoveryReport {
        let report = self.recover_stale_journal_inner();
        if !report.recovered_pids.is_empty() {
            self.recovered_pids = report.recovered_pids.clone();
        }
        if let Some(ref notice) = report.notice {
            self.notice = Some(notice.clone());
        }
        report
    }

    fn recover_stale_journal_inner(&self) -> RecoveryReport {
        let Some(ref path) = self.journal_file else {
            return RecoveryReport::default();
        };

        let journal = match read_journal(path) {
            Ok(Some(j)) => j,
            Ok(None) => return RecoveryReport::default(),
            Err(err) => {
                let _ = clear_journal(path);
                return RecoveryReport {
                    recovered_pids: Vec::new(),
                    skipped_pids: Vec::new(),
                    uncorked_streams: 0,
                    notice: Some(format!(
                        "Cleared unreadable pause recovery journal ({err})."
                    )),
                };
            }
        };

        let mut recovered_pids = Vec::new();
        let mut skipped_pids = Vec::new();
        for target in &journal.targets {
            match self.backend.resume_target(target) {
                ResumeResult::Resumed => recovered_pids.push(target.pid),
                ResumeResult::PidReusedOrExited | ResumeResult::Failed(_) => {
                    skipped_pids.push(target.pid)
                }
            }
        }
        let uncorked_streams = if journal.corked_audio.is_empty() {
            0
        } else {
            self.backend.uncork_audio_streams(&journal.corked_audio)
        };
        let _ = clear_journal(path);

        let notice = if !recovered_pids.is_empty() {
            let pid_list = recovered_pids
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            Some(format!(
                "Recovered and resumed previously paused game process(es) (PID {pid_list}) after an unexpected exit."
            ))
        } else {
            None
        };

        RecoveryReport {
            recovered_pids,
            skipped_pids,
            uncorked_streams,
            notice,
        }
    }

    /// Acquires a hold for `reason`. Suspends `target_pid` if not yet paused,
    /// or increments the hold set without double-suspending if already paused
    /// on the same target.
    pub fn acquire(
        &mut self,
        reason: PauseReason,
        target_pid: Option<u32>,
    ) -> PauseStatusSnapshot {
        // Already paused?
        if self.is_paused() {
            let switched_target = target_pid.is_some() && target_pid != self.target_pid;
            if !switched_target {
                self.active_reasons.insert(reason);
                return self.status_snapshot();
            }

            // Target PID changed while paused: resume old target first, preserving existing holds.
            let preserved_reasons = self.active_reasons.clone();
            self.resume_active_targets_internal();
            self.active_reasons.clear();

            let snap = self.start_fresh_suspend(reason, target_pid);
            if snap.paused {
                self.active_reasons.extend(preserved_reasons);
            }
            return self.status_snapshot();
        }

        self.start_fresh_suspend(reason, target_pid)
    }

    fn start_fresh_suspend(
        &mut self,
        reason: PauseReason,
        target_pid: Option<u32>,
    ) -> PauseStatusSnapshot {
        if !self.backend.is_supported() {
            let notice = match self.backend.discover_targets(target_pid.unwrap_or(0)) {
                DiscoverOutcome::Unsupported { notice } | DiscoverOutcome::Refused { notice } => {
                    notice
                }
                DiscoverOutcome::Ready { .. } => {
                    "Auto-pause is not supported on this platform.".into()
                }
            };
            self.notice = Some(notice);
            return self.status_snapshot();
        }

        let Some(pid) = target_pid else {
            self.notice = Some("No attached game process to pause.".into());
            return self.status_snapshot();
        };

        let (discovered_targets, discover_notice) = match self.backend.discover_targets(pid) {
            DiscoverOutcome::Ready { targets, notice } => (targets, notice),
            DiscoverOutcome::Refused { notice } | DiscoverOutcome::Unsupported { notice } => {
                self.notice = Some(notice);
                return self.status_snapshot();
            }
        };

        // Crash safety invariant: persist the atomic journal and arm the
        // out-of-process EOF watchdog *before* freezing any target process so
        // even a SIGKILL mid-suspend guarantees automatic resume.
        let now = (self.clock)();
        self.persist_journal(Some(pid), &discovered_targets, &[], now);
        self.arm_guard(&discovered_targets, &[]);

        match self.backend.suspend_targets(&discovered_targets) {
            SuspendOutcome::Suspended {
                targets,
                corked_audio,
                notice: suspend_notice,
            } => {
                if targets != discovered_targets || !corked_audio.is_empty() {
                    self.persist_journal(Some(pid), &targets, &corked_audio, now);
                    self.update_guard(&targets, &corked_audio);
                }
                self.target_pid = Some(pid);
                self.suspended_targets = targets;
                self.corked_audio = corked_audio;
                self.paused_since_ms = Some(now);
                self.active_reasons.insert(reason);
                self.notice = suspend_notice.or(discover_notice);
                self.status_snapshot()
            }
            SuspendOutcome::Refused { notice } | SuspendOutcome::Unsupported { notice } => {
                self.shutdown_guard_clean();
                self.clear_journal_file();
                self.notice = Some(notice);
                self.status_snapshot()
            }
        }
    }

    /// Releases a single hold `reason`. Resumes the game immediately once the
    /// final active reason clears.
    pub fn release(&mut self, reason: PauseReason) -> PauseStatusSnapshot {
        self.active_reasons.remove(&reason);
        if self.active_reasons.is_empty() && self.is_paused() {
            self.resume_active_targets_internal();
        }
        self.status_snapshot()
    }

    /// Sets `reason` active or inactive.
    pub fn set_reason(
        &mut self,
        reason: PauseReason,
        active: bool,
        target_pid: Option<u32>,
    ) -> PauseStatusSnapshot {
        if active {
            self.acquire(reason, target_pid)
        } else {
            self.release(reason)
        }
    }

    /// Toggles `reason` on or off.
    pub fn toggle_reason(
        &mut self,
        reason: PauseReason,
        target_pid: Option<u32>,
    ) -> PauseStatusSnapshot {
        if self.active_reasons.contains(&reason) {
            self.release(reason)
        } else {
            self.acquire(reason, target_pid)
        }
    }

    /// Manual escape hatch: clears every hold reason, resumes all suspended
    /// targets and any stale journal entries, uncorks audio, clears recovery
    /// warnings, and shuts down the watchdog guard cleanly.
    pub fn force_resume_all(&mut self) -> PauseStatusSnapshot {
        self.active_reasons.clear();
        self.resume_active_targets_internal();
        let _ = self.recover_stale_journal_inner();
        self.recovered_pids.clear();
        self.notice = None;
        self.status_snapshot()
    }

    fn resume_active_targets_internal(&mut self) {
        let now = (self.clock)();
        if let Some(start) = self.paused_since_ms.take() {
            if now > start {
                self.record_completed_span(PauseSpan::new(start, now), now);
            }
        }

        let targets = std::mem::take(&mut self.suspended_targets);
        for target in &targets {
            let _ = self.backend.resume_target(target);
        }

        let audio = std::mem::take(&mut self.corked_audio);
        if !audio.is_empty() {
            let _ = self.backend.uncork_audio_streams(&audio);
        }

        self.target_pid = None;
        self.shutdown_guard_clean();
        self.clear_journal_file();
    }

    fn record_completed_span(&mut self, span: PauseSpan, now_ms: i64) {
        if !span.is_valid() {
            return;
        }
        self.completed_spans.push_back(span);
        let cutoff = now_ms.saturating_sub(PAUSE_SPAN_HORIZON_MS);
        while let Some(front) = self.completed_spans.front() {
            if front.end_ms <= cutoff || self.completed_spans.len() > MAX_COMPLETED_SPANS {
                self.completed_spans.pop_front();
            } else {
                break;
            }
        }
    }

    fn persist_journal(
        &self,
        target_pid: Option<u32>,
        targets: &[SuspendedTarget],
        corked_audio: &[CorkedAudioStream],
        now_ms: i64,
    ) {
        let Some(ref path) = self.journal_file else {
            return;
        };
        let journal = PauseJournal {
            version: PAUSE_JOURNAL_VERSION,
            owner_pid: std::process::id(),
            updated_at_ms: now_ms,
            target_pid,
            targets: targets.to_vec(),
            corked_audio: corked_audio.to_vec(),
        };
        if let Err(err) = write_journal(path, &journal) {
            log::warn!("Failed writing pause crash journal {}: {err}", path.display());
        }
    }

    fn clear_journal_file(&self) {
        if let Some(ref path) = self.journal_file {
            if let Err(err) = clear_journal(path) {
                log::warn!("Failed clearing pause crash journal {}: {err}", path.display());
            }
        }
    }

    fn arm_guard(&mut self, targets: &[SuspendedTarget], corked_audio: &[CorkedAudioStream]) {
        let Some(ref cfg) = self.guard_config else {
            return;
        };
        if self.guard.is_none() {
            match GuardClient::spawn(cfg) {
                Ok(client) => self.guard = Some(client),
                Err(err) => {
                    log::warn!("Failed spawning pause watchdog guard: {err}");
                    return;
                }
            }
        }
        self.update_guard(targets, corked_audio);
    }

    fn update_guard(&mut self, targets: &[SuspendedTarget], corked_audio: &[CorkedAudioStream]) {
        let Some(guard) = self.guard.as_mut() else {
            return;
        };
        let msg = GuardMessage::SetTargets {
            targets: targets.to_vec(),
            corked_audio: corked_audio.to_vec(),
        };
        if let Err(err) = guard.send(&msg) {
            log::warn!("Failed updating pause watchdog guard: {err}");
        }
    }

    fn shutdown_guard_clean(&mut self) {
        if let Some(guard) = self.guard.take() {
            guard.clear_and_shutdown();
        }
    }
}

impl<B: PauseBackend> Drop for PauseManager<B> {
    fn drop(&mut self) {
        if self.is_paused() || self.guard.is_some() {
            self.active_reasons.clear();
            self.resume_active_targets_internal();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Mutex;

    use super::*;

    #[derive(Clone)]
    struct FakeBackend {
        supported: bool,
        state: Arc<Mutex<FakeState>>,
    }

    #[derive(Default)]
    struct FakeState {
        /// pid -> (start_time, name, optional refusal notice)
        procs: HashMap<u32, (u64, String, Option<String>)>,
        /// pid -> extra child PIDs discovered alongside root
        children: HashMap<u32, Vec<u32>>,
        suspended_calls: Vec<u32>,
        resumed_calls: Vec<u32>,
        corked_streams_for_pid: HashMap<u32, Vec<String>>,
        uncorked_streams: Vec<String>,
    }

    impl FakeBackend {
        fn new() -> Self {
            Self {
                supported: true,
                state: Arc::new(Mutex::new(FakeState::default())),
            }
        }

        fn unsupported() -> Self {
            Self {
                supported: false,
                state: Arc::new(Mutex::new(FakeState::default())),
            }
        }

        fn add_proc(&self, pid: u32, start_time: u64, name: &str) {
            self.state
                .lock()
                .unwrap()
                .procs
                .insert(pid, (start_time, name.into(), None));
        }

        fn add_refused_proc(&self, pid: u32, start_time: u64, name: &str, notice: &str) {
            self.state
                .lock()
                .unwrap()
                .procs
                .insert(pid, (start_time, name.into(), Some(notice.into())));
        }

        fn add_child(&self, parent: u32, child: u32) {
            self.state
                .lock()
                .unwrap()
                .children
                .entry(parent)
                .or_default()
                .push(child);
        }

        fn add_audio_stream(&self, pid: u32, stream_id: &str) {
            self.state
                .lock()
                .unwrap()
                .corked_streams_for_pid
                .entry(pid)
                .or_default()
                .push(stream_id.into());
        }

        fn suspended_calls(&self) -> Vec<u32> {
            self.state.lock().unwrap().suspended_calls.clone()
        }

        fn resumed_calls(&self) -> Vec<u32> {
            self.state.lock().unwrap().resumed_calls.clone()
        }

        fn uncorked_streams(&self) -> Vec<String> {
            self.state.lock().unwrap().uncorked_streams.clone()
        }
    }

    impl PauseBackend for FakeBackend {
        fn is_supported(&self) -> bool {
            self.supported
        }

        fn discover_targets(&self, target_pid: u32) -> DiscoverOutcome {
            if !self.supported {
                return DiscoverOutcome::Unsupported {
                    notice: "Auto-pause unsupported on test stub.".into(),
                };
            }
            let st = self.state.lock().unwrap();
            let Some((start_time, name, refusal)) = st.procs.get(&target_pid) else {
                return DiscoverOutcome::Refused {
                    notice: format!("PID {target_pid} not found."),
                };
            };
            if let Some(notice) = refusal {
                return DiscoverOutcome::Refused {
                    notice: notice.clone(),
                };
            }
            let mut targets = vec![SuspendedTarget {
                pid: target_pid,
                start_time: *start_time,
                name: Some(name.clone()),
            }];
            if let Some(kids) = st.children.get(&target_pid) {
                for &child in kids {
                    if let Some((ct, cname, None)) = st.procs.get(&child) {
                        targets.push(SuspendedTarget {
                            pid: child,
                            start_time: *ct,
                            name: Some(cname.clone()),
                        });
                    }
                }
            }
            DiscoverOutcome::Ready {
                targets,
                notice: None,
            }
        }

        fn suspend_targets(&self, targets: &[SuspendedTarget]) -> SuspendOutcome {
            let mut st = self.state.lock().unwrap();
            let mut corked = Vec::new();
            for t in targets {
                st.suspended_calls.push(t.pid);
                if let Some(ids) = st.corked_streams_for_pid.get(&t.pid).cloned() {
                    for id in ids {
                        corked.push(CorkedAudioStream {
                            pid: t.pid,
                            stream_id: id,
                        });
                    }
                }
            }
            SuspendOutcome::Suspended {
                targets: targets.to_vec(),
                corked_audio: corked,
                notice: None,
            }
        }

        fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult {
            let mut st = self.state.lock().unwrap();
            let Some((live_start, _, _)) = st.procs.get(&target.pid) else {
                return ResumeResult::PidReusedOrExited;
            };
            if *live_start != target.start_time {
                return ResumeResult::PidReusedOrExited;
            }
            st.resumed_calls.push(target.pid);
            ResumeResult::Resumed
        }

        fn uncork_audio_streams(&self, streams: &[CorkedAudioStream]) -> usize {
            let mut st = self.state.lock().unwrap();
            for s in streams {
                st.uncorked_streams.push(s.stream_id.clone());
            }
            streams.len()
        }

        fn process_start_time(&self, pid: u32) -> Option<u64> {
            self.state.lock().unwrap().procs.get(&pid).map(|p| p.0)
        }
    }

    fn make_clock(initial_ms: i64) -> (Arc<AtomicI64>, PauseClock) {
        let now = Arc::new(AtomicI64::new(initial_ms));
        let c = Arc::clone(&now);
        (now, Arc::new(move || c.load(Ordering::SeqCst)))
    }

    #[test]
    fn multi_reason_holds_refcount_cleanly_and_record_pause_spans() {
        let dir = tempfile::tempdir().expect("tempdir");
        let backend = FakeBackend::new();
        backend.add_proc(5000, 111, "vn.exe");
        backend.add_proc(5001, 112, "vn_worker.exe");
        backend.add_child(5000, 5001);
        backend.add_audio_stream(5000, "stream-7");

        let (now, clock) = make_clock(10_000);
        let mut mgr = PauseManager::with_backend(
            Some(dir.path().to_path_buf()),
            backend.clone(),
            clock,
            None,
        );

        // Acquire Lookup -> suspends 5000 + 5001 once and writes journal.
        let s1 = mgr.acquire(PauseReason::Lookup, Some(5000));
        assert!(s1.paused);
        assert_eq!(s1.suspended_pids, vec![5000, 5001]);
        assert_eq!(s1.active_reasons, vec![PauseReason::Lookup]);
        assert!(s1.corked_audio);
        assert_eq!(backend.suspended_calls(), vec![5000, 5001]);
        assert!(journal_path(dir.path()).exists());

        // Acquire RadialMenu, CropEditor, Manual while already paused -> no duplicate suspend!
        now.store(10_500, Ordering::SeqCst);
        mgr.acquire(PauseReason::RadialMenu, Some(5000));
        mgr.acquire(PauseReason::CropEditor, None);
        let s2 = mgr.acquire(PauseReason::Manual, Some(5000));
        assert_eq!(backend.suspended_calls(), vec![5000, 5001]);
        assert_eq!(
            s2.active_reasons,
            vec![
                PauseReason::Lookup,
                PauseReason::RadialMenu,
                PauseReason::CropEditor,
                PauseReason::Manual
            ]
        );
        // Open pause span reflects [10_000, 10_500].
        assert_eq!(mgr.pause_spans(), vec![PauseSpan::new(10_000, 10_500)]);

        // Releasing 3 of 4 reasons keeps game paused.
        mgr.release(PauseReason::Lookup);
        mgr.release(PauseReason::RadialMenu);
        let s3 = mgr.release(PauseReason::CropEditor);
        assert!(s3.paused);
        assert!(backend.resumed_calls().is_empty());

        // Releasing final reason resumes immediately, closes span, uncorks audio, clears journal.
        now.store(12_000, Ordering::SeqCst);
        let s4 = mgr.release(PauseReason::Manual);
        assert!(!s4.paused);
        assert!(s4.active_reasons.is_empty());
        assert_eq!(backend.resumed_calls(), vec![5000, 5001]);
        assert_eq!(backend.uncorked_streams(), vec!["stream-7"]);
        assert!(!journal_path(dir.path()).exists());
        assert_eq!(mgr.pause_spans(), vec![PauseSpan::new(10_000, 12_000)]);
    }

    #[test]
    fn startup_journal_recovery_resumes_verified_pid_and_rejects_recycled_pid() {
        let dir = tempfile::tempdir().expect("tempdir");
        let jpath = journal_path(dir.path());
        write_journal(
            &jpath,
            &PauseJournal {
                version: PAUSE_JOURNAL_VERSION,
                owner_pid: 99,
                updated_at_ms: 5_000,
                target_pid: Some(6000),
                targets: vec![
                    SuspendedTarget {
                        pid: 6000,
                        start_time: 55_555,
                        name: Some("vn.exe".into()),
                    },
                    SuspendedTarget {
                        pid: 6001,
                        start_time: 77_777, // stale timestamp; PID 6001 was recycled!
                        name: Some("old_child.exe".into()),
                    },
                ],
                corked_audio: vec![CorkedAudioStream {
                    pid: 6000,
                    stream_id: "12".into(),
                }],
            },
        )
        .expect("write stale journal");

        let backend = FakeBackend::new();
        backend.add_proc(6000, 55_555, "vn.exe"); // exact start_time match
        backend.add_proc(6001, 99_999, "unrelated.exe"); // recycled PID!

        let (_now, clock) = make_clock(20_000);
        let mut mgr = PauseManager::with_backend(
            Some(dir.path().to_path_buf()),
            backend.clone(),
            clock,
            None,
        );

        let report = mgr.recover_stale_journal();
        assert_eq!(report.recovered_pids, vec![6000]);
        assert_eq!(report.skipped_pids, vec![6001]);
        assert_eq!(report.uncorked_streams, 1);
        assert!(report.notice.is_some());
        assert_eq!(backend.resumed_calls(), vec![6000]);
        assert_eq!(backend.uncorked_streams(), vec!["12"]);
        assert!(!jpath.exists());

        let snap = mgr.status_snapshot();
        assert_eq!(snap.recovered_pids, vec![6000]);
        assert!(snap.notice.is_some());

        // Escape hatch clears recovered notice cleanly.
        let cleared = mgr.force_resume_all();
        assert!(cleared.recovered_pids.is_empty());
        assert!(cleared.notice.is_none());
    }

    #[test]
    fn refused_and_unsupported_targets_return_non_fatal_notice_without_holding_reason() {
        let backend = FakeBackend::new();
        backend.add_refused_proc(
            7000,
            100,
            "EasyAntiCheat.exe",
            "Auto-pause skipped: 'EasyAntiCheat.exe' (PID 7000) is protected by anti-cheat software.",
        );
        let (_now, clock) = make_clock(30_000);
        let mut mgr = PauseManager::with_backend(None, backend.clone(), clock, None);

        let snap = mgr.acquire(PauseReason::Lookup, Some(7000));
        assert!(!snap.paused);
        assert!(snap.active_reasons.is_empty());
        assert!(snap.notice.as_deref().unwrap_or("").contains("anti-cheat"));
        assert!(backend.suspended_calls().is_empty());

        let (_now2, clock2) = make_clock(30_000);
        let mut unsupported_mgr =
            PauseManager::with_backend(None, FakeBackend::unsupported(), clock2, None);
        let unsup = unsupported_mgr.acquire(PauseReason::Manual, Some(7000));
        assert!(!unsup.supported);
        assert!(!unsup.paused);
        assert!(unsup.notice.is_some());
    }

    #[test]
    fn force_resume_all_and_drop_always_resume_suspended_targets() {
        let dir = tempfile::tempdir().expect("tempdir");
        let backend = FakeBackend::new();
        backend.add_proc(8000, 333, "game.exe");
        let (now, clock) = make_clock(40_000);

        {
            let mut mgr = PauseManager::with_backend(
                Some(dir.path().to_path_buf()),
                backend.clone(),
                clock.clone(),
                None,
            );
            mgr.acquire(PauseReason::Lookup, Some(8000));
            mgr.acquire(PauseReason::Manual, Some(8000));
            now.store(41_000, Ordering::SeqCst);
            let snap = mgr.force_resume_all();
            assert!(!snap.paused);
            assert!(snap.active_reasons.is_empty());
            assert_eq!(backend.resumed_calls(), vec![8000]);

            // Pause again and drop manager without manual release.
            mgr.acquire(PauseReason::CropEditor, Some(8000));
            assert!(mgr.is_paused());
        }

        // Drop must have resumed PID 8000 a second time and cleared journal.
        assert_eq!(backend.resumed_calls(), vec![8000, 8000]);
        assert!(!journal_path(dir.path()).exists());
    }

    #[test]
    fn toggle_set_reason_and_target_switch_preserve_holds_cleanly() {
        let backend = FakeBackend::new();
        backend.add_proc(9001, 10, "game_a.exe");
        backend.add_proc(9002, 20, "game_b.exe");
        let (now, clock) = make_clock(50_000);
        let mut mgr = PauseManager::with_backend(None, backend.clone(), clock, None);

        // Toggle Manual ON
        let s1 = mgr.toggle_reason(PauseReason::Manual, Some(9001));
        assert!(s1.paused);
        assert_eq!(s1.target_pid, Some(9001));

        // Switch target PID while adding Lookup -> resumes 9001, suspends 9002, keeps both holds
        now.store(51_000, Ordering::SeqCst);
        let s2 = mgr.set_reason(PauseReason::Lookup, true, Some(9002));
        assert!(s2.paused);
        assert_eq!(s2.target_pid, Some(9002));
        assert_eq!(s2.active_reasons, vec![PauseReason::Lookup, PauseReason::Manual]);
        assert_eq!(backend.resumed_calls(), vec![9001]);

        // Toggle Manual OFF -> still paused because Lookup holds
        let s3 = mgr.toggle_reason(PauseReason::Manual, Some(9002));
        assert!(s3.paused);
        assert_eq!(s3.active_reasons, vec![PauseReason::Lookup]);

        // Release Lookup -> resumes 9002 and records both completed pause spans
        now.store(52_500, Ordering::SeqCst);
        let s4 = mgr.set_reason(PauseReason::Lookup, false, None);
        assert!(!s4.paused);
        assert_eq!(backend.resumed_calls(), vec![9001, 9002]);
        assert_eq!(
            mgr.pause_spans(),
            vec![PauseSpan::new(50_000, 51_000), PauseSpan::new(51_000, 52_500)]
        );
    }
}
