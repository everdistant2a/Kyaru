//! Windows native game pause backend using dynamic `ntdll.dll`
//! `NtSuspendProcess` / `NtResumeProcess`, `GetProcessTimes` creation
//! timestamps, ToolHelp descendant/ancestor traversal, and strict anti-cheat,
//! protected-system, and elevated-process refusal.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;

use windows::core::{w, PCSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME,
};

use super::{
    classify_windows_process_safety, CorkedAudioStream, DiscoverOutcome, PauseBackend,
    ResumeResult, SuspendOutcome, SuspendedTarget,
};

type NtProcessFn = unsafe extern "system" fn(HANDLE) -> i32;

struct NtSuspendApi {
    suspend: NtProcessFn,
    resume: NtProcessFn,
}

static NT_SUSPEND_API: OnceLock<Option<NtSuspendApi>> = OnceLock::new();

fn nt_suspend_api() -> Option<&'static NtSuspendApi> {
    NT_SUSPEND_API
        .get_or_init(|| unsafe {
            let ntdll = GetModuleHandleW(w!("ntdll.dll")).ok()?;
            if ntdll.is_invalid() {
                return None;
            }
            let suspend_raw = GetProcAddress(ntdll, PCSTR(b"NtSuspendProcess\0".as_ptr()))?;
            let resume_raw = GetProcAddress(ntdll, PCSTR(b"NtResumeProcess\0".as_ptr()))?;
            let suspend: NtProcessFn =
                std::mem::transmute::<unsafe extern "system" fn() -> isize, NtProcessFn>(
                    suspend_raw,
                );
            let resume: NtProcessFn =
                std::mem::transmute::<unsafe extern "system" fn() -> isize, NtProcessFn>(
                    resume_raw,
                );
            Some(NtSuspendApi { suspend, resume })
        })
        .as_ref()
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn filetime_to_u64(ft: FILETIME) -> u64 {
    (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime)
}

fn query_process_start_time_handle(handle: HANDLE) -> Option<u64> {
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    let ticks = filetime_to_u64(created);
    (ticks > 0).then_some(ticks)
}

fn query_process_image_path(handle: HANDLE) -> Option<String> {
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .ok()?;
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

#[derive(Debug, Clone)]
struct WinProcEntry {
    pid: u32,
    ppid: u32,
    exe_name: String,
}

fn snapshot_processes() -> HashMap<u32, WinProcEntry> {
    let mut map = HashMap::new();
    let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return map;
    };
    let snap = OwnedHandle(snap);
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut ok = unsafe { Process32FirstW(snap.0, &mut entry) }.is_ok();
    while ok {
        let len = entry
            .szExeFile
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(entry.szExeFile.len());
        let exe_name = String::from_utf16_lossy(&entry.szExeFile[..len]);
        map.insert(
            entry.th32ProcessID,
            WinProcEntry {
                pid: entry.th32ProcessID,
                ppid: entry.th32ParentProcessID,
                exe_name,
            },
        );
        ok = unsafe { Process32NextW(snap.0, &mut entry) }.is_ok();
    }
    map
}

fn collect_windows_ancestors(start_pid: u32, table: &HashMap<u32, WinProcEntry>) -> HashSet<u32> {
    let mut ancestors = HashSet::new();
    let mut cur = start_pid;
    for _ in 0..512 {
        let Some(entry) = table.get(&cur) else {
            break;
        };
        if entry.ppid == 0 || entry.ppid == cur || !ancestors.insert(entry.ppid) {
            break;
        }
        cur = entry.ppid;
    }
    ancestors
}

fn inspect_and_validate_windows_pid(
    pid: u32,
    self_pid: u32,
    ancestors: &HashSet<u32>,
    exe_name_hint: Option<&str>,
) -> Result<SuspendedTarget, String> {
    // First apply name/PID/ancestor checks before opening a suspend handle.
    classify_windows_process_safety(pid, self_pid, ancestors, exe_name_hint, None, false)?;

    let query_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
        .map(OwnedHandle)
        .map_err(|_| {
            let label = exe_name_hint.unwrap_or("target process");
            format!(
                "Auto-pause skipped: Windows denied access to '{label}' (PID {pid}); it may have exited, be elevated (administrator), or be OS-protected."
            )
        })?;

    let full_path = query_process_image_path(query_handle.0);
    let derived_name = full_path
        .as_deref()
        .and_then(|p| p.rsplit(['\\', '/']).next())
        .or(exe_name_hint);

    // Probe PROCESS_SUSPEND_RESUME access cleanly so elevated/protected/anti-cheat
    // processes return a clear non-fatal notice instead of failing fatally.
    let suspend_probe = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME, false, pid) };
    let suspend_denied = match suspend_probe {
        Ok(h) => {
            drop(OwnedHandle(h));
            false
        }
        Err(_) => true,
    };

    classify_windows_process_safety(
        pid,
        self_pid,
        ancestors,
        derived_name,
        full_path.as_deref(),
        suspend_denied,
    )?;

    let start_time = query_process_start_time_handle(query_handle.0).ok_or_else(|| {
        format!("Auto-pause skipped: could not read process creation timestamp for PID {pid}.")
    })?;

    Ok(SuspendedTarget {
        pid,
        start_time,
        name: derived_name.map(str::to_string),
    })
}

#[derive(Debug, Clone, Copy, Default)]
pub struct WindowsPauseBackend;

impl PauseBackend for WindowsPauseBackend {
    fn is_supported(&self) -> bool {
        nt_suspend_api().is_some()
    }

    fn discover_targets(&self, target_pid: u32) -> DiscoverOutcome {
        if nt_suspend_api().is_none() {
            return DiscoverOutcome::Unsupported {
                notice: "Auto-pause unavailable: ntdll NtSuspendProcess/NtResumeProcess could not be loaded."
                    .into(),
            };
        }

        let table = snapshot_processes();
        let self_pid = std::process::id();
        let ancestors = collect_windows_ancestors(self_pid, &table);

        let root_hint = table.get(&target_pid).map(|e| e.exe_name.as_str());
        let root_target =
            match inspect_and_validate_windows_pid(target_pid, self_pid, &ancestors, root_hint) {
                Ok(t) => t,
                Err(notice) => return DiscoverOutcome::Refused { notice },
            };

        let mut children_by_ppid: HashMap<u32, Vec<u32>> = HashMap::new();
        for entry in table.values() {
            children_by_ppid
                .entry(entry.ppid)
                .or_default()
                .push(entry.pid);
        }

        let mut targets = vec![root_target];
        let mut visited: HashSet<u32> = [target_pid].into_iter().collect();
        let mut queue: VecDeque<u32> = VecDeque::new();
        queue.push_back(target_pid);

        while let Some(parent) = queue.pop_front() {
            if let Some(children) = children_by_ppid.get(&parent) {
                let mut sorted = children.clone();
                sorted.sort_unstable();
                for child_pid in sorted {
                    if !visited.insert(child_pid) {
                        continue;
                    }
                    let hint = table.get(&child_pid).map(|e| e.exe_name.as_str());
                    if let Ok(target) =
                        inspect_and_validate_windows_pid(child_pid, self_pid, &ancestors, hint)
                    {
                        targets.push(target);
                        queue.push_back(child_pid);
                    }
                }
            }
        }

        DiscoverOutcome::Ready {
            targets,
            notice: None,
        }
    }

    fn suspend_targets(&self, targets: &[SuspendedTarget]) -> SuspendOutcome {
        let Some(api) = nt_suspend_api() else {
            return SuspendOutcome::Unsupported {
                notice: "Auto-pause unavailable: ntdll suspend API not found.".into(),
            };
        };
        if targets.is_empty() {
            return SuspendOutcome::Refused {
                notice: "No target processes to pause.".into(),
            };
        }

        let mut suspended = Vec::with_capacity(targets.len());
        for (idx, target) in targets.iter().enumerate() {
            let handle = match unsafe {
                OpenProcess(
                    PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
                    false,
                    target.pid,
                )
            } {
                Ok(h) => OwnedHandle(h),
                Err(_) => {
                    if idx == 0 {
                        for prev in &suspended {
                            let _ = self.resume_target(prev);
                        }
                        return SuspendOutcome::Refused {
                            notice: format!(
                                "Auto-pause skipped: Windows denied suspend access to PID {}; it may be elevated or protected.",
                                target.pid
                            ),
                        };
                    }
                    continue;
                }
            };

            if query_process_start_time_handle(handle.0) != Some(target.start_time) {
                if idx == 0 {
                    for prev in &suspended {
                        let _ = self.resume_target(prev);
                    }
                    return SuspendOutcome::Refused {
                        notice: format!(
                            "Target process (PID {}) changed identity before pause.",
                            target.pid
                        ),
                    };
                }
                continue;
            }

            let status = unsafe { (api.suspend)(handle.0) };
            if status >= 0 {
                suspended.push(target.clone());
            } else if idx == 0 {
                for prev in &suspended {
                    let _ = self.resume_target(prev);
                }
                return SuspendOutcome::Refused {
                    notice: format!(
                        "Auto-pause skipped: NtSuspendProcess returned NTSTATUS 0x{:08X} for PID {}.",
                        status as u32, target.pid
                    ),
                };
            }
        }

        if suspended.is_empty() {
            return SuspendOutcome::Refused {
                notice: "Target process could not be paused.".into(),
            };
        }

        SuspendOutcome::Suspended {
            targets: suspended,
            corked_audio: Vec::new(),
            notice: None,
        }
    }

    fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult {
        let Some(api) = nt_suspend_api() else {
            return ResumeResult::Failed("ntdll NtResumeProcess unavailable".into());
        };
        let Ok(raw) = (unsafe {
            OpenProcess(
                PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                target.pid,
            )
        }) else {
            return ResumeResult::PidReusedOrExited;
        };
        let handle = OwnedHandle(raw);
        if query_process_start_time_handle(handle.0) != Some(target.start_time) {
            return ResumeResult::PidReusedOrExited;
        }
        let status = unsafe { (api.resume)(handle.0) };
        if status >= 0 {
            ResumeResult::Resumed
        } else {
            ResumeResult::Failed(format!(
                "NtResumeProcess failed for PID {} (NTSTATUS 0x{:08X})",
                target.pid, status as u32
            ))
        }
    }

    fn uncork_audio_streams(&self, _streams: &[CorkedAudioStream]) -> usize {
        0
    }

    fn process_start_time(&self, pid: u32) -> Option<u64> {
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let handle = OwnedHandle(raw);
        query_process_start_time_handle(handle.0)
    }
}
