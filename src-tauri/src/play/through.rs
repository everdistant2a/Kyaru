//! Wrapper-window process resolution (`through.rs`) modeled on Kimochi.
//!
//! When a game runs inside a wrapper window (`gamescope`, Steam `reaper`,
//! ShaderGlass, or a Wine desktop), hooking the wrapper's own PID reaches none
//! of the game's text. This module resolves the real hookable game process in
//! priority order:
//! 1. User's **Custom Hook Process** override (`custom_hook_process` matched by
//!    lowercased executable filename) -> `Via { app, auto: false }`.
//! 2. Automatic descendant discovery under `gamescope` / `reaper` ->
//!    `Via { app, auto: true }`.
//! 3. Otherwise the window's own PID directly (`via: None`).

use std::collections::{BTreeMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

use super::wine::RunningGameProcess;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookVia {
    /// Program whose window is being captured (e.g. `gamescope`, `ShaderGlass.exe`).
    pub app: String,
    /// `true` when discovered automatically under gamescope/reaper; `false` when chosen by user.
    pub auto: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookProcessChoice {
    pub pid: u32,
    pub name: String,
    pub exe: String,
    pub bits: u32,
    pub wine: bool,
    pub emulator_platform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookProcessesResponse {
    pub window: Option<String>,
    pub window_exe: Option<String>,
    pub processes: Vec<HookProcessChoice>,
}

/// Normalizes a path or filename into a lowercased executable basename (`Game.exe` -> `game.exe`).
pub fn program_name(raw: &str) -> String {
    raw.trim()
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

pub fn is_auto_wrapper_app(app_or_exe: &str) -> bool {
    let name = program_name(app_or_exe);
    let stem = name.strip_suffix(".exe").unwrap_or(&name);
    matches!(
        stem,
        "gamescope" | "reaper" | "pressure-vessel-adverb" | "srt-bwrap"
    )
}

/// Finds the first running process matching `wanted_program` (excluding `window_pid`).
/// Prefers the root process when a program spawns multiple worker/renderer children.
pub fn find_linked_process<'a>(
    running: &'a [RunningGameProcess],
    wanted_program: &str,
    window_pid: Option<u32>,
) -> Option<&'a RunningGameProcess> {
    let want = program_name(wanted_program);
    if want.is_empty() {
        return None;
    }
    let matches: Vec<&RunningGameProcess> = running
        .iter()
        .filter(|p| Some(p.pid) != window_pid && program_name(&p.name) == want)
        .collect();
    if matches.is_empty() {
        return None;
    }
    matches
        .iter()
        .copied()
        .find(|p| {
            running
                .iter()
                .find(|parent| parent.pid == p.ppid)
                .map(|parent| program_name(&parent.name))
                .as_deref()
                != Some(want.as_str())
        })
        .or_else(|| matches.first().copied())
}

/// Walks downward from `root_pid` (breadth-first) and returns the deepest
/// hookable game or emulator descendant (e.g. a Wine VN launched under `gamescope`).
pub fn find_deepest_descendant<'a>(
    root_pid: u32,
    running: &'a [RunningGameProcess],
) -> Option<&'a RunningGameProcess> {
    let mut queue = VecDeque::new();
    let mut visited = HashSet::new();
    queue.push_back(root_pid);
    visited.insert(root_pid);

    let mut best: Option<&'a RunningGameProcess> = None;
    while let Some(cur) = queue.pop_front() {
        for proc in running.iter().filter(|p| p.ppid == cur) {
            if !visited.insert(proc.pid) {
                continue;
            }
            if proc.is_wine || proc.emulator_platform.is_some() {
                best = Some(proc);
            }
            queue.push_back(proc.pid);
        }
    }
    best
}

/// Resolves the actual hookable process for a captured window, returning
/// `(resolved_process, optional_via)`.
pub fn resolve_target_process<'a>(
    window_pid: Option<u32>,
    window_app: Option<&str>,
    custom_hook_process: Option<&str>,
    running: &'a [RunningGameProcess],
) -> (Option<&'a RunningGameProcess>, Option<HookVia>) {
    let app_label = window_app
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("window");

    // 1. Explicit user Custom Hook Process override
    if let Some(custom) = custom_hook_process.filter(|s| !s.trim().is_empty()) {
        if let Some(linked) = find_linked_process(running, custom, window_pid) {
            return (
                Some(linked),
                Some(HookVia {
                    app: app_label.to_string(),
                    auto: false,
                }),
            );
        }
    }

    // 2. Automatic descendant resolution under Gamescope / Steam reaper
    if let Some(wpid) = window_pid {
        if is_auto_wrapper_app(app_label) {
            if let Some(desc) = find_deepest_descendant(wpid, running) {
                return (
                    Some(desc),
                    Some(HookVia {
                        app: app_label.to_string(),
                        auto: true,
                    }),
                );
            }
        }
        // 3. Window's own process directly
        if let Some(direct) = running.iter().find(|p| p.pid == wpid) {
            return (Some(direct), None);
        }
        // Even if the window isn't named "gamescope", check if it wraps a hookable child
        if let Some(desc) = find_deepest_descendant(wpid, running) {
            return (
                Some(desc),
                Some(HookVia {
                    app: app_label.to_string(),
                    auto: true,
                }),
            );
        }
    }

    (None, None)
}

/// Deduplicates running hookable processes by lowercased program name for the
/// Custom Hook Process picker dialog (`HookProcessDialog`).
pub fn list_hookable_process_choices(
    running: &[RunningGameProcess],
    exclude_pid: Option<u32>,
) -> Vec<HookProcessChoice> {
    let mut by_prog: BTreeMap<String, HookProcessChoice> = BTreeMap::new();
    for p in running {
        if Some(p.pid) == exclude_pid {
            continue;
        }
        let key = program_name(&p.name);
        if key.is_empty() {
            continue;
        }
        by_prog.entry(key).or_insert_with(|| HookProcessChoice {
            pid: p.pid,
            name: p.name.clone(),
            exe: p.exe_path.clone().unwrap_or_else(|| p.name.clone()),
            bits: p.bits.unwrap_or(64),
            wine: p.is_wine,
            emulator_platform: p.emulator_platform.clone(),
        });
    }
    by_prog.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc_entry(pid: u32, ppid: u32, name: &str, wine: bool) -> RunningGameProcess {
        RunningGameProcess {
            pid,
            ppid,
            name: name.into(),
            exe_path: Some(format!("C:\\Games\\{name}")),
            bits: Some(32),
            is_wine: wine,
            wine_prefix: wine.then(|| "/pfx".into()),
            emulator_platform: None,
        }
    }

    #[test]
    fn resolves_custom_override_before_gamescope_descendant() {
        let running = vec![
            proc_entry(100, 1, "gamescope", false),
            proc_entry(101, 100, "reaper", false),
            proc_entry(102, 101, "SubaHibi.exe", true),
            proc_entry(205, 1, "Clannad.exe", true),
        ];

        // Auto Gamescope discovery
        let (target, via) = resolve_target_process(Some(100), Some("gamescope"), None, &running);
        assert_eq!(target.unwrap().pid, 102);
        assert_eq!(
            via,
            Some(HookVia {
                app: "gamescope".into(),
                auto: true
            })
        );

        // User custom override takes precedence
        let (target2, via2) =
            resolve_target_process(Some(100), Some("gamescope"), Some("Clannad.exe"), &running);
        assert_eq!(target2.unwrap().pid, 205);
        assert_eq!(
            via2,
            Some(HookVia {
                app: "gamescope".into(),
                auto: false
            })
        );
    }
}
