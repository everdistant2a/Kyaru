//! Cross-platform process discovery and Linux Wine/Proton/Gamescope resolution.
//!
//! On Linux, Windows games run inside Wine or Proton prefixes whose Win32 PIDs
//! differ from Linux `/proc/<pid>` PIDs. This module inspects `/proc/<pid>`,
//! resolves `WINEPREFIX` and `dosdevices/` drive mappings, traverses Gamescope
//! wrappers, and prepares Wine/Proton launch contexts for `kyaru-hook-helper.exe`
//! and `frida-server`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WineContext {
    pub prefix: PathBuf,
    pub wine_binary: PathBuf,
    pub launcher_kind: String,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningGameProcess {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub exe_path: Option<String>,
    pub bits: Option<u32>,
    pub is_wine: bool,
    pub wine_prefix: Option<String>,
    pub emulator_platform: Option<String>,
}

/// Returns true if an executable filename is one of Wine's loader binaries.
pub fn is_wine_loader_path(path: &Path) -> bool {
    path.file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|n| {
            matches!(
                n.as_str(),
                "wine" | "wine64" | "wine-preloader" | "wine64-preloader"
            )
        })
}

/// Returns true when a Windows command-line program looks like a user game
/// rather than a Wine/Steam system helper.
pub fn is_wine_game_program(program: &str) -> bool {
    let lower = program.trim().to_ascii_lowercase().replace('/', "\\");
    let name = lower.rsplit('\\').next().unwrap_or_default();
    const SYSTEM_EXES: &[&str] = &[
        "steam.exe",
        "steamwebhelper.exe",
        "start.exe",
        "explorer.exe",
        "services.exe",
        "winedevice.exe",
        "plugplay.exe",
        "svchost.exe",
        "rpcss.exe",
        "conhost.exe",
        "wineboot.exe",
        "winemenubuilder.exe",
        "rundll32.exe",
        "tabtip.exe",
        "winedbg.exe",
        "crashhandler.exe",
    ];
    name.ends_with(".exe")
        && !lower.starts_with("c:\\windows\\")
        && !SYSTEM_EXES.contains(&name)
        && !name.starts_with("kyaru-")
        && !name.starts_with("kimochi-hookd")
        && !name.starts_with("frida-")
}

/// Maps a known console emulator executable name to its `0xDC00/scripts` platform tag.
pub fn detect_emulator_platform(exe_or_name: &str) -> Option<&'static str> {
    let lower = Path::new(exe_or_name)
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| exe_or_name.to_ascii_lowercase());
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    if stem.contains("yuzu") || stem.contains("ryujinx") || stem.contains("eden") || stem.contains("sudachi") || stem.contains("citron") {
        Some("ns")
    } else if stem.contains("vita3k") {
        Some("psvita")
    } else if stem.contains("ppsspp") {
        Some("psp")
    } else if stem.contains("pcsx2") {
        Some("ps2")
    } else if stem.contains("rpcs3") {
        Some("ps3")
    } else if stem.contains("citra") || stem.contains("azahar") || stem.contains("lime3ds") {
        Some("3ds")
    } else if stem.contains("melonds") || stem.contains("desmume") {
        Some("nds")
    } else {
        None
    }
}

/// Parses `/proc/<pid>/environ` (NUL-separated `KEY=VAL` bytes) into a map.
pub fn parse_proc_environ(raw: &[u8]) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for entry in raw.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let s = String::from_utf8_lossy(entry);
        if let Some((k, v)) = s.split_once('=') {
            if !k.is_empty() {
                map.insert(k.to_string(), v.to_string());
            }
        }
    }
    map
}

/// Extracts parent PID from `/proc/<pid>/stat` safely even if comm contains spaces or `)`.
pub fn parse_parent_pid_from_stat(stat: &str) -> Option<u32> {
    let after_comm = stat.rsplit_once(')')?.1;
    // Fields after ')': state (0), ppid (1)
    after_comm.split_whitespace().nth(1)?.parse::<u32>().ok()
}

/// Translates a Windows path inside a Wine prefix (`C:\Games\vn.exe`, `Z:\home\...`)
/// into a Unix path using `prefix/dosdevices/<drive>:`.
pub fn windows_path_to_unix<F>(prefix: &Path, windows_path: &str, read_link: F) -> Option<PathBuf>
where
    F: Fn(&Path) -> Option<PathBuf>,
{
    if windows_path.starts_with('/') {
        return Some(PathBuf::from(windows_path));
    }
    let mut chars = windows_path.chars();
    let drive = chars.next()?.to_ascii_lowercase();
    if !drive.is_ascii_alphabetic() || chars.next()? != ':' {
        return None;
    }
    let devices_dir = format!(
        "{}/dosdevices",
        prefix.to_string_lossy().trim_end_matches('/')
    );
    let drive_link = PathBuf::from(format!("{devices_dir}/{drive}:"));
    let target = read_link(&drive_link)?;
    let target_str = target.to_string_lossy();
    let mut unix = if target_str.starts_with('/') {
        target_str.into_owned()
    } else {
        format!("{devices_dir}/{target_str}")
    };
    for part in windows_path[2..]
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty())
    {
        if !unix.ends_with('/') {
            unix.push('/');
        }
        unix.push_str(part);
    }
    Some(PathBuf::from(unix))
}

/// Translates a Unix path into a Wine `Z:\...` path so Windows helpers inside
/// Wine can access files stored in Kyaru's Linux data directory.
pub fn unix_path_to_wine_z(unix_path: &Path) -> String {
    let raw = unix_path.to_string_lossy();
    let trimmed = raw.trim_start_matches('/');
    format!("Z:\\{}", trimmed.replace('/', "\\"))
}

/// Walks a process tree downward from a wrapper PID (such as `gamescope` or
/// Steam `reaper`) to find the best hookable child game or emulator process.
pub fn resolve_wrapper_descendant(
    root_pid: u32,
    processes: &[RunningGameProcess],
) -> Option<&RunningGameProcess> {
    let mut queue = std::collections::VecDeque::new();
    let mut visited = std::collections::HashSet::new();
    queue.push_back(root_pid);
    visited.insert(root_pid);

    while let Some(current) = queue.pop_front() {
        for proc in processes.iter().filter(|p| p.ppid == current) {
            if !visited.insert(proc.pid) {
                continue;
            }
            if proc.is_wine || proc.emulator_platform.is_some() {
                return Some(proc);
            }
            queue.push_back(proc.pid);
        }
    }
    None
}

/// Lists running game-relevant processes (Wine/Proton games, known emulators,
/// and user-owned foreground candidates).
pub fn list_running_game_processes() -> Vec<RunningGameProcess> {
    #[cfg(target_os = "linux")]
    {
        list_linux_processes()
    }
    #[cfg(not(target_os = "linux"))]
    {
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn list_linux_processes() -> Vec<RunningGameProcess> {
    let self_pid = std::process::id();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if pid == 0 || pid == self_pid {
            continue;
        }
        let proc_dir = entry.path();
        let Ok(stat) = std::fs::read_to_string(proc_dir.join("stat")) else {
            continue;
        };
        let Some(ppid) = parse_parent_pid_from_stat(&stat) else {
            continue;
        };
        let exe_path = std::fs::read_link(proc_dir.join("exe")).ok();
        let is_wine = exe_path.as_deref().is_some_and(is_wine_loader_path);

        let cmdline_bytes = std::fs::read(proc_dir.join("cmdline")).unwrap_or_default();
        let first_arg = cmdline_bytes
            .split(|&b| b == 0)
            .next()
            .map(|b| String::from_utf8_lossy(b).trim().to_string())
            .unwrap_or_default();

        if is_wine {
            if !is_wine_game_program(&first_arg) {
                continue;
            }
            let name = first_arg
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or(&first_arg)
                .to_string();
            let env_bytes = std::fs::read(proc_dir.join("environ")).unwrap_or_default();
            let env_map = parse_proc_environ(&env_bytes);
            let wine_prefix = env_map
                .get("WINEPREFIX")
                .cloned()
                .or_else(|| env_map.get("STEAM_COMPAT_DATA_PATH").map(|p| format!("{p}/pfx")));
            out.push(RunningGameProcess {
                pid,
                ppid,
                name,
                exe_path: Some(first_arg),
                bits: None,
                is_wine: true,
                wine_prefix,
                emulator_platform: None,
            });
            continue;
        }

        let Some(exe) = exe_path else {
            continue;
        };
        let exe_str = exe.to_string_lossy().into_owned();
        if let Some(emu) = detect_emulator_platform(&exe_str) {
            let name = exe
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| exe_str.clone());
            out.push(RunningGameProcess {
                pid,
                ppid,
                name,
                exe_path: Some(exe_str),
                bits: Some(64),
                is_wine: false,
                wine_prefix: None,
                emulator_platform: Some(emu.to_string()),
            });
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.pid.cmp(&b.pid)));
    out
}

/// Builds a `WineContext` from a Linux PID running inside Wine/Proton/umu.
#[cfg(target_os = "linux")]
pub fn inspect_linux_wine_context(pid: u32) -> Result<WineContext, String> {
    let proc_dir = PathBuf::from("/proc").join(pid.to_string());
    let exe = std::fs::read_link(proc_dir.join("exe"))
        .map_err(|e| format!("cannot inspect /proc/{pid}/exe: {e}"))?;
    if !is_wine_loader_path(&exe) {
        return Err(format!("PID {pid} is not a Wine/Proton process"));
    }
    let env_bytes = std::fs::read(proc_dir.join("environ"))
        .map_err(|e| format!("cannot read /proc/{pid}/environ: {e}"))?;
    let raw_env = parse_proc_environ(&env_bytes);
    let prefix = raw_env
        .get("WINEPREFIX")
        .map(PathBuf::from)
        .or_else(|| {
            raw_env
                .get("STEAM_COMPAT_DATA_PATH")
                .map(|p| PathBuf::from(p).join("pfx"))
        })
        .ok_or_else(|| format!("PID {pid} has no WINEPREFIX or STEAM_COMPAT_DATA_PATH"))?;

    // Resolve the wine binary sibling to wine-preloader/wine64-preloader.
    let wine_binary = exe
        .parent()
        .map(|dir| {
            if dir.join("wine64").is_file() {
                dir.join("wine64")
            } else if dir.join("wine").is_file() {
                dir.join("wine")
            } else {
                exe.clone()
            }
        })
        .unwrap_or(exe);

    let mut env = BTreeMap::new();
    for key in [
        "WINEPREFIX",
        "WINEFSYNC",
        "WINEESYNC",
        "WINELOADER",
        "WINESERVER",
        "WINEARCH",
        "STEAM_COMPAT_DATA_PATH",
        "STEAM_COMPAT_CLIENT_INSTALL_PATH",
        "STEAM_COMPAT_INSTALL_PATH",
        "LD_LIBRARY_PATH",
        "PATH",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
    ] {
        if let Some(val) = raw_env.get(key) {
            env.insert(key.to_string(), val.clone());
        }
    }
    env.insert(
        "WINEPREFIX".to_string(),
        prefix.to_string_lossy().into_owned(),
    );
    let launcher_kind = if raw_env.contains_key("UMU_ID") || raw_env.contains_key("PROTON_VERB") {
        env.insert("PROTON_VERB".to_string(), "run".to_string());
        "umu".to_string()
    } else if raw_env.contains_key("STEAM_COMPAT_DATA_PATH") {
        "proton".to_string()
    } else {
        "wine".to_string()
    };

    Ok(WineContext {
        prefix,
        wine_binary,
        launcher_kind,
        env,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_wine_dosdevices_and_unix_z_paths() {
        let prefix = Path::new("/home/user/.steam/compatdata/999/pfx");
        let mapped = windows_path_to_unix(prefix, r"C:\Games\VN\game.exe", |link| {
            if link.ends_with("c:") {
                Some(PathBuf::from("../drive_c"))
            } else {
                None
            }
        });
        assert_eq!(
            mapped,
            Some(PathBuf::from(
                "/home/user/.steam/compatdata/999/pfx/dosdevices/../drive_c/Games/VN/game.exe"
            ))
        );
        assert_eq!(
            unix_path_to_wine_z(Path::new("/home/user/.local/share/kyaru/texthook/luna")),
            r"Z:\home\user\.local\share\kyaru\texthook\luna"
        );
    }

    #[test]
    fn parses_proc_stat_with_parens_and_resolves_gamescope_descendant() {
        assert_eq!(
            parse_parent_pid_from_stat("4242 (Game (JP).exe) S 4100 4242 4100 0 -1"),
            Some(4100)
        );
        let procs = vec![
            RunningGameProcess {
                pid: 100,
                ppid: 1,
                name: "gamescope".into(),
                exe_path: None,
                bits: Some(64),
                is_wine: false,
                wine_prefix: None,
                emulator_platform: None,
            },
            RunningGameProcess {
                pid: 101,
                ppid: 100,
                name: "reaper".into(),
                exe_path: None,
                bits: Some(64),
                is_wine: false,
                wine_prefix: None,
                emulator_platform: None,
            },
            RunningGameProcess {
                pid: 102,
                ppid: 101,
                name: "SubaHibi.exe".into(),
                exe_path: Some("C:\\Games\\SubaHibi.exe".into()),
                bits: Some(32),
                is_wine: true,
                wine_prefix: Some("/pfx".into()),
                emulator_platform: None,
            },
        ];
        let found = resolve_wrapper_descendant(100, &procs).expect("descendant");
        assert_eq!(found.pid, 102);
        assert_eq!(found.name, "SubaHibi.exe");
    }

    #[test]
    fn filters_wine_system_programs_and_detects_emulators() {
        assert!(is_wine_game_program(r"C:\Games\VN\SiglusEngine.exe"));
        assert!(!is_wine_game_program(r"C:\windows\system32\services.exe"));
        assert!(!is_wine_game_program("steamwebhelper.exe"));
        assert!(!is_wine_game_program("kyaru-hook-helper.exe"));
        assert!(!is_wine_game_program("kimochi-hookd.exe"));
        assert!(!is_wine_game_program("kimochi-hookd-x64.exe"));
        assert_eq!(detect_emulator_platform("/usr/bin/ryujinx"), Some("ns"));
        assert_eq!(detect_emulator_platform("C:\\emu\\Vita3K.exe"), Some("psvita"));
        assert_eq!(detect_emulator_platform("/usr/bin/PPSSPPSDL"), Some("psp"));
        assert_eq!(detect_emulator_platform("/usr/bin/firefox"), None);
    }
}
