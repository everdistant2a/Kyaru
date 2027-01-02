//! Out-of-process EOF watchdog/guard helper for crash-safe game pause.
//!
//! When Kyaru suspends a target game, it spawns a lightweight guard child
//! connected over `stdin` pipe and streams newline-delimited JSON
//! [`GuardMessage`] updates containing the suspended `(pid, start_time)` list
//! and any corked audio stream IDs.
//!
//! - On normal resume, Kyaru sends [`GuardMessage::ClearAndExit`] and closes
//!   the pipe so the guard exits cleanly without signaling anything.
//! - If Kyaru crashes hard or receives `SIGKILL`, the OS closes the write end
//!   of the pipe immediately. The guard observes `EOF` while targets are still
//!   registered, verifies each PID's live start timestamp, and resumes them
//!   (plus uncorks audio) before exiting.

use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ExitCode, Stdio};

use serde::{Deserialize, Serialize};

use crate::fs_utils::silent_std_command;

use super::{CorkedAudioStream, PauseBackend, SuspendedTarget, SystemPauseBackend};

/// CLI flag recognized by `main.rs` (via [`maybe_run_pause_guard_from_args`])
/// and the standalone `kyaru_pause_guard` helper binary.
pub const PAUSE_GUARD_ARG: &str = "--kyaru-pause-guard";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GuardMessage {
    SetTargets {
        targets: Vec<SuspendedTarget>,
        #[serde(default)]
        corked_audio: Vec<CorkedAudioStream>,
    },
    ClearAndExit,
}

/// Configurable command used to spawn the out-of-process guard helper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardSpawnConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
}

impl GuardSpawnConfig {
    /// Resolves the default guard executable:
    /// 1. Sibling `kyaru_pause_guard` binary next to `current_exe()`, if present.
    /// 2. `current_exe()` invoked with `--kyaru-pause-guard`.
    pub fn default_for_current_exe() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let sibling_name = if cfg!(windows) {
            "kyaru_pause_guard.exe"
        } else {
            "kyaru_pause_guard"
        };
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(sibling_name);
            if sibling.is_file() {
                return Some(Self {
                    program: sibling,
                    args: vec![PAUSE_GUARD_ARG.to_string()],
                });
            }
        }
        Some(Self {
            program: exe,
            args: vec![PAUSE_GUARD_ARG.to_string()],
        })
    }

    pub fn custom(program: impl Into<PathBuf>, args: Vec<String>) -> Self {
        Self {
            program: program.into(),
            args,
        }
    }
}

/// Parent-side handle to a running out-of-process watchdog guard child.
#[derive(Debug)]
pub struct GuardClient {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl GuardClient {
    pub fn spawn(config: &GuardSpawnConfig) -> io::Result<Self> {
        let mut cmd = silent_std_command(&config.program);
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take();
        Ok(Self { child, stdin })
    }

    pub fn send(&mut self, msg: &GuardMessage) -> io::Result<()> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Guard stdin pipe already closed",
            ));
        };
        let mut line = serde_json::to_string(msg)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        stdin.write_all(line.as_bytes())?;
        stdin.flush()
    }

    /// Tells the guard that all targets were resumed normally and waits for it
    /// to exit cleanly so no zombie process remains.
    pub fn clear_and_shutdown(mut self) {
        let _ = self.send(&GuardMessage::ClearAndExit);
        drop(self.stdin.take());
        let _ = self.child.wait();
    }

    /// Drops the stdin pipe *without* sending `ClearAndExit`, simulating a
    /// hard parent crash (`SIGKILL`) for deterministic integration tests.
    /// Returns the child handle so the caller can wait on it to verify cleanup.
    pub fn disconnect_without_resume(mut self) -> Child {
        drop(self.stdin.take());
        self.child
    }
}

/// Checks `std::env::args()` for [`PAUSE_GUARD_ARG`] (`--kyaru-pause-guard`).
///
/// Intended to be called at the very top of `src-tauri/src/main.rs` before
/// Tauri initializes. Returns `Some(ExitCode)` when invoked in guard mode so
/// `main` returns immediately without starting the GUI.
pub fn maybe_run_pause_guard_from_args() -> Option<ExitCode> {
    if std::env::args().skip(1).any(|arg| arg == PAUSE_GUARD_ARG) {
        Some(run_pause_guard_stdio())
    } else {
        None
    }
}

/// Runs the blocking stdin EOF guard loop using [`SystemPauseBackend`].
pub fn run_pause_guard_stdio() -> ExitCode {
    let stdin = io::stdin();
    let backend = SystemPauseBackend;
    run_pause_guard_loop(BufReader::new(stdin.lock()), &backend);
    ExitCode::SUCCESS
}

/// Pure, backend-injectable guard loop reading JSON lines from `reader` until
/// `ClearAndExit` or pipe `EOF`.
pub fn run_pause_guard_loop<R: BufRead, B: PauseBackend>(mut reader: R, backend: &B) {
    let mut active_targets: Vec<SuspendedTarget> = Vec::new();
    let mut active_audio: Vec<CorkedAudioStream> = Vec::new();
    let mut clean_shutdown = false;
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // EOF: parent exited or died (e.g. SIGKILL)
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<GuardMessage>(trimmed) {
                    Ok(GuardMessage::SetTargets {
                        targets,
                        corked_audio,
                    }) => {
                        active_targets = targets;
                        active_audio = corked_audio;
                    }
                    Ok(GuardMessage::ClearAndExit) => {
                        active_targets.clear();
                        active_audio.clear();
                        clean_shutdown = true;
                        break;
                    }
                    Err(_) => {
                        // Ignore malformed lines without losing tracked targets.
                    }
                }
            }
            Err(_) => break,
        }
    }

    if !clean_shutdown && (!active_targets.is_empty() || !active_audio.is_empty()) {
        for target in &active_targets {
            let _ = backend.resume_target(target);
        }
        if !active_audio.is_empty() {
            let _ = backend.uncork_audio_streams(&active_audio);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::sync::Mutex;

    use super::*;
    use crate::play::game_pause::{DiscoverOutcome, ResumeResult, SuspendOutcome};

    struct RecordingBackend {
        resumed: Mutex<Vec<SuspendedTarget>>,
        uncorked: Mutex<Vec<CorkedAudioStream>>,
    }

    impl RecordingBackend {
        fn new() -> Self {
            Self {
                resumed: Mutex::new(Vec::new()),
                uncorked: Mutex::new(Vec::new()),
            }
        }
    }

    impl PauseBackend for RecordingBackend {
        fn is_supported(&self) -> bool {
            true
        }
        fn discover_targets(&self, _pid: u32) -> DiscoverOutcome {
            DiscoverOutcome::Unsupported {
                notice: String::new(),
            }
        }
        fn suspend_targets(&self, _targets: &[SuspendedTarget]) -> SuspendOutcome {
            SuspendOutcome::Unsupported {
                notice: String::new(),
            }
        }
        fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult {
            self.resumed.lock().unwrap().push(target.clone());
            ResumeResult::Resumed
        }
        fn uncork_audio_streams(&self, streams: &[CorkedAudioStream]) -> usize {
            self.uncorked.lock().unwrap().extend_from_slice(streams);
            streams.len()
        }
        fn process_start_time(&self, _pid: u32) -> Option<u64> {
            None
        }
    }

    #[test]
    fn guard_loop_resumes_targets_and_uncorks_audio_on_eof() {
        let msg = GuardMessage::SetTargets {
            targets: vec![SuspendedTarget {
                pid: 777,
                start_time: 12_345,
                name: Some("game.exe".into()),
            }],
            corked_audio: vec![CorkedAudioStream {
                pid: 777,
                stream_id: "9".into(),
            }],
        };
        let input = format!("{}\n", serde_json::to_string(&msg).unwrap());
        let backend = RecordingBackend::new();
        run_pause_guard_loop(Cursor::new(input), &backend);

        assert_eq!(backend.resumed.lock().unwrap().len(), 1);
        assert_eq!(backend.resumed.lock().unwrap()[0].pid, 777);
        assert_eq!(backend.uncorked.lock().unwrap().len(), 1);
        assert_eq!(backend.uncorked.lock().unwrap()[0].stream_id, "9");
    }

    #[test]
    fn guard_loop_does_not_signal_after_clean_clear_and_exit() {
        let set = GuardMessage::SetTargets {
            targets: vec![SuspendedTarget {
                pid: 777,
                start_time: 12_345,
                name: None,
            }],
            corked_audio: Vec::new(),
        };
        let input = format!(
            "{}\n{}\n",
            serde_json::to_string(&set).unwrap(),
            serde_json::to_string(&GuardMessage::ClearAndExit).unwrap()
        );
        let backend = RecordingBackend::new();
        run_pause_guard_loop(Cursor::new(input), &backend);

        assert!(backend.resumed.lock().unwrap().is_empty());
        assert!(backend.uncorked.lock().unwrap().is_empty());
    }
}
