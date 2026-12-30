//! Managed Wine/Proton prefix registry (`<app_data_dir>/play/prefixes.json`),
//! prefix creation/editing, font symlinking, DPI/Wayland/DXVK configuration,
//! and prefix utility runners (`winecfg`, `regedit`, `taskmgr`, terminal).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;
use crate::play::profiles::GameLaunchProfile;

use super::codecs;
use super::runners::RunnerKind;
use super::tasks::{run_cancellable_command, TaskEmitter};
use super::winetricks;
use super::{clean_env, command_available_on_path, ResolvedRuntimePaths};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefixArch {
    #[default]
    Win64,
    Win32,
}

impl PrefixArch {
    pub fn as_winearch(self) -> &'static str {
        match self {
            Self::Win64 => "win64",
            Self::Win32 => "win32",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixRecord {
    pub name: String,
    pub path: String,
    pub runner_path: String,
    pub runner_type: RunnerKind,
    #[serde(default)]
    pub arch: PrefixArch,
    #[serde(default)]
    pub codecs: Vec<String>,
    #[serde(default)]
    pub winetricks: Vec<String>,
    #[serde(default)]
    pub fonts_linked: bool,
    #[serde(default)]
    pub dpi_scaled: bool,
    #[serde(default)]
    pub wayland_driver: bool,
    #[serde(default)]
    pub dxvk_installed: bool,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixView {
    pub name: String,
    pub path: String,
    pub runner_path: String,
    pub runner_type: RunnerKind,
    pub arch: PrefixArch,
    pub codecs: Vec<String>,
    pub winetricks: Vec<String>,
    pub fonts_linked: bool,
    pub dpi_scaled: bool,
    pub wayland_driver: bool,
    pub dxvk_installed: bool,
    pub updated_at: String,
    pub exists_on_disk: bool,
    pub runner_name: String,
    pub runner_valid: bool,
    pub used_by_games: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePrefixRequest {
    pub name: String,
    pub runner_path: String,
    #[serde(default)]
    pub arch: PrefixArch,
    #[serde(default)]
    pub codecs: Vec<String>,
    #[serde(default)]
    pub winetricks: Vec<String>,
    #[serde(default)]
    pub link_fonts: bool,
    #[serde(default)]
    pub dpi_scaled: bool,
    #[serde(default)]
    pub wayland_driver: bool,
    #[serde(default)]
    pub install_dxvk: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditPrefixRequest {
    pub name: String,
    #[serde(default)]
    pub runner_path: Option<String>,
    #[serde(default)]
    pub add_codecs: Vec<String>,
    #[serde(default)]
    pub add_winetricks: Vec<String>,
    #[serde(default)]
    pub link_fonts: Option<bool>,
    #[serde(default)]
    pub dpi_scaled: Option<bool>,
    #[serde(default)]
    pub wayland_driver: Option<bool>,
    #[serde(default)]
    pub install_dxvk: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum PrefixUtility {
    Winecfg,
    Regedit,
    Taskmgr,
    CustomExe(String),
}

pub fn validate_prefix_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Prefix name cannot be empty".into());
    }
    if trimmed.len() > 64 {
        return Err("Prefix name must be 64 characters or fewer".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || trimmed.starts_with('.')
    {
        return Err(
            "Prefix name may only contain letters, numbers, '-', '_', and '.' (cannot start with '.')"
                .into(),
        );
    }
    Ok(trimmed.to_string())
}

pub fn prefixes_file_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("prefixes.json")
}

pub fn load_prefixes(app_data_dir: &Path) -> Vec<PrefixRecord> {
    let path = prefixes_file_path(app_data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<PrefixRecord>>(&raw).unwrap_or_default()
}

pub fn save_prefixes(app_data_dir: &Path, prefixes: &[PrefixRecord]) -> Result<(), DbError> {
    let path = prefixes_file_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(prefixes)
        .map_err(|e| DbError::Validation(format!("Serialize prefixes failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn infer_runner_kind_from_path(runner_path: &Path) -> Result<RunnerKind, String> {
    if runner_path.join("proton").is_file() {
        Ok(RunnerKind::Proton)
    } else if runner_path.join("bin").join("wine").is_file()
        || runner_path.join("bin").join("wine64").is_file()
    {
        Ok(RunnerKind::Wine)
    } else {
        Err(format!(
            "Runner directory '{}' does not contain 'proton' or 'bin/wine'",
            runner_path.display()
        ))
    }
}

pub type PrefixEnvBundle = (HashMap<String, String>, Vec<String>, PathBuf);

/// Resolves the base environment, runner command argv, and raw `wine` binary path
/// for executing programs inside a managed prefix.
pub fn build_prefix_env(prefix: &PrefixRecord) -> Result<PrefixEnvBundle, String> {
    let runner_dir = Path::new(&prefix.runner_path);
    let mut env = clean_env();
    env.insert("WINEPREFIX".into(), prefix.path.clone());
    env.insert("WINEARCH".into(), prefix.arch.as_winearch().into());

    match prefix.runner_type {
        RunnerKind::Proton => {
            if !runner_dir.join("proton").is_file() {
                return Err(format!(
                    "Proton runner not found at '{}'",
                    runner_dir.display()
                ));
            }
            env.insert("PROTONPATH".into(), prefix.runner_path.clone());
            env.insert("GAMEID".into(), "umu-default".into());
            env.insert("STORE".into(), "none".into());
            let wine64 = runner_dir.join("files").join("bin").join("wine64");
            let wine_bin = if wine64.is_file() {
                wine64
            } else {
                runner_dir.join("files").join("bin").join("wine")
            };
            Ok((env, vec!["umu-run".to_string()], wine_bin))
        }
        RunnerKind::Wine => {
            let wine_bin = if prefix.arch == PrefixArch::Win64
                && runner_dir.join("bin").join("wine64").is_file()
            {
                runner_dir.join("bin").join("wine64")
            } else if runner_dir.join("bin").join("wine").is_file() {
                runner_dir.join("bin").join("wine")
            } else {
                return Err(format!(
                    "Wine binary not found under '{}/bin'",
                    runner_dir.display()
                ));
            };
            let wine_str = wine_bin.to_string_lossy().into_owned();
            env.insert("WINE".into(), wine_str.clone());
            Ok((env, vec![wine_str], wine_bin))
        }
    }
}

pub fn build_prefix_views(
    prefixes: &[PrefixRecord],
    profiles: &BTreeMap<String, GameLaunchProfile>,
) -> Vec<PrefixView> {
    prefixes
        .iter()
        .map(|p| {
            let runner_dir = Path::new(&p.runner_path);
            let runner_name = runner_dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.runner_path.clone());
            let runner_valid = super::runners::is_valid_runner_dir(runner_dir, p.runner_type);
            let used_by_games: Vec<String> = profiles
                .values()
                .filter(|prof| prof.managed_prefix.as_deref() == Some(p.name.as_str()))
                .map(|prof| prof.work_uid.clone())
                .collect();
            PrefixView {
                name: p.name.clone(),
                path: p.path.clone(),
                runner_path: p.runner_path.clone(),
                runner_type: p.runner_type,
                arch: p.arch,
                codecs: p.codecs.clone(),
                winetricks: p.winetricks.clone(),
                fonts_linked: p.fonts_linked,
                dpi_scaled: p.dpi_scaled,
                wayland_driver: p.wayland_driver,
                dxvk_installed: p.dxvk_installed,
                updated_at: p.updated_at.clone(),
                exists_on_disk: Path::new(&p.path).is_dir(),
                runner_name,
                runner_valid,
                used_by_games,
            }
        })
        .collect()
}

fn link_fonts_into_prefix(prefix_path: &Path, font_folder: &str) -> Result<usize, String> {
    let trimmed = font_folder.trim();
    if trimmed.is_empty() {
        return Err("Font folder is not configured in Play Runtime settings".into());
    }
    let src_dir = Path::new(trimmed);
    if !src_dir.is_dir() {
        return Err(format!("Font folder '{}' does not exist", src_dir.display()));
    }
    let dest_dir = prefix_path.join("drive_c").join("windows").join("Fonts");
    fs::create_dir_all(&dest_dir).map_err(|e| format!("Create Fonts dir: {e}"))?;
    let mut linked = 0usize;
    for entry in walkdir::WalkDir::new(src_dir).max_depth(3).into_iter().flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !matches!(
            ext.to_ascii_lowercase().as_str(),
            "ttf" | "otf" | "ttc" | "fon"
        ) {
            continue;
        }
        let Some(file_name) = p.file_name() else {
            continue;
        };
        let target = dest_dir.join(file_name);
        if target.exists() || target.symlink_metadata().is_ok() {
            continue;
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(p, &target)
                .map_err(|e| format!("Symlink font '{}': {e}", target.display()))?;
        }
        #[cfg(not(unix))]
        {
            fs::copy(p, &target)
                .map_err(|e| format!("Copy font '{}': {e}", target.display()))?;
        }
        linked += 1;
    }
    Ok(linked)
}

async fn set_prefix_dpi(
    wine_bin: &Path,
    env: &HashMap<String, String>,
    scaled: bool,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<(), String> {
    let dpi_val = if scaled { "144" } else { "96" };
    run_cancellable_command(
        wine_bin,
        &[
            "reg",
            "add",
            r"HKCU\Control Panel\Desktop",
            "/v",
            "LogPixels",
            "/t",
            "REG_DWORD",
            "/d",
            dpi_val,
            "/f",
        ],
        env,
        cancel,
        emitter,
    )
    .await
}

async fn set_prefix_wayland_driver(
    wine_bin: &Path,
    env: &HashMap<String, String>,
    enabled: bool,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<(), String> {
    let args: Vec<&str> = if enabled {
        vec![
            "reg",
            "add",
            r"HKCU\Software\Wine\Drivers",
            "/v",
            "Graphics",
            "/t",
            "REG_SZ",
            "/d",
            "wayland,x11",
            "/f",
        ]
    } else {
        vec![
            "reg",
            "delete",
            r"HKCU\Software\Wine\Drivers",
            "/v",
            "Graphics",
            "/f",
        ]
    };
    let _ = run_cancellable_command(wine_bin, &args, env, cancel, emitter).await;
    Ok(())
}

pub async fn create_managed_prefix(
    app_data_dir: &Path,
    paths: &ResolvedRuntimePaths,
    req: CreatePrefixRequest,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<PrefixRecord, String> {
    let name = validate_prefix_name(&req.name)?;
    let mut existing = load_prefixes(app_data_dir);
    if existing.iter().any(|p| p.name.eq_ignore_ascii_case(&name)) {
        return Err(format!("A prefix named '{name}' already exists"));
    }

    let runner_dir = Path::new(&req.runner_path);
    let runner_type = infer_runner_kind_from_path(runner_dir)?;
    let prefix_dir = Path::new(&paths.prefixes_dir).join(&name);
    fs::create_dir_all(&prefix_dir).map_err(|e| format!("Create prefix directory: {e}"))?;

    let mut record = PrefixRecord {
        name: name.clone(),
        path: prefix_dir.to_string_lossy().into_owned(),
        runner_path: req.runner_path.clone(),
        runner_type,
        arch: req.arch,
        codecs: Vec::new(),
        winetricks: Vec::new(),
        fonts_linked: false,
        dpi_scaled: false,
        wayland_driver: false,
        dxvk_installed: false,
        updated_at: chrono::Utc::now().to_rfc3339(),
    };

    let (env, _runner_cmd, wine_bin) = build_prefix_env(&record)?;

    emitter.progress(0, "Initializing Wine prefix", 15, &name);
    run_cancellable_command(&wine_bin, &["wineboot", "-u"], &env, cancel, emitter).await?;

    if req.link_fonts {
        emitter.progress(1, "Linking CJK fonts", 35, &paths.font_folder);
        let count = link_fonts_into_prefix(&prefix_dir, &paths.font_folder)?;
        emitter.log("info", format!("Linked {count} font files into prefix."));
        record.fonts_linked = true;
    }

    if req.dpi_scaled {
        emitter.progress(2, "Configuring DPI scaling", 45, "144 DPI");
        set_prefix_dpi(&wine_bin, &env, true, cancel, emitter).await?;
        record.dpi_scaled = true;
    }

    if req.wayland_driver {
        emitter.progress(2, "Configuring Wayland driver", 55, "wayland,x11");
        set_prefix_wayland_driver(&wine_bin, &env, true, cancel, emitter).await?;
        record.wayland_driver = true;
    }

    if req.install_dxvk && runner_type == RunnerKind::Wine {
        emitter.progress(3, "Installing DXVK", 65, "winetricks dxvk");
        let _ = winetricks::install_winetricks(&env, &["dxvk".into()], cancel, emitter).await?;
        record.dxvk_installed = true;
    }

    if !req.codecs.is_empty() {
        emitter.progress(4, "Installing VN codecs", 75, req.codecs.join(", "));
        let installed = codecs::install_codecs(
            &prefix_dir,
            &wine_bin,
            &env,
            Path::new(&paths.codecs_cache_dir),
            &req.codecs,
            cancel,
            emitter,
        )
        .await?;
        record.codecs = installed;
    }

    if !req.winetricks.is_empty() {
        emitter.progress(5, "Running winetricks", 90, req.winetricks.join(", "));
        let installed = winetricks::install_winetricks(&env, &req.winetricks, cancel, emitter).await?;
        record.winetricks = installed;
    }

    record.updated_at = chrono::Utc::now().to_rfc3339();
    existing.push(record.clone());
    save_prefixes(app_data_dir, &existing).map_err(|e| e.to_string())?;
    emitter.progress(5, "Prefix ready", 100, &name);
    Ok(record)
}

pub async fn edit_managed_prefix(
    app_data_dir: &Path,
    paths: &ResolvedRuntimePaths,
    req: EditPrefixRequest,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<PrefixRecord, String> {
    let mut all = load_prefixes(app_data_dir);
    let idx = all
        .iter()
        .position(|p| p.name == req.name)
        .ok_or_else(|| format!("Prefix '{}' not found", req.name))?;

    let mut record = all[idx].clone();
    if let Some(new_runner) = req.runner_path {
        let trimmed = new_runner.trim();
        if !trimmed.is_empty() {
            let kind = infer_runner_kind_from_path(Path::new(trimmed))?;
            record.runner_path = trimmed.to_string();
            record.runner_type = kind;
        }
    }

    let (env, _runner_cmd, wine_bin) = build_prefix_env(&record)?;
    let prefix_dir = PathBuf::from(&record.path);

    if req.link_fonts == Some(true) {
        emitter.progress(0, "Linking CJK fonts", 25, &paths.font_folder);
        let count = link_fonts_into_prefix(&prefix_dir, &paths.font_folder)?;
        emitter.log("info", format!("Linked {count} font files."));
        record.fonts_linked = true;
    }
    if let Some(dpi) = req.dpi_scaled {
        emitter.progress(1, "Updating DPI scaling", 40, if dpi { "144" } else { "96" });
        set_prefix_dpi(&wine_bin, &env, dpi, cancel, emitter).await?;
        record.dpi_scaled = dpi;
    }
    if let Some(wl) = req.wayland_driver {
        emitter.progress(1, "Updating Wayland driver", 55, if wl { "enabled" } else { "disabled" });
        set_prefix_wayland_driver(&wine_bin, &env, wl, cancel, emitter).await?;
        record.wayland_driver = wl;
    }
    if req.install_dxvk == Some(true) && record.runner_type == RunnerKind::Wine {
        emitter.progress(2, "Installing DXVK", 65, "dxvk");
        let _ = winetricks::install_winetricks(&env, &["dxvk".into()], cancel, emitter).await?;
        record.dxvk_installed = true;
    }
    if !req.add_codecs.is_empty() {
        emitter.progress(2, "Installing codecs", 75, req.add_codecs.join(", "));
        let added = codecs::install_codecs(
            &prefix_dir,
            &wine_bin,
            &env,
            Path::new(&paths.codecs_cache_dir),
            &req.add_codecs,
            cancel,
            emitter,
        )
        .await?;
        for c in added {
            if !record.codecs.contains(&c) {
                record.codecs.push(c);
            }
        }
    }
    if !req.add_winetricks.is_empty() {
        emitter.progress(3, "Running winetricks", 90, req.add_winetricks.join(", "));
        let added =
            winetricks::install_winetricks(&env, &req.add_winetricks, cancel, emitter).await?;
        for v in added {
            if !record.winetricks.contains(&v) {
                record.winetricks.push(v);
            }
        }
    }

    record.updated_at = chrono::Utc::now().to_rfc3339();
    all[idx] = record.clone();
    save_prefixes(app_data_dir, &all).map_err(|e| e.to_string())?;
    emitter.progress(3, "Prefix updated", 100, &record.name);
    Ok(record)
}

pub fn rename_managed_prefix(
    app_data_dir: &Path,
    old_name: &str,
    new_name: &str,
) -> Result<PrefixRecord, String> {
    let clean_new = validate_prefix_name(new_name)?;
    let mut all = load_prefixes(app_data_dir);
    if all.iter().any(|p| p.name.eq_ignore_ascii_case(&clean_new)) {
        return Err(format!("Prefix '{clean_new}' already exists"));
    }
    let idx = all
        .iter()
        .position(|p| p.name == old_name)
        .ok_or_else(|| format!("Prefix '{old_name}' not found"))?;
    let old_path = PathBuf::from(&all[idx].path);
    let new_path = old_path
        .parent()
        .ok_or_else(|| "Invalid prefix parent directory".to_string())?
        .join(&clean_new);
    if old_path.exists() {
        fs::rename(&old_path, &new_path).map_err(|e| format!("Rename prefix folder: {e}"))?;
    }
    all[idx].name = clean_new;
    all[idx].path = new_path.to_string_lossy().into_owned();
    all[idx].updated_at = chrono::Utc::now().to_rfc3339();
    let updated = all[idx].clone();
    save_prefixes(app_data_dir, &all).map_err(|e| e.to_string())?;
    Ok(updated)
}

pub fn delete_managed_prefix(
    app_data_dir: &Path,
    name: &str,
    delete_files: bool,
) -> Result<(), String> {
    let mut all = load_prefixes(app_data_dir);
    let idx = all
        .iter()
        .position(|p| p.name == name)
        .ok_or_else(|| format!("Prefix '{name}' not found"))?;
    let removed = all.remove(idx);
    if delete_files {
        let p = Path::new(&removed.path);
        if p.is_dir() {
            fs::remove_dir_all(p).map_err(|e| format!("Delete prefix folder: {e}"))?;
        }
    }
    save_prefixes(app_data_dir, &all).map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn run_prefix_utility(
    app_data_dir: &Path,
    prefix_name: &str,
    utility: PrefixUtility,
) -> Result<(), String> {
    let all = load_prefixes(app_data_dir);
    let prefix = all
        .iter()
        .find(|p| p.name == prefix_name)
        .ok_or_else(|| format!("Prefix '{prefix_name}' not found"))?;
    let (env, _runner_cmd, wine_bin) = build_prefix_env(prefix)?;
    let arg = match utility {
        PrefixUtility::Winecfg => "winecfg".to_string(),
        PrefixUtility::Regedit => "regedit".to_string(),
        PrefixUtility::Taskmgr => "taskmgr".to_string(),
        PrefixUtility::CustomExe(exe) => {
            let trimmed = exe.trim().to_string();
            if trimmed.is_empty() {
                return Err("Custom executable path is required".into());
            }
            trimmed
        }
    };
    Command::new(&wine_bin)
        .arg(&arg)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed launching '{arg}': {e}"))?;
    Ok(())
}

pub async fn open_prefix_terminal(app_data_dir: &Path, prefix_name: &str) -> Result<(), String> {
    let all = load_prefixes(app_data_dir);
    let prefix = all
        .iter()
        .find(|p| p.name == prefix_name)
        .ok_or_else(|| format!("Prefix '{prefix_name}' not found"))?;
    let (env, _runner_cmd, _wine_bin) = build_prefix_env(prefix)?;

    let candidates: Vec<(&str, Vec<String>)> = vec![
        ("kitty", vec!["--directory".into(), prefix.path.clone()]),
        ("alacritty", vec!["--working-directory".into(), prefix.path.clone()]),
        ("foot", vec!["--working-directory".into(), prefix.path.clone()]),
        ("ghostty", vec![format!("--working-directory={}", prefix.path)]),
        ("konsole", vec!["--workdir".into(), prefix.path.clone()]),
        ("gnome-terminal", vec!["--working-directory".into(), prefix.path.clone()]),
        ("xterm", vec![]),
    ];

    for (term, args) in candidates {
        if command_available_on_path(term) {
            Command::new(term)
                .args(&args)
                .current_dir(&prefix.path)
                .env_clear()
                .envs(&env)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Failed launching terminal '{term}': {e}"))?;
            return Ok(());
        }
    }
    Err("No supported Linux terminal emulator found on PATH (kitty, alacritty, foot, konsole, gnome-terminal, xterm).".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_prefix_names_and_round_trips_store() {
        assert_eq!(validate_prefix_name("vn-jp_01").unwrap(), "vn-jp_01");
        assert!(validate_prefix_name("").is_err());
        assert!(validate_prefix_name("../escape").is_err());
        assert!(validate_prefix_name(".hidden").is_err());
        assert!(validate_prefix_name("bad name").is_err());

        let dir = tempfile::tempdir().expect("tempdir");
        let rec = PrefixRecord {
            name: "vn-main".into(),
            path: dir.path().join("vn-main").to_string_lossy().into_owned(),
            runner_path: "/opt/proton".into(),
            runner_type: RunnerKind::Proton,
            arch: PrefixArch::Win64,
            codecs: vec!["quartz2".into()],
            winetricks: vec!["cjkfonts".into()],
            fonts_linked: true,
            dpi_scaled: false,
            wayland_driver: true,
            dxvk_installed: false,
            updated_at: "2026-01-01T00:00:00Z".into(),
        };
        save_prefixes(dir.path(), std::slice::from_ref(&rec)).unwrap();
        let loaded = load_prefixes(dir.path());
        assert_eq!(loaded, vec![rec]);
    }
}
