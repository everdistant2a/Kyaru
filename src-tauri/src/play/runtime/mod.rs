//! Managed Linux Wine/Proton runtime, prefix provisioning, VN codecs,
//! winetricks presets, and cancellable runtime tasks (Phase B).

pub mod codecs;
pub mod prefixes;
pub mod runners;
pub mod tasks;
pub mod winetricks;

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuntimeSettings {
    pub wine_runners_dir: String,
    pub proton_runners_dir: String,
    pub prefixes_dir: String,
    pub font_folder: String,
    pub gamescope_default_params: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRuntimePaths {
    pub wine_runners_dir: String,
    pub proton_runners_dir: String,
    pub prefixes_dir: String,
    pub codecs_cache_dir: String,
    pub dxvk_cache_dir: String,
    pub font_folder: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyCheck {
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
    pub required_for: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDependencyStatus {
    pub dependencies: Vec<DependencyCheck>,
    pub is_linux: bool,
    pub is_hyprland: bool,
}

pub fn runtime_settings_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("runtime_settings.json")
}

pub fn load_runtime_settings(app_data_dir: &Path) -> RuntimeSettings {
    let path = runtime_settings_path(app_data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return RuntimeSettings::default();
    };
    serde_json::from_str::<RuntimeSettings>(&raw).unwrap_or_default()
}

pub fn save_runtime_settings(
    app_data_dir: &Path,
    settings: &RuntimeSettings,
) -> Result<(), DbError> {
    let path = runtime_settings_path(app_data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|e| DbError::Validation(format!("Serialize runtime settings failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn resolve_runtime_paths(
    app_data_dir: &Path,
    settings: &RuntimeSettings,
) -> ResolvedRuntimePaths {
    let base = app_data_dir.join("play").join("runtime");
    let resolve_or = |configured: &str, default_sub: &str| -> String {
        let trimmed = configured.trim();
        if trimmed.is_empty() {
            base.join(default_sub).to_string_lossy().into_owned()
        } else {
            expand_tilde(trimmed).to_string_lossy().into_owned()
        }
    };
    let font_folder = {
        let trimmed = settings.font_folder.trim();
        if trimmed.is_empty() {
            String::new()
        } else {
            expand_tilde(trimmed).to_string_lossy().into_owned()
        }
    };

    ResolvedRuntimePaths {
        wine_runners_dir: resolve_or(&settings.wine_runners_dir, "wine_runners"),
        proton_runners_dir: resolve_or(&settings.proton_runners_dir, "proton_runners"),
        prefixes_dir: resolve_or(&settings.prefixes_dir, "prefixes"),
        codecs_cache_dir: base.join("codecs_cache").to_string_lossy().into_owned(),
        dxvk_cache_dir: base.join("dxvk_cache").to_string_lossy().into_owned(),
        font_folder,
    }
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    } else if raw == "~" {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home);
        }
    }
    PathBuf::from(raw)
}

/// Returns a host environment sanitized against AppImage / LD_PRELOAD leakage
/// so spawned Wine, Proton, winetricks, and games do not inherit Tauri's runtime libs.
pub fn clean_env() -> HashMap<String, String> {
    const STRIP_KEYS: &[&str] = &[
        "APPDIR",
        "APPIMAGE",
        "ARGV0",
        "OWD",
        "LD_PRELOAD",
        "GTK_PATH",
        "GTK_EXE_PREFIX",
        "GTK_DATA_PREFIX",
        "GDK_PIXBUF_MODULE_FILE",
        "GSETTINGS_SCHEMA_DIR",
        "QT_PLUGIN_PATH",
    ];
    let mut env = HashMap::new();
    for (k, v) in std::env::vars() {
        if STRIP_KEYS.contains(&k.as_str()) {
            continue;
        }
        if k == "LD_LIBRARY_PATH" && v.contains("/tmp/.mount_") {
            continue;
        }
        env.insert(k, v);
    }
    env
}

pub fn find_command_on_path(cmd: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(cmd);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            let exe = dir.join(format!("{cmd}.exe"));
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

pub fn command_available_on_path(cmd: &str) -> bool {
    find_command_on_path(cmd).is_some()
}

pub fn check_system_dependencies() -> SystemDependencyStatus {
    let is_linux = cfg!(target_os = "linux");
    let is_hyprland = is_linux && std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();

    let specs: &[(&str, &str)] = if is_linux {
        &[
            ("umu-run", "Launching Proton runners outside Steam"),
            ("gamescope", "Upscaling and fullscreen compositor isolation"),
            ("firejail", "Per-game network isolation (--net=none)"),
            ("winetricks", "Installing CJK fonts, VC++ runtimes, and DirectShow verbs"),
            ("cabextract", "Extracting Windows cabinets for winetricks and codecs"),
            ("xz", "Decompressing .tar.xz Wine/Proton runner archives"),
            ("hyprctl", "Hyprland workspace and window integration"),
        ]
    } else {
        &[]
    };

    let dependencies = specs
        .iter()
        .map(|(name, required_for)| {
            let found = find_command_on_path(name);
            DependencyCheck {
                name: (*name).to_string(),
                available: found.is_some(),
                path: found.map(|p| p.to_string_lossy().into_owned()),
                required_for: (*required_for).to_string(),
            }
        })
        .collect();

    SystemDependencyStatus {
        dependencies,
        is_linux,
        is_hyprland,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_default_and_custom_runtime_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let defaults = resolve_runtime_paths(dir.path(), &RuntimeSettings::default());
        assert!(defaults.wine_runners_dir.ends_with("play/runtime/wine_runners")
            || defaults.wine_runners_dir.ends_with("play\\runtime\\wine_runners"));
        assert!(defaults.prefixes_dir.ends_with("play/runtime/prefixes")
            || defaults.prefixes_dir.ends_with("play\\runtime\\prefixes"));

        let custom = RuntimeSettings {
            wine_runners_dir: "/opt/wine".into(),
            proton_runners_dir: "/opt/proton".into(),
            prefixes_dir: "/mnt/prefixes".into(),
            font_folder: "/usr/share/fonts/jp".into(),
            gamescope_default_params: "-W 1920 -H 1080".into(),
        };
        save_runtime_settings(dir.path(), &custom).unwrap();
        let reloaded = load_runtime_settings(dir.path());
        assert_eq!(reloaded, custom);
    }
}
