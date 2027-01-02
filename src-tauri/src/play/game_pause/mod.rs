//! Crash-safe Linux/Windows game pause engine (`PauseManager`), atomic crash
//! journal, out-of-process EOF watchdog guard, and platform backends.

pub mod guard;
pub mod journal;
#[cfg(target_os = "linux")]
pub mod linux;
pub mod manager;
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
pub mod unsupported;
#[cfg(target_os = "windows")]
pub mod windows;

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

pub use crate::play::audio_ring::PauseSpan;
pub use guard::{
    maybe_run_pause_guard_from_args, run_pause_guard_stdio, GuardClient, GuardMessage,
    GuardSpawnConfig, PAUSE_GUARD_ARG,
};
pub use journal::{clear_journal, journal_path, read_journal, write_journal, PauseJournal};
pub use manager::PauseManager;

/// Active hold reason keeping the target game suspended.
///
/// The target process remains paused while *any* reason is active and resumes
/// immediately when the final reason is released.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PauseReason {
    Lookup,
    RadialMenu,
    CropEditor,
    Manual,
}

/// Snapshot of a suspended OS process paired with its platform-native start
/// timestamp so crash recovery and resume never signal a recycled PID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuspendedTarget {
    pub pid: u32,
    /// Platform-specific process start timestamp:
    /// - Linux: `/proc/<pid>/stat` field 22 (`starttime` in clock ticks since boot)
    /// - Windows: `GetProcessTimes` creation `FILETIME` as a 64-bit tick value
    pub start_time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Best-effort audio stream muted/corked while a game process is suspended so
/// PipeWire/PulseAudio playback buffers do not loop/stutter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorkedAudioStream {
    pub pid: u32,
    pub stream_id: String,
}

/// Serializable status snapshot exposed to the overlay, Play workbench, and
/// escape-hatch UI.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseStatusSnapshot {
    pub paused: bool,
    pub supported: bool,
    pub target_pid: Option<u32>,
    pub suspended_pids: Vec<u32>,
    pub active_reasons: Vec<PauseReason>,
    pub notice: Option<String>,
    pub recovered_pids: Vec<u32>,
    pub corked_audio: bool,
    pub paused_since_ms: Option<i64>,
}

/// Result of inspecting and recovering an on-disk crash journal on startup.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    pub recovered_pids: Vec<u32>,
    pub skipped_pids: Vec<u32>,
    pub uncorked_streams: usize,
    pub notice: Option<String>,
}

/// Outcome of attempting to discover a process tree for `target_pid`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoverOutcome {
    Ready {
        targets: Vec<SuspendedTarget>,
        notice: Option<String>,
    },
    Refused {
        notice: String,
    },
    Unsupported {
        notice: String,
    },
}

/// Outcome of suspending previously discovered targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SuspendOutcome {
    Suspended {
        targets: Vec<SuspendedTarget>,
        corked_audio: Vec<CorkedAudioStream>,
        notice: Option<String>,
    },
    Refused {
        notice: String,
    },
    Unsupported {
        notice: String,
    },
}

/// Result of attempting to resume a single `SuspendedTarget` after verifying
/// its live process start timestamp.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeResult {
    Resumed,
    PidReusedOrExited,
    Failed(String),
}

/// Platform abstraction for suspending/resuming game process trees.
pub trait PauseBackend: Send + Sync {
    fn is_supported(&self) -> bool;

    /// Discovers safe targets rooted at `target_pid` without suspending them
    /// yet, so the manager can persist the crash journal and arm the watchdog
    /// guard *before* freezing any process.
    fn discover_targets(&self, target_pid: u32) -> DiscoverOutcome;

    /// Suspends the previously discovered targets (re-verifying start times)
    /// and optionally corks/mutes their playback audio streams.
    fn suspend_targets(&self, targets: &[SuspendedTarget]) -> SuspendOutcome;

    /// Verifies `target.start_time` against the live OS process and resumes it
    /// only if the timestamp matches.
    fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult;

    /// Restores any audio streams previously corked/muted during pause.
    fn uncork_audio_streams(&self, streams: &[CorkedAudioStream]) -> usize;

    /// Reads the live process start timestamp for `pid`, if the process exists
    /// and can be inspected.
    fn process_start_time(&self, pid: u32) -> Option<u64>;
}

/// Default OS-native backend selected at compile time.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemPauseBackend;

impl PauseBackend for SystemPauseBackend {
    fn is_supported(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.is_supported()
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.is_supported()
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.is_supported()
        }
    }

    fn discover_targets(&self, target_pid: u32) -> DiscoverOutcome {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.discover_targets(target_pid)
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.discover_targets(target_pid)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.discover_targets(target_pid)
        }
    }

    fn suspend_targets(&self, targets: &[SuspendedTarget]) -> SuspendOutcome {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.suspend_targets(targets)
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.suspend_targets(targets)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.suspend_targets(targets)
        }
    }

    fn resume_target(&self, target: &SuspendedTarget) -> ResumeResult {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.resume_target(target)
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.resume_target(target)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.resume_target(target)
        }
    }

    fn uncork_audio_streams(&self, streams: &[CorkedAudioStream]) -> usize {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.uncork_audio_streams(streams)
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.uncork_audio_streams(streams)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.uncork_audio_streams(streams)
        }
    }

    fn process_start_time(&self, pid: u32) -> Option<u64> {
        #[cfg(target_os = "linux")]
        {
            linux::LinuxPauseBackend.process_start_time(pid)
        }
        #[cfg(target_os = "windows")]
        {
            windows::WindowsPauseBackend.process_start_time(pid)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            unsupported::UnsupportedPauseBackend.process_start_time(pid)
        }
    }
}

/// Normalizes a process name or basename for case-insensitive matching.
fn normalize_process_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let basename = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed);
    basename.to_ascii_lowercase()
}

/// Returns true if `name` is a known Linux Wayland/X11 compositor, display
/// server, desktop shell, init/session daemon, or audio daemon that Kyaru must
/// never suspend.
pub fn is_protected_linux_process_name(name: &str) -> bool {
    let norm = normalize_process_name(name);
    matches!(
        norm.as_str(),
        "systemd"
            | "init"
            | "hyprland"
            | "sway"
            | "kwin"
            | "kwin_wayland"
            | "kwin_x11"
            | "gnome-shell"
            | "mutter"
            | "weston"
            | "river"
            | "niri"
            | "wayfire"
            | "labwc"
            | "cage"
            | "gamescope"
            | "xorg"
            | "xwayland"
            | "openbox"
            | "i3"
            | "bspwm"
            | "awesome"
            | "dwm"
            | "xfwm4"
            | "marco"
            | "cinnamon"
            | "plasmashell"
            | "dbus-daemon"
            | "dbus-broker"
            | "pipewire"
            | "pipewire-pulse"
            | "wireplumber"
            | "pulseaudio"
            | "seatd"
            | "systemd-logind"
            | "sddm"
            | "gdm"
            | "gdm3"
            | "lightdm"
            | "greetd"
            | "wineserver"
            | "kyaru"
            | "kyaru_pause_guard"
    )
}

/// Pure Linux process safety check shared by the Linux backend and unit tests.
pub fn classify_linux_process_safety(
    pid: u32,
    self_pid: u32,
    ancestor_pids: &HashSet<u32>,
    comm: Option<&str>,
    exe_basename: Option<&str>,
) -> Result<(), String> {
    if pid <= 1 {
        return Err(format!("Refusing to pause system PID {pid}."));
    }
    if pid == self_pid {
        return Err("Refusing to pause Kyaru's own process.".into());
    }
    if ancestor_pids.contains(&pid) {
        return Err(format!(
            "Refusing to pause ancestor/session process (PID {pid})."
        ));
    }
    if let Some(name) = comm.filter(|n| is_protected_linux_process_name(n)) {
        return Err(format!(
            "Refusing to pause desktop compositor or system process '{name}' (PID {pid})."
        ));
    }
    if let Some(name) = exe_basename.filter(|n| is_protected_linux_process_name(n)) {
        return Err(format!(
            "Refusing to pause desktop compositor or system process '{name}' (PID {pid})."
        ));
    }
    Ok(())
}

/// Returns true if `name` matches a known Windows critical system process or
/// desktop shell component.
pub fn is_protected_windows_system_name(name: &str) -> bool {
    let norm = normalize_process_name(name);
    let stem = norm.strip_suffix(".exe").unwrap_or(&norm);
    matches!(
        stem,
        "system"
            | "registry"
            | "memory compression"
            | "smss"
            | "csrss"
            | "wininit"
            | "winlogon"
            | "services"
            | "lsass"
            | "lsaiso"
            | "svchost"
            | "dwm"
            | "explorer"
            | "sihost"
            | "taskhostw"
            | "ctfmon"
            | "fontdrvhost"
            | "audiodg"
            | "spoolsv"
            | "msmpeng"
            | "nissrv"
            | "securityhealthservice"
            | "runtimebroker"
            | "shellexperiencehost"
            | "startmenuexperiencehost"
            | "textinputhost"
            | "conhost"
            | "kyaru"
            | "kyaru_pause_guard"
    )
}

/// Returns true if `name` or `full_path` matches a known Windows anti-cheat
/// service/driver helper that must never be suspended.
pub fn is_known_windows_anticheat(name: Option<&str>, full_path: Option<&str>) -> bool {
    const PATTERNS: &[&str] = &[
        "easyanticheat",
        "eac_launcher",
        "vgc.exe",
        "vgtray.exe",
        "beservice",
        "bedaisy",
        "faceit",
        "gameguard",
        "gamemon.des",
        "gamemon64.des",
        "nprotect",
        "mhyprot",
        "hoyokprotect",
        "xigncode",
        "xcorona",
        "xhunter",
        "ricochet",
        "punkbuster",
        "pnkbstra",
        "pnkbstrb",
        "equ8",
        "wellbia",
        "neacsafe",
        "ace-guard",
        "sguard64",
        "sguardsvc",
        "anticheat",
        "riot vanguard",
        "battleye",
    ];

    for candidate in [name, full_path].into_iter().flatten() {
        let lower = candidate.to_ascii_lowercase();
        if PATTERNS.iter().any(|pat| lower.contains(pat)) {
            return true;
        }
    }
    false
}

/// Returns true if a Windows image path resides inside the core Windows system
/// directories (`\Windows\System32\` or `\Windows\SysWOW64\`).
pub fn is_windows_system_directory_image(full_path: &str) -> bool {
    let lower = full_path.replace('/', "\\").to_ascii_lowercase();
    lower.contains("\\windows\\system32\\") || lower.contains("\\windows\\syswow64\\")
}

/// Pure Windows process safety classifier (compiled on all platforms so unit
/// tests on Linux validate protected, elevated, ancestor, and anti-cheat rules).
pub fn classify_windows_process_safety(
    pid: u32,
    self_pid: u32,
    ancestor_pids: &HashSet<u32>,
    image_name: Option<&str>,
    full_path: Option<&str>,
    suspend_access_denied: bool,
) -> Result<(), String> {
    if pid == 0 || pid == 4 {
        return Err(format!("Refusing to pause Windows system PID {pid}."));
    }
    if pid == self_pid {
        return Err("Refusing to pause Kyaru's own process.".into());
    }
    if ancestor_pids.contains(&pid) {
        return Err(format!(
            "Refusing to pause ancestor/session process (PID {pid})."
        ));
    }
    if is_known_windows_anticheat(image_name, full_path) {
        let label = image_name.unwrap_or("anti-cheat process");
        return Err(format!(
            "Auto-pause skipped: '{label}' (PID {pid}) is protected by anti-cheat software."
        ));
    }
    if let Some(name) = image_name.filter(|n| is_protected_windows_system_name(n)) {
        return Err(format!(
            "Refusing to pause protected Windows system process '{name}' (PID {pid})."
        ));
    }
    if let Some(path) = full_path.filter(|p| is_windows_system_directory_image(p)) {
        return Err(format!(
            "Refusing to pause Windows system executable '{path}' (PID {pid})."
        ));
    }
    if suspend_access_denied {
        let label = image_name.unwrap_or("target process");
        return Err(format!(
            "Auto-pause skipped: Windows denied suspend access to '{label}' (PID {pid}); it may be elevated (administrator) or OS-protected."
        ));
    }
    Ok(())
}

#[cfg(test)]
mod safety_tests {
    use super::*;

    #[test]
    fn linux_safety_rejects_init_self_ancestors_and_compositors() {
        let ancestors: HashSet<u32> = [1, 100, 200].into_iter().collect();
        assert!(classify_linux_process_safety(0, 500, &ancestors, Some("game"), None).is_err());
        assert!(classify_linux_process_safety(1, 500, &ancestors, Some("systemd"), None).is_err());
        assert!(classify_linux_process_safety(500, 500, &ancestors, Some("kyaru"), None).is_err());
        assert!(classify_linux_process_safety(200, 500, &ancestors, Some("bash"), None).is_err());
        for comp in ["Hyprland", "sway", "kwin_wayland", "gnome-shell", "Xorg", "Xwayland"] {
            let err = classify_linux_process_safety(900, 500, &ancestors, Some(comp), None)
                .expect_err("compositor must be rejected");
            assert!(err.contains("compositor") || err.contains("system"));
        }
        assert!(
            classify_linux_process_safety(901, 500, &ancestors, Some("siglusengine.exe"), None)
                .is_ok()
        );
    }

    #[test]
    fn windows_safety_rejects_system_anticheat_and_elevated_processes() {
        let ancestors: HashSet<u32> = [4, 300].into_iter().collect();
        assert!(classify_windows_process_safety(0, 800, &ancestors, Some("System"), None, false).is_err());
        assert!(classify_windows_process_safety(4, 800, &ancestors, Some("System"), None, false).is_err());
        assert!(classify_windows_process_safety(800, 800, &ancestors, Some("kyaru.exe"), None, false).is_err());
        assert!(classify_windows_process_safety(300, 800, &ancestors, Some("explorer.exe"), None, false).is_err());

        for sys in ["dwm.exe", "explorer.exe", "csrss.exe", "lsass.exe", "winlogon.exe"] {
            assert!(
                classify_windows_process_safety(1200, 800, &ancestors, Some(sys), None, false)
                    .is_err(),
                "{sys} must be rejected"
            );
        }

        for ac in [
            "EasyAntiCheat_EOS.exe",
            "vgc.exe",
            "BEService.exe",
            "HoYoKProtect.exe",
            "GameGuard.des",
            "XignCode.exe",
        ] {
            let err = classify_windows_process_safety(
                1500,
                800,
                &ancestors,
                Some(ac),
                Some(&format!(r"C:\Program Files\{ac}")),
                false,
            )
            .expect_err("anti-cheat must be rejected");
            assert!(err.contains("anti-cheat"), "unexpected error: {err}");
        }

        let elevated = classify_windows_process_safety(
            1600,
            800,
            &ancestors,
            Some("game.exe"),
            Some(r"C:\Games\VN\game.exe"),
            true,
        )
        .expect_err("access denied must return notice");
        assert!(elevated.contains("elevated") || elevated.contains("OS-protected"));

        assert!(classify_windows_process_safety(
            1600,
            800,
            &ancestors,
            Some("game.exe"),
            Some(r"C:\Games\VN\game.exe"),
            false,
        )
        .is_ok());
    }
}
