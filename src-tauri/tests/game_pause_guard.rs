//! Linux integration test verifying that the out-of-process pause watchdog
//! helper automatically resumes a `SIGSTOP`ped child process when the parent's
//! stdin pipe drops (simulating a hard `SIGKILL` / crash of Kyaru).

#![cfg(target_os = "linux")]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use kyaru_lib::play::game_pause::guard::{
    GuardClient, GuardMessage, GuardSpawnConfig, PAUSE_GUARD_ARG,
};
use kyaru_lib::play::game_pause::linux::{read_proc_stat, LinuxPauseBackend};
use kyaru_lib::play::game_pause::{PauseBackend, SuspendOutcome, SuspendedTarget};

fn wait_for_proc_state(pid: u32, predicate: impl Fn(char) -> bool, timeout: Duration) -> Option<char> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(stat) = read_proc_stat(pid) {
            if predicate(stat.state) {
                return Some(stat.state);
            }
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    read_proc_stat(pid).map(|s| s.state)
}

#[test]
fn guard_helper_auto_resumes_stopped_child_when_parent_pipe_drops() {
    // Spawn a harmless child process (`sleep 30`) so we can stop and verify auto-resume.
    let mut victim = Command::new("sleep")
        .arg("30")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn sleep victim process");

    let victim_pid = victim.id();
    let victim_stat = read_proc_stat(victim_pid).expect("read /proc/<pid>/stat for victim");

    let target = SuspendedTarget {
        pid: victim_pid,
        start_time: victim_stat.start_time,
        name: Some(victim_stat.comm.clone()),
    };

    let guard_bin = env!("CARGO_BIN_EXE_kyaru_pause_guard");
    let config = GuardSpawnConfig::custom(guard_bin, vec![PAUSE_GUARD_ARG.to_string()]);
    let mut guard = GuardClient::spawn(&config).expect("spawn kyaru_pause_guard");

    // Register victim with guard before suspending, mirroring PauseManager's crash-safe order.
    guard
        .send(&GuardMessage::SetTargets {
            targets: vec![target.clone()],
            corked_audio: Vec::new(),
        })
        .expect("send SetTargets to guard");

    // Actually suspend victim with SIGSTOP and confirm kernel reports stopped state ('T').
    let backend = LinuxPauseBackend;
    match backend.suspend_targets(&[target]) {
        SuspendOutcome::Suspended { targets, .. } => {
            assert_eq!(targets.len(), 1);
            assert_eq!(targets[0].pid, victim_pid);
        }
        other => {
            let _ = victim.kill();
            let _ = victim.wait();
            panic!("expected Suspended, got {other:?}");
        }
    }

    let stopped_state = wait_for_proc_state(victim_pid, |s| s == 'T', Duration::from_secs(2));
    assert_eq!(
        stopped_state,
        Some('T'),
        "expected victim process to be stopped ('T') after SIGSTOP"
    );

    // Simulate hard crash / SIGKILL: drop parent pipe WITHOUT sending ClearAndExit.
    let mut guard_child = guard.disconnect_without_resume();
    let guard_status = guard_child.wait().expect("wait for guard child exit");
    assert!(
        guard_status.success(),
        "guard helper should exit cleanly after resuming targets"
    );

    // Victim must automatically transition out of stopped state ('T') back to sleeping/running.
    let resumed_state = wait_for_proc_state(
        victim_pid,
        |s| matches!(s, 'S' | 'R' | 'D'),
        Duration::from_secs(3),
    );
    let _ = victim.kill();
    let _ = victim.wait();

    assert!(
        matches!(resumed_state, Some('S' | 'R' | 'D')),
        "expected guard helper to auto-resume victim from 'T', observed state: {resumed_state:?}"
    );
}

#[test]
fn pause_manager_suspends_journals_and_cleanly_resumes_real_linux_child() {
    use std::sync::Arc;
    use kyaru_lib::play::game_pause::{journal_path, PauseManager, PauseReason};

    let dir = tempfile::tempdir().expect("tempdir");
    let mut victim = Command::new("sleep")
        .arg("30")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn sleep victim");
    let victim_pid = victim.id();

    let guard_bin = env!("CARGO_BIN_EXE_kyaru_pause_guard");
    let config = GuardSpawnConfig::custom(guard_bin, vec![PAUSE_GUARD_ARG.to_string()]);
    let clock = Arc::new(|| chrono::Utc::now().timestamp_millis());

    let mut mgr = PauseManager::with_backend(
        Some(dir.path().to_path_buf()),
        LinuxPauseBackend,
        clock,
        Some(config),
    );

    let snap = mgr.acquire(PauseReason::Manual, Some(victim_pid));
    assert!(snap.paused, "expected PauseManager to suspend real child: {snap:?}");
    assert!(journal_path(dir.path()).exists(), "journal must exist while paused");

    let stopped = wait_for_proc_state(victim_pid, |s| s == 'T', Duration::from_secs(2));
    assert_eq!(stopped, Some('T'));

    let resumed_snap = mgr.release(PauseReason::Manual);
    assert!(!resumed_snap.paused);
    assert!(
        !journal_path(dir.path()).exists(),
        "journal must be removed after clean resume"
    );

    let resumed = wait_for_proc_state(
        victim_pid,
        |s| matches!(s, 'S' | 'R' | 'D'),
        Duration::from_secs(2),
    );
    let _ = victim.kill();
    let _ = victim.wait();
    assert!(
        matches!(resumed, Some('S' | 'R' | 'D')),
        "expected clean release to resume victim, observed state: {resumed:?}"
    );
}
