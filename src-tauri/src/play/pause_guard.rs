//! Crash-safe game pause guard for "Auto-Pause on Dictionary Lookup".
//!
//! Tracks paused game PIDs with an RAII drop guard so that stopping a session,
//! closing the overlay, or dropping `PlayController` always resumes any paused
//! target process (`SIGCONT` on Linux/Unix). Never pauses Kyaru's own PID.

use std::collections::BTreeSet;

/// Tracks target PIDs paused during dictionary lookup and guarantees resume on
/// `resume_all()` or `Drop`.
#[derive(Debug, Default)]
pub struct PauseGuard {
    paused_pids: BTreeSet<u32>,
    /// When true (unit tests), tracks state transitions without signaling OS PIDs.
    dry_run: bool,
}

impl PauseGuard {
    pub fn new() -> Self {
        Self {
            paused_pids: BTreeSet::new(),
            dry_run: false,
        }
    }

    #[cfg(test)]
    pub fn new_dry_run() -> Self {
        Self {
            paused_pids: BTreeSet::new(),
            dry_run: true,
        }
    }

    pub fn is_paused(&self) -> bool {
        !self.paused_pids.is_empty()
    }

    pub fn paused_pids(&self) -> Vec<u32> {
        self.paused_pids.iter().copied().collect()
    }

    /// Pauses `pid` (if it is not Kyaru's own process).
    pub fn pause_pid(&mut self, pid: u32) -> Result<bool, String> {
        if pid == 0 || pid == std::process::id() {
            return Err("Refusing to pause invalid or self PID".into());
        }
        if self.paused_pids.contains(&pid) {
            return Ok(true);
        }
        if !self.dry_run {
            send_process_pause(pid)?;
        }
        self.paused_pids.insert(pid);
        Ok(true)
    }

    /// Resumes a single previously paused `pid`.
    pub fn resume_pid(&mut self, pid: u32) -> Result<bool, String> {
        if !self.paused_pids.remove(&pid) {
            return Ok(false);
        }
        if !self.dry_run {
            let _ = send_process_resume(pid);
        }
        Ok(true)
    }

    /// Resumes every tracked paused PID.
    pub fn resume_all(&mut self) -> usize {
        let pids: Vec<u32> = std::mem::take(&mut self.paused_pids).into_iter().collect();
        let count = pids.len();
        if !self.dry_run {
            for pid in pids {
                let _ = send_process_resume(pid);
            }
        }
        count
    }
}

impl Drop for PauseGuard {
    fn drop(&mut self) {
        let _ = self.resume_all();
    }
}

#[cfg(unix)]
fn send_process_pause(pid: u32) -> Result<(), String> {
    let status = std::process::Command::new("kill")
        .args(["-STOP", &pid.to_string()])
        .status()
        .map_err(|e| format!("Failed invoking kill -STOP: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Could not pause PID {pid} (status {status})"))
    }
}

#[cfg(unix)]
fn send_process_resume(pid: u32) -> Result<(), String> {
    let status = std::process::Command::new("kill")
        .args(["-CONT", &pid.to_string()])
        .status()
        .map_err(|e| format!("Failed invoking kill -CONT: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Could not resume PID {pid} (status {status})"))
    }
}

#[cfg(not(unix))]
fn send_process_pause(_pid: u32) -> Result<(), String> {
    // Windows NtSuspendProcess is handled via kyaru-hook-helper when attached.
    Ok(())
}

#[cfg(not(unix))]
fn send_process_resume(_pid: u32) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_self_pid_and_resumes_all_tracked_pids() {
        let mut guard = PauseGuard::new_dry_run();
        assert!(guard.pause_pid(std::process::id()).is_err());
        assert!(guard.pause_pid(0).is_err());

        assert!(guard.pause_pid(999_991).unwrap());
        assert!(guard.is_paused());
        assert_eq!(guard.paused_pids(), vec![999_991]);

        let resumed = guard.resume_all();
        assert_eq!(resumed, 1);
        assert!(!guard.is_paused());
    }
}
