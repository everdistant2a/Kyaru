//! Game launch command builder, dry-run preview, per-game launch log ring buffer,
//! process spawning, and wrapper-descendant PID discovery for Launch-to-Hook (Phase A).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use super::profiles::{GameLaunchProfile, GameLauncherKind};
use super::runtime::prefixes::{build_prefix_env, PrefixRecord};
use super::runtime::runners::RunnerKind;
use super::runtime::{clean_env, command_available_on_path, RuntimeSettings};
use super::wine::{list_running_game_processes, resolve_wrapper_descendant};

const MAX_LOG_LINES_PER_GAME: usize = 500;

#[derive(Debug, Clone, Copy)]
pub struct AvailableLaunchTools {
    pub umu_run: bool,
    pub gamescope: bool,
    pub firejail: bool,
}

impl AvailableLaunchTools {
    pub fn detect() -> Self {
        Self {
            umu_run: command_available_on_path("umu-run"),
            gamescope: command_available_on_path("gamescope"),
            firejail: command_available_on_path("firejail"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchLogEntry {
    pub timestamp: String,
    pub stream: String,
    pub line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameLaunchLogEvent {
    pub work_uid: String,
    pub timestamp: String,
    pub stream: String,
    pub line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchCommandPreview {
    pub command_line: String,
    pub argv: Vec<String>,
    pub working_dir: String,
    pub effective_env: Vec<(String, String)>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchGameResult {
    pub work_uid: String,
    pub pid: u32,
    pub hooked_pid: Option<u32>,
    pub command_line: String,
    pub warnings: Vec<String>,
}

pub struct LaunchPlan {
    pub argv: Vec<String>,
    pub working_dir: PathBuf,
    pub env: HashMap<String, String>,
    pub display_env: Vec<(String, String)>,
    pub warnings: Vec<String>,
    pub prefix_path: Option<String>,
}

impl LaunchPlan {
    pub fn to_preview(&self) -> LaunchCommandPreview {
        LaunchCommandPreview {
            command_line: format_command_line(&self.argv),
            argv: self.argv.clone(),
            working_dir: self.working_dir.to_string_lossy().into_owned(),
            effective_env: self.display_env.clone(),
            warnings: self.warnings.clone(),
        }
    }
}

pub type LaunchLogSink = Arc<dyn Fn(GameLaunchLogEvent) + Send + Sync>;

#[derive(Clone, Default)]
pub struct LaunchLogManager {
    logs: Arc<Mutex<HashMap<String, VecDeque<LaunchLogEntry>>>>,
    sink: Arc<Mutex<Option<LaunchLogSink>>>,
}

impl LaunchLogManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_sink(&self, sink: LaunchLogSink) {
        if let Ok(mut guard) = self.sink.lock() {
            *guard = Some(sink);
        }
    }

    pub fn push(&self, work_uid: &str, stream: &str, line: impl Into<String>) {
        let entry = LaunchLogEntry {
            timestamp: chrono::Utc::now().to_rfc3339(),
            stream: stream.to_string(),
            line: line.into(),
        };
        if let Ok(mut guard) = self.logs.lock() {
            let q = guard.entry(work_uid.to_string()).or_default();
            if q.len() >= MAX_LOG_LINES_PER_GAME {
                q.pop_front();
            }
            q.push_back(entry.clone());
        }
        if let Ok(guard) = self.sink.lock() {
            if let Some(sink) = guard.as_ref() {
                sink(GameLaunchLogEvent {
                    work_uid: work_uid.to_string(),
                    timestamp: entry.timestamp,
                    stream: entry.stream,
                    line: entry.line,
                });
            }
        }
    }

    pub fn get(&self, work_uid: &str) -> Vec<LaunchLogEntry> {
        self.logs
            .lock()
            .ok()
            .and_then(|g| g.get(work_uid).map(|q| q.iter().cloned().collect()))
            .unwrap_or_default()
    }

    pub fn clear(&self, work_uid: &str) {
        if let Ok(mut guard) = self.logs.lock() {
            guard.remove(work_uid);
        }
    }
}

#[derive(Debug, Clone)]
pub struct ActiveLaunchRecord {
    pub work_uid: String,
    pub pid: u32,
}

#[derive(Clone, Default)]
pub struct ActiveLaunchTracker {
    active: Arc<Mutex<HashMap<String, ActiveLaunchRecord>>>,
}

impl ActiveLaunchTracker {
    pub fn insert(&self, work_uid: String, pid: u32) {
        if let Ok(mut guard) = self.active.lock() {
            guard.insert(work_uid.clone(), ActiveLaunchRecord { work_uid, pid });
        }
    }

    pub fn remove(&self, work_uid: &str) -> Option<ActiveLaunchRecord> {
        self.active.lock().ok().and_then(|mut g| g.remove(work_uid))
    }

    pub fn get(&self, work_uid: &str) -> Option<ActiveLaunchRecord> {
        self.active.lock().ok().and_then(|g| g.get(work_uid).cloned())
    }

    pub fn list_running_work_uids(&self) -> Vec<String> {
        self.active
            .lock()
            .ok()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub fn find_work_uid_by_pid(&self, pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        self.active
            .lock()
            .ok()
            .and_then(|g| g.values().find(|rec| rec.pid == pid).map(|r| r.work_uid.clone()))
    }
}

pub fn split_args(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    shell_words::split(trimmed).unwrap_or_else(|_| {
        trimmed
            .split_whitespace()
            .map(str::to_string)
            .collect()
    })
}

pub fn parse_pre_launch_tokens(raw: &str) -> (Vec<(String, String)>, Vec<String>) {
    let tokens = split_args(raw);
    let mut env_pairs = Vec::new();
    let mut cmd_tokens = Vec::new();
    let mut parsing_env = true;

    for token in tokens {
        if parsing_env {
            if let Some((k, v)) = token.split_once('=') {
                if !k.is_empty()
                    && k.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_')
                {
                    env_pairs.push((k.to_string(), v.to_string()));
                    continue;
                }
            }
            parsing_env = false;
        }
        cmd_tokens.push(token);
    }
    (env_pairs, cmd_tokens)
}

pub fn merge_dll_overrides(
    existing: Option<&str>,
    overrides: &BTreeMap<String, String>,
) -> String {
    let mut merged: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw) = existing {
        for part in raw.split(';') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some((dll, mode)) = trimmed.split_once('=') {
                let d = dll.trim();
                let m = mode.trim();
                if !d.is_empty() {
                    merged.insert(d.to_string(), m.to_string());
                }
            } else {
                merged.insert(trimmed.to_string(), String::new());
            }
        }
    }
    for (dll, mode) in overrides {
        let d = dll.trim();
        let m = mode.trim();
        if !d.is_empty() && !m.is_empty() {
            merged.insert(d.to_string(), m.to_string());
        }
    }
    merged
        .into_iter()
        .map(|(d, m)| {
            if m.is_empty() {
                d
            } else {
                format!("{d}={m}")
            }
        })
        .collect::<Vec<_>>()
        .join(";")
}

pub fn format_command_line(argv: &[String]) -> String {
    shell_words::join(argv)
}

pub fn build_launch_plan(
    profile: &GameLaunchProfile,
    managed_prefix: Option<&PrefixRecord>,
    runtime_settings: &RuntimeSettings,
    tools: AvailableLaunchTools,
) -> Result<LaunchPlan, String> {
    let mut warnings = Vec::new();
    let mut env = clean_env();
    let mut display_keys: HashSet<String> = HashSet::from([
        "WINEPREFIX".to_string(),
        "WINE".to_string(),
        "WINEARCH".to_string(),
        "PROTONPATH".to_string(),
        "GAMEID".to_string(),
        "STORE".to_string(),
        "WINEDLLOVERRIDES".to_string(),
        "LANG".to_string(),
    ]);

    let exe_trimmed = profile.exe_path.trim();
    if profile.launcher_kind != GameLauncherKind::Steam && exe_trimmed.is_empty() {
        return Err("Executable path is not configured for this game".into());
    }
    if !exe_trimmed.is_empty() && !Path::new(exe_trimmed).exists() {
        warnings.push(format!("Executable path '{}' does not exist on disk.", exe_trimmed));
    }

    let working_dir = if !profile.working_dir.trim().is_empty() {
        PathBuf::from(profile.working_dir.trim())
    } else if !exe_trimmed.is_empty() {
        Path::new(exe_trimmed)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    } else {
        PathBuf::from(".")
    };

    let mut runner_cmd: Vec<String> = Vec::new();
    let mut prefix_path: Option<String> = None;

    if let Some(prefix) = managed_prefix {
        prefix_path = Some(prefix.path.clone());
        match build_prefix_env(prefix) {
            Ok((base_env, cmd, _wine_bin)) => {
                env = base_env;
                runner_cmd = cmd;
            }
            Err(err) => {
                warnings.push(err);
                env.insert("WINEPREFIX".into(), prefix.path.clone());
                match prefix.runner_type {
                    RunnerKind::Proton => {
                        env.insert("PROTONPATH".into(), prefix.runner_path.clone());
                        runner_cmd.push("umu-run".into());
                    }
                    RunnerKind::Wine => {
                        runner_cmd.push("wine".into());
                    }
                }
            }
        }
        if prefix.runner_type == RunnerKind::Proton {
            if !tools.umu_run {
                warnings.push("'umu-run' was not found on PATH (required for Proton runners).".into());
            }
            if !profile.umu_gameid.trim().is_empty() {
                env.insert("GAMEID".into(), profile.umu_gameid.trim().to_string());
            }
            if !profile.umu_store.trim().is_empty() {
                env.insert("STORE".into(), profile.umu_store.trim().to_string());
            }
        }
    } else {
        match profile.launcher_kind {
            GameLauncherKind::Wine => {
                if let Some(pfx) = &profile.wine_prefix {
                    env.insert("WINEPREFIX".into(), pfx.clone());
                    prefix_path = Some(pfx.clone());
                }
                runner_cmd.push("wine".into());
            }
            GameLauncherKind::Proton => {
                if !tools.umu_run {
                    warnings.push("'umu-run' was not found on PATH (required for Proton).".into());
                }
                if let Some(pfx) = &profile.wine_prefix {
                    env.insert("WINEPREFIX".into(), pfx.clone());
                    prefix_path = Some(pfx.clone());
                }
                if let Some(proton) = &profile.proton_path {
                    env.insert("PROTONPATH".into(), proton.clone());
                }
                if !profile.umu_gameid.trim().is_empty() {
                    env.insert("GAMEID".into(), profile.umu_gameid.trim().to_string());
                }
                if !profile.umu_store.trim().is_empty() {
                    env.insert("STORE".into(), profile.umu_store.trim().to_string());
                }
                runner_cmd.push("umu-run".into());
            }
            GameLauncherKind::Steam => {
                let app_id = profile
                    .steam_app_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Steam AppID is required for Steam launch mode".to_string())?;
                runner_cmd.push("steam".into());
                runner_cmd.push("-applaunch".into());
                runner_cmd.push(app_id.to_string());
            }
            GameLauncherKind::Native | GameLauncherKind::Emulator => {}
        }
    }

    if profile.locale_emulator && !profile.env_vars.contains_key("LANG") {
        env.insert("LANG".into(), "ja_JP.UTF-8".into());
    }

    let (pre_env, pre_cmd) = parse_pre_launch_tokens(&profile.pre_launch_args);
    for (k, v) in pre_env {
        display_keys.insert(k.clone());
        env.insert(k, v);
    }

    for (k, v) in &profile.env_vars {
        let trimmed = k.trim();
        if !trimmed.is_empty() {
            display_keys.insert(trimmed.to_string());
            env.insert(trimmed.to_string(), v.clone());
        }
    }

    if !profile.dll_overrides.is_empty() {
        let merged = merge_dll_overrides(
            env.get("WINEDLLOVERRIDES").map(String::as_str),
            &profile.dll_overrides,
        );
        if !merged.is_empty() {
            env.insert("WINEDLLOVERRIDES".into(), merged);
            display_keys.insert("WINEDLLOVERRIDES".into());
        }
    }

    let mut argv = Vec::new();
    argv.extend(pre_cmd);

    if profile.disable_network {
        if !tools.firejail {
            warnings.push("'firejail' was not found on PATH (required for network isolation).".into());
        }
        argv.push("firejail".into());
        argv.push("--noprofile".into());
        argv.push("--net=none".into());
        argv.push("--".into());
    }

    if profile.gamescope_upscale {
        if !tools.gamescope {
            warnings.push("'gamescope' was not found on PATH.".into());
        }
        argv.push("gamescope".into());
        let params_str = if !profile.gamescope_params.trim().is_empty() {
            profile.gamescope_params.as_str()
        } else {
            runtime_settings.gamescope_default_params.as_str()
        };
        argv.extend(split_args(params_str));
        argv.push("--".into());
    }

    argv.extend(runner_cmd);
    if profile.launcher_kind != GameLauncherKind::Steam {
        argv.push(exe_trimmed.to_string());
    }
    argv.extend(profile.launch_args.iter().cloned());

    let mut display_sorted: Vec<String> = display_keys.into_iter().collect();
    display_sorted.sort();
    let display_env = display_sorted
        .into_iter()
        .filter_map(|k| env.get(&k).map(|v| (k, v.clone())))
        .collect();

    Ok(LaunchPlan {
        argv,
        working_dir,
        env,
        display_env,
        warnings,
        prefix_path,
    })
}

pub async fn run_lifecycle_script(
    script_path: &str,
    working_dir: &Path,
    env: &HashMap<String, String>,
    wait: bool,
    work_uid: &str,
    logs: &LaunchLogManager,
) -> Result<(), String> {
    let trimmed = script_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    logs.push(work_uid, "system", format!("Running script: {trimmed}"));
    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.arg("-c").arg(trimmed);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(trimmed);
        c
    };

    cmd.current_dir(working_dir)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if wait {
        let status = cmd
            .status()
            .await
            .map_err(|e| format!("Failed running script '{trimmed}': {e}"))?;
        if !status.success() {
            return Err(format!("Pre-launch script exited with status {status}"));
        }
    } else {
        cmd.spawn()
            .map_err(|e| format!("Failed spawning script '{trimmed}': {e}"))?;
    }
    Ok(())
}

/// Spawns the game according to `plan`, streams stdout/stderr to `logs`,
/// tracks the process in `tracker`, and runs `exit_script` + `on_exit` when it terminates.
#[allow(clippy::too_many_arguments)]
pub async fn spawn_game_process<F>(
    work_uid: String,
    plan: &LaunchPlan,
    pre_launch_script: &str,
    pre_launch_script_wait: bool,
    exit_script: String,
    logs: LaunchLogManager,
    tracker: ActiveLaunchTracker,
    on_exit: F,
) -> Result<u32, String>
where
    F: FnOnce() + Send + 'static,
{
    if plan.argv.is_empty() {
        return Err("Empty launch command".into());
    }

    run_lifecycle_script(
        pre_launch_script,
        &plan.working_dir,
        &plan.env,
        pre_launch_script_wait,
        &work_uid,
        &logs,
    )
    .await?;

    let cmd_line = format_command_line(&plan.argv);
    logs.push(&work_uid, "system", format!("Launching: {cmd_line}"));

    let mut cmd = Command::new(&plan.argv[0]);
    cmd.args(&plan.argv[1..])
        .current_dir(&plan.working_dir)
        .env_clear()
        .envs(&plan.env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn '{}': {e}", plan.argv[0]))?;
    let pid = child.id().unwrap_or(0);
    tracker.insert(work_uid.clone(), pid);

    if let Some(stdout) = child.stdout.take() {
        let uid = work_uid.clone();
        let logs_c = logs.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                logs_c.push(&uid, "stdout", line);
            }
        });
    }

    if let Some(stderr) = child.stderr.take() {
        let uid = work_uid.clone();
        let logs_c = logs.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                logs_c.push(&uid, "stderr", line);
            }
        });
    }

    let working_dir = plan.working_dir.clone();
    let env_clone = plan.env.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        tracker.remove(&work_uid);
        match status {
            Ok(s) => logs.push(&work_uid, "system", format!("Process exited ({s})")),
            Err(e) => logs.push(&work_uid, "system", format!("Process wait error: {e}")),
        }
        if !exit_script.trim().is_empty() {
            let _ = run_lifecycle_script(
                &exit_script,
                &working_dir,
                &env_clone,
                true,
                &work_uid,
                &logs,
            )
            .await;
        }
        on_exit();
    });

    Ok(pid)
}

/// Polls `/proc` briefly after spawning a game (through `umu-run`, `gamescope`,
/// `firejail`, or `wine`) to locate the hookable descendant game PID.
pub async fn wait_for_hookable_pid(
    spawned_pid: u32,
    exe_path: &str,
    prefix_path: Option<&str>,
    timeout_ms: u64,
) -> Option<u32> {
    let exe_name = Path::new(exe_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase());
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);

    while std::time::Instant::now() < deadline {
        let procs = list_running_game_processes();
        if let Some(desc) = resolve_wrapper_descendant(spawned_pid, &procs) {
            return Some(desc.pid);
        }
        if let Some(ref target_name) = exe_name {
            if let Some(matched) = procs.iter().find(|p| {
                let name_matches = p.name.to_ascii_lowercase() == *target_name;
                let prefix_matches = prefix_path
                    .map(|pfx| p.wine_prefix.as_deref() == Some(pfx))
                    .unwrap_or(true);
                name_matches && prefix_matches
            }) {
                return Some(matched.pid);
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }
    None
}

pub fn stop_launched_process(pid: u32) -> Result<(), String> {
    if pid == 0 {
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "android")))]
    {
        let res = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        if res != 0 {
            return Err(format!("Failed sending SIGTERM to PID {pid}"));
        }
        Ok(())
    }
    #[cfg(target_os = "android")]
    {
        let _ = pid;
        Err("Stopping local game processes is not supported on Android".to_string())
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_dll_overrides_and_builds_proton_gamescope_firejail_plan() {
        let mut profile = GameLaunchProfile::new("work-1");
        profile.exe_path = "/games/VN/game.exe".into();
        profile.launcher_kind = GameLauncherKind::Proton;
        profile.gamescope_upscale = true;
        profile.gamescope_params = "-W 1920 -H 1080".into();
        profile.disable_network = true;
        profile.pre_launch_args = "FOO=bar gamemoderun".into();
        profile.env_vars.insert("LANG".into(), "ja_JP.UTF-8".into());
        profile.dll_overrides.insert("quartz".into(), "n,b".into());
        profile.launch_args = vec!["--windowed".into()];

        let prefix = PrefixRecord {
            name: "vn-jp".into(),
            path: "/prefixes/vn-jp".into(),
            runner_path: "/runners/GE-Proton".into(),
            runner_type: RunnerKind::Proton,
            arch: super::super::runtime::prefixes::PrefixArch::Win64,
            codecs: vec![],
            winetricks: vec![],
            fonts_linked: false,
            dpi_scaled: false,
            wayland_driver: false,
            dxvk_installed: false,
            updated_at: String::new(),
        };

        let plan = build_launch_plan(
            &profile,
            Some(&prefix),
            &RuntimeSettings::default(),
            AvailableLaunchTools {
                umu_run: true,
                gamescope: true,
                firejail: false,
            },
        )
        .unwrap();

        assert_eq!(plan.argv[0], "gamemoderun");
        assert!(plan.argv.contains(&"firejail".to_string()));
        assert!(plan.argv.contains(&"--net=none".to_string()));
        assert!(plan.argv.contains(&"gamescope".to_string()));
        assert!(plan.argv.contains(&"umu-run".to_string()));
        assert!(plan.argv.contains(&"/games/VN/game.exe".to_string()));
        assert_eq!(plan.env.get("FOO").map(String::as_str), Some("bar"));
        assert_eq!(plan.env.get("LANG").map(String::as_str), Some("ja_JP.UTF-8"));
        assert_eq!(
            plan.env.get("WINEDLLOVERRIDES").map(String::as_str),
            Some("quartz=n,b")
        );
        // Firejail unavailable generates a clear warning
        assert!(plan.warnings.iter().any(|w| w.contains("firejail")));
    }

    #[test]
    fn merges_existing_and_new_dll_overrides() {
        let mut overrides = BTreeMap::new();
        overrides.insert("quartz".into(), "n,b".into());
        overrides.insert("d3d9".into(), "n".into());
        let merged = merge_dll_overrides(Some("d3d9=b;wmp=n"), &overrides);
        assert_eq!(merged, "d3d9=n;quartz=n,b;wmp=n");
    }
}
