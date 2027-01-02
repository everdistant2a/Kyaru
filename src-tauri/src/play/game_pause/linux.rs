//! Linux native game pause backend using `/proc` process inspection,
//! `SIGSTOP`/`SIGCONT` via `libc::kill`, and best-effort `pactl` audio stream
//! muting/unmuting to prevent PipeWire/PulseAudio stuttering loops while paused.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io;
use std::process::{Command, Stdio};

use super::{
    classify_linux_process_safety, CorkedAudioStream, DiscoverOutcome, PauseBackend, ResumeResult,
    SuspendOutcome, SuspendedTarget,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcStat {
    pub pid: u32,
    pub comm: String,
    pub state: char,
    pub ppid: u32,
    pub pgrp: u32,
    /// Field 22 of `/proc/<pid>/stat` (clock ticks since boot).
    pub start_time: u64,
}

/// Parses `/proc/<pid>/stat` safely even when `comm` contains spaces or
/// parentheses (by locating the first `(` and last `)`).
pub fn parse_proc_stat(raw: &str) -> Option<ProcStat> {
    let trimmed = raw.trim();
    let open = trimmed.find('(')?;
    let close = trimmed.rfind(')')?;
    if close <= open {
        return None;
    }

    let pid: u32 = trimmed[..open].trim().parse().ok()?;
    let comm = trimmed[open + 1..close].to_string();
    let rest = trimmed[close + 1..].trim();
    let fields: Vec<&str> = rest.split_ascii_whitespace().collect();
    // Fields after `)` begin at field 3 (`state`):
    // [0]=state(3), [1]=ppid(4), [2]=pgrp(5), ..., [19]=starttime(22).
    if fields.len() < 20 {
        return None;
    }

    let state = fields[0].chars().next()?;
    let ppid: u32 = fields[1].parse().ok()?;
    let pgrp: u32 = fields[2].parse().ok()?;
    let start_time: u64 = fields[19].parse().ok()?;

    Some(ProcStat {
        pid,
        comm,
        state,
        ppid,
        pgrp,
        start_time,
    })
}

pub fn read_proc_stat(pid: u32) -> Option<ProcStat> {
    let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_proc_stat(&raw)
}

pub fn read_proc_exe_basename(pid: u32) -> Option<String> {
    let link = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    link.file_name()
        .map(|s| s.to_string_lossy().into_owned())
}

fn read_all_proc_stats() -> HashMap<u32, ProcStat> {
    let mut table = HashMap::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return table;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if let Some(stat) = read_proc_stat(pid) {
            table.insert(pid, stat);
        }
    }
    table
}

/// Walks parent PIDs from `start_pid` up to PID 1, guarding against cycles.
pub fn collect_ancestor_pids(start_pid: u32, table: &HashMap<u32, ProcStat>) -> HashSet<u32> {
    let mut ancestors = HashSet::new();
    let mut cur = start_pid;
    let mut steps = 0usize;
    while steps < 512 {
        steps += 1;
        let Some(stat) = table.get(&cur) else {
            break;
        };
        if stat.ppid == 0 || stat.ppid == cur || !ancestors.insert(stat.ppid) {
            break;
        }
        cur = stat.ppid;
        if cur == 1 {
            break;
        }
    }
    ancestors
}

/// Pure process-tree discovery and safety filtering over a `/proc` snapshot.
pub fn collect_safe_linux_targets_from_table(
    target_pid: u32,
    self_pid: u32,
    table: &HashMap<u32, ProcStat>,
    exe_names: &HashMap<u32, String>,
) -> DiscoverOutcome {
    let ancestors = collect_ancestor_pids(self_pid, table);

    let Some(root) = table.get(&target_pid) else {
        if let Err(notice) = classify_linux_process_safety(target_pid, self_pid, &ancestors, None, None) {
            return DiscoverOutcome::Refused { notice };
        }
        return DiscoverOutcome::Refused {
            notice: format!("Target process (PID {target_pid}) is no longer running."),
        };
    };

    if matches!(root.state, 'Z' | 'X') {
        return DiscoverOutcome::Refused {
            notice: format!("Target process (PID {target_pid}) has already exited."),
        };
    }

    if let Err(notice) = classify_linux_process_safety(
        target_pid,
        self_pid,
        &ancestors,
        Some(&root.comm),
        exe_names.get(&target_pid).map(String::as_str),
    ) {
        return DiscoverOutcome::Refused { notice };
    }

    // Build parent -> children adjacency list.
    let mut children_by_ppid: HashMap<u32, Vec<u32>> = HashMap::new();
    for stat in table.values() {
        children_by_ppid.entry(stat.ppid).or_default().push(stat.pid);
    }

    let mut discovered: Vec<u32> = Vec::new();
    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<u32> = VecDeque::new();
    queue.push_back(target_pid);
    visited.insert(target_pid);

    while let Some(pid) = queue.pop_front() {
        discovered.push(pid);
        if let Some(children) = children_by_ppid.get(&pid) {
            let mut sorted_children = children.clone();
            sorted_children.sort_unstable();
            for child in sorted_children {
                if visited.insert(child) {
                    queue.push_back(child);
                }
            }
        }
    }

    // If the target is its own process-group leader (typical for Wine/Proton or
    // isolated game launchers) and does not share Kyaru's process group, also
    // include safe sibling processes in that same process group.
    let self_pgrp = table.get(&self_pid).map(|s| s.pgrp);
    if root.pgrp == target_pid && root.pgrp > 1 && self_pgrp != Some(root.pgrp) {
        let mut pgrp_pids: Vec<u32> = table
            .values()
            .filter(|s| s.pgrp == root.pgrp && !visited.contains(&s.pid))
            .map(|s| s.pid)
            .collect();
        pgrp_pids.sort_unstable();
        for pid in pgrp_pids {
            if visited.insert(pid) {
                discovered.push(pid);
            }
        }
    }

    let mut targets: Vec<SuspendedTarget> = Vec::new();
    for pid in discovered {
        let Some(stat) = table.get(&pid) else {
            continue;
        };
        if matches!(stat.state, 'Z' | 'X') {
            continue;
        }
        let exe_name = exe_names.get(&pid).map(String::as_str);
        if classify_linux_process_safety(pid, self_pid, &ancestors, Some(&stat.comm), exe_name)
            .is_err()
        {
            continue;
        }
        targets.push(SuspendedTarget {
            pid,
            start_time: stat.start_time,
            name: Some(stat.comm.clone()),
        });
    }

    if targets.is_empty() {
        return DiscoverOutcome::Refused {
            notice: format!("No safe suspendable processes found for PID {target_pid}."),
        };
    }

    DiscoverOutcome::Ready {
        targets,
        notice: None,
    }
}

/// Parses `LC_ALL=C pactl list sink-inputs` output and returns unmuted sink
/// inputs owned by any PID in `pids`.
pub fn parse_pactl_sink_inputs_for_pids(
    output: &str,
    pids: &HashSet<u32>,
) -> Vec<CorkedAudioStream> {
    let mut results = Vec::new();
    let mut cur_id: Option<String> = None;
    let mut cur_pid: Option<u32> = None;
    let mut cur_muted: Option<bool> = None;

    let flush = |id: &mut Option<String>,
                 pid: &mut Option<u32>,
                 muted: &mut Option<bool>,
                 out: &mut Vec<CorkedAudioStream>| {
        if let (Some(stream_id), Some(owner_pid)) = (id.take(), pid.take()) {
            // Only mute streams that were not already muted by the user.
            if !muted.unwrap_or(false) && pids.contains(&owner_pid) {
                out.push(CorkedAudioStream {
                    pid: owner_pid,
                    stream_id,
                });
            }
        }
        *muted = None;
    };

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("Sink Input #") {
            flush(&mut cur_id, &mut cur_pid, &mut cur_muted, &mut results);
            let id = rest.trim();
            if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
                cur_id = Some(id.to_string());
            }
        } else if let Some(val) = line.strip_prefix("Mute:") {
            let v = val.trim().to_ascii_lowercase();
            cur_muted = Some(v == "yes" || v == "true" || v == "1");
        } else if let Some(val) = line.strip_prefix("application.process.id =") {
            let unquoted = val.trim().trim_matches('"');
            if let Ok(parsed) = unquoted.parse::<u32>() {
                cur_pid = Some(parsed);
            }
        }
    }
    flush(&mut cur_id, &mut cur_pid, &mut cur_muted, &mut results);
    results
}

fn cork_audio_streams_for_pids(pids: &[u32]) -> Vec<CorkedAudioStream> {
    if pids.is_empty() {
        return Vec::new();
    }
    let output = match Command::new("pactl")
        .env("LC_ALL", "C")
        .args(["list", "sink-inputs"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        Ok(out) if out.status.success() => out,
        _ => return Vec::new(),
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let pid_set: HashSet<u32> = pids.iter().copied().collect();
    let candidates = parse_pactl_sink_inputs_for_pids(&stdout, &pid_set);

    let mut muted = Vec::new();
    for stream in candidates {
        let ok = Command::new("pactl")
            .env("LC_ALL", "C")
            .args(["set-sink-input-mute", &stream.stream_id, "1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if ok {
            muted.push(stream);
        }
    }
    muted
}

fn uncork_audio_streams_impl(streams: &[CorkedAudioStream]) -> usize {
    let mut count = 0usize;
    for stream in streams {
        let ok = Command::new("pactl")
            .env("LC_ALL", "C")
            .args(["set-sink-input-mute", &stream.stream_id, "0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if ok {
            count += 1;
        }
    }
    count
}

fn send_signal(pid: u32, sig: libc::c_int) -> Result<(), io::Error> {
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "PID out of range",
        ));
    };
    if raw_pid <= 1 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Refusing to signal system PID",
        ));
    }
    let rc = unsafe { libc::kill(raw_pid, sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LinuxPauseBackend;

impl PauseBackend for LinuxPauseBackend {
    fn is_supported(&self) -> bool {
        true
    }

    fn discover_targets(&self, target_pid: u32) -> DiscoverOutcome {
        let table = read_all_proc_stats();
        let self_pid = std::process::id();

        let mut exe_names = HashMap::new();
        if let Some(name) = read_proc_exe_basename(target_pid) {
            exe_names.insert(target_pid, name);
        }
        for &pid in table.keys() {
            if pid != target_pid {
                // Only look up `/proc/<pid>/exe` for target/descendants/pgrp if needed;
                // reading `/proc/<pid>/stat` comm is already checked, and reading exe
                // for target_pid + children covers symlinked/renamed binaries.
                if table
                    .get(&pid)
                    .is_some_and(|s| s.ppid == target_pid || s.pgrp == target_pid)
                {
                    if let Some(name) = read_proc_exe_basename(pid) {
                        exe_names.insert(pid, name);
                    }
                }
            }
        }

        collect_safe_linux_targets_from_table(target_pid, self_pid, &table, &exe_names)
    }

    fn suspend_targets(&self, targets: &[SuspendedTarget]) -> SuspendOutcome {
        if targets.is_empty() {
            return SuspendOutcome::Refused {
                notice: "No target processes to pause.".into(),
            };
        }

        let mut suspended: Vec<SuspendedTarget> = Vec::with_capacity(targets.len());
        for (idx, target) in targets.iter().enumerate() {
            let Some(live) = read_proc_stat(target.pid) else {
                if idx == 0 {
                    return SuspendOutcome::Refused {
                        notice: format!("Target process (PID {}) exited before pause.", target.pid),
                    };
                }
                continue;
            };
            if live.start_time != target.start_time {
                if idx == 0 {
                    return SuspendOutcome::Refused {
                        notice: format!(
                            "Target process (PID {}) changed identity before pause.",
                            target.pid
                        ),
                    };
                }
                continue;
            }

            match send_signal(target.pid, libc::SIGSTOP) {
                Ok(()) => suspended.push(target.clone()),
                Err(err) => {
                    if idx == 0 {
                        // Roll back any already-suspended sibling processes.
                        for prev in &suspended {
                            let _ = self.resume_target(prev);
                        }
                        return SuspendOutcome::Refused {
                            notice: format!(
                                "Could not pause PID {} ({err}); the process may require elevated permissions.",
                                target.pid
                            ),
                        };
                    }
                }
            }
        }

        if suspended.is_empty() {
            return SuspendOutcome::Refused {
                notice: "Target process could not be paused.".into(),
            };
        }

        let pids: Vec<u32> = suspended.iter().map(|t| t.pid).collect();
        let corked_audio = cork_audio_streams_for_pids(&pids);

        SuspendOutcome::Suspended {
            targets: suspended,
            corked_audio,
            notice: None,
        }
    }

    fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult {
        let Some(live) = read_proc_stat(target.pid) else {
            return ResumeResult::PidReusedOrExited;
        };
        if live.start_time != target.start_time {
            return ResumeResult::PidReusedOrExited;
        }
        match send_signal(target.pid, libc::SIGCONT) {
            Ok(()) => ResumeResult::Resumed,
            Err(err) if err.raw_os_error() == Some(libc::ESRCH) => ResumeResult::PidReusedOrExited,
            Err(err) => ResumeResult::Failed(format!(
                "Failed sending SIGCONT to PID {}: {err}",
                target.pid
            )),
        }
    }

    fn uncork_audio_streams(&self, streams: &[CorkedAudioStream]) -> usize {
        uncork_audio_streams_impl(streams)
    }

    fn process_start_time(&self, pid: u32) -> Option<u64> {
        read_proc_stat(pid).map(|s| s.start_time)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stat(pid: u32, comm: &str, state: char, ppid: u32, pgrp: u32, start_time: u64) -> ProcStat {
        ProcStat {
            pid,
            comm: comm.into(),
            state,
            ppid,
            pgrp,
            start_time,
        }
    }

    #[test]
    fn parse_proc_stat_handles_spaces_and_parentheses_in_comm() {
        let sample = "4321 (My Visual Novel (JP) v1.2) S 1000 4321 1000 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 8 0 987654321 123456 500";
        let parsed = parse_proc_stat(sample).expect("parse stat");
        assert_eq!(parsed.pid, 4321);
        assert_eq!(parsed.comm, "My Visual Novel (JP) v1.2");
        assert_eq!(parsed.state, 'S');
        assert_eq!(parsed.ppid, 1000);
        assert_eq!(parsed.pgrp, 4321);
        assert_eq!(parsed.start_time, 987_654_321);
    }

    #[test]
    fn parse_real_self_proc_stat_succeeds() {
        let pid = std::process::id();
        let parsed = read_proc_stat(pid).expect("read /proc/self/stat");
        assert_eq!(parsed.pid, pid);
        assert!(parsed.start_time > 0);
    }

    #[test]
    fn collects_descendants_and_excludes_ancestors_self_and_compositors() {
        let mut table = HashMap::new();
        table.insert(1, stat(1, "systemd", 'S', 0, 1, 10));
        table.insert(50, stat(50, "Hyprland", 'S', 1, 50, 100));
        table.insert(200, stat(200, "kyaru", 'S', 50, 200, 200));
        // Game tree (Wine/Proton launcher + child exe + grandchild worker)
        table.insert(500, stat(500, "game.exe", 'S', 50, 500, 5000));
        table.insert(501, stat(501, "game_worker.exe", 'S', 500, 500, 5005));
        table.insert(502, stat(502, "wineserver", 'S', 500, 500, 5006));
        table.insert(503, stat(503, "defunct", 'Z', 500, 500, 5007));

        let exe_names = HashMap::new();
        // Rejecting compositor / ancestor / self:
        assert!(matches!(
            collect_safe_linux_targets_from_table(50, 200, &table, &exe_names),
            DiscoverOutcome::Refused { .. }
        ));
        assert!(matches!(
            collect_safe_linux_targets_from_table(200, 200, &table, &exe_names),
            DiscoverOutcome::Refused { .. }
        ));
        assert!(matches!(
            collect_safe_linux_targets_from_table(1, 200, &table, &exe_names),
            DiscoverOutcome::Refused { .. }
        ));

        // Game tree includes game.exe + game_worker.exe, skips wineserver + zombie:
        match collect_safe_linux_targets_from_table(500, 200, &table, &exe_names) {
            DiscoverOutcome::Ready { targets, .. } => {
                let pids: Vec<u32> = targets.iter().map(|t| t.pid).collect();
                assert_eq!(pids, vec![500, 501]);
            }
            other => panic!("expected Ready, got {other:?}"),
        }
    }

    #[test]
    fn parses_pactl_sink_inputs_for_target_pids_skipping_already_muted() {
        let sample = r#"
Sink Input #41
	Driver: PipeWire
	Mute: no
	Properties:
		application.name = "Game Audio"
		application.process.id = "500"

Sink Input #42
	Driver: PipeWire
	Mute: yes
	Properties:
		application.process.id = "500"

Sink Input #43
	Driver: PipeWire
	Mute: no
	Properties:
		application.process.id = "999"
"#;
        let pids: HashSet<u32> = [500, 501].into_iter().collect();
        let streams = parse_pactl_sink_inputs_for_pids(sample, &pids);
        assert_eq!(
            streams,
            vec![CorkedAudioStream {
                pid: 500,
                stream_id: "41".into(),
            }]
        );
    }
}
