//! Curated Japanese VN / Wine / Proton environment variable presets and
//! device-local custom preset persistence (`<app_data_dir>/play/env_presets.json`).

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvPresetScope {
    #[default]
    Both,
    Wine,
    Proton,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvPreset {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub scope: EnvPresetScope,
    #[serde(default)]
    pub builtin: bool,
}

pub fn builtin_env_presets() -> Vec<EnvPreset> {
    vec![
        EnvPreset {
            key: "LANG".into(),
            value: "ja_JP.UTF-8".into(),
            description: "Japanese UTF-8 locale (essential for Shift-JIS VNs)".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "TZ".into(),
            value: "Asia/Tokyo".into(),
            description: "Japan Standard Time (fixes DRM and date checks in JP VNs)".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "WINEDLLOVERRIDES".into(),
            value: "d3d11,d3d10,d3d9,dxgi=n,b".into(),
            description: "Prefer native DXVK DLLs for Direct3D 9-11".into(),
            scope: EnvPresetScope::Wine,
            builtin: true,
        },
        EnvPreset {
            key: "PROTON_USE_WINED3D".into(),
            value: "1".into(),
            description: "Fallback to OpenGL WineD3D instead of DXVK".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "PROTON_MEDIA_USE_GST".into(),
            value: "1".into(),
            description: "Use GStreamer for video playback (OP/ED movies)".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "WINEPULSE_FAST_POLLING".into(),
            value: "1".into(),
            description: "Lower audio latency and reduce voice crackling".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "PULSE_LATENCY_MSEC".into(),
            value: "120".into(),
            description: "Increase audio buffer to fix stuttering voices/BGM".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "UMU_RUNTIME_UPDATE".into(),
            value: "0".into(),
            description: "Skip umu-launcher runtime update checks for faster launches".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "PROTON_ENABLE_WAYLAND".into(),
            value: "1".into(),
            description: "Enable native Proton Wayland driver (Hyprland)".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "SDL_VIDEODRIVER".into(),
            value: "x11".into(),
            description: "Force XWayland/X11 SDL backend if Wayland shows a black screen".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "WINEDEBUG".into(),
            value: "-all,err+all,fixme+all".into(),
            description: "Log Wine errors and fixmes for troubleshooting".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "PROTON_LOG".into(),
            value: "1".into(),
            description: "Write Proton diagnostic log to home directory".into(),
            scope: EnvPresetScope::Proton,
            builtin: true,
        },
        EnvPreset {
            key: "MANGOHUD".into(),
            value: "1".into(),
            description: "Enable MangoHud FPS/frametime overlay".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
        EnvPreset {
            key: "DXVK_HUD".into(),
            value: "full".into(),
            description: "Show DXVK GPU/FPS HUD".into(),
            scope: EnvPresetScope::Both,
            builtin: true,
        },
    ]
}

pub fn validate_env_key(key: &str) -> Result<String, DbError> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(DbError::Validation(
            "Environment variable name cannot be empty".into(),
        ));
    }
    if trimmed.chars().any(char::is_whitespace) || trimmed.contains('=') || trimmed.contains('\0') {
        return Err(DbError::Validation(format!(
            "Environment variable name '{trimmed}' cannot contain whitespace or '='"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn env_presets_file_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("env_presets.json")
}

fn load_custom_map(app_data_dir: &Path) -> BTreeMap<String, EnvPreset> {
    let path = env_presets_file_path(app_data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str::<BTreeMap<String, EnvPreset>>(&raw).unwrap_or_default()
}

fn save_custom_map(
    app_data_dir: &Path,
    map: &BTreeMap<String, EnvPreset>,
) -> Result<(), DbError> {
    let path = env_presets_file_path(app_data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(map)
        .map_err(|e| DbError::Validation(format!("Serialize env presets failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn list_env_presets(app_data_dir: &Path) -> Vec<EnvPreset> {
    let custom_map = load_custom_map(app_data_dir);
    let builtins = builtin_env_presets();
    let builtin_keys: HashSet<String> = builtins.iter().map(|b| b.key.clone()).collect();

    let mut result: Vec<EnvPreset> = builtins
        .into_iter()
        .map(|mut preset| {
            if let Some(override_preset) = custom_map.get(&preset.key) {
                preset.value = override_preset.value.clone();
                if !override_preset.description.trim().is_empty() {
                    preset.description = override_preset.description.clone();
                }
                preset.scope = override_preset.scope;
            }
            preset
        })
        .collect();

    for (key, mut preset) in custom_map {
        if !builtin_keys.contains(&key) {
            preset.key = key;
            preset.builtin = false;
            result.push(preset);
        }
    }
    result
}

pub fn save_custom_env_preset(
    app_data_dir: &Path,
    key: &str,
    value: &str,
    description: &str,
    scope: EnvPresetScope,
) -> Result<Vec<EnvPreset>, DbError> {
    let clean_key = validate_env_key(key)?;
    let mut map = load_custom_map(app_data_dir);
    map.insert(
        clean_key.clone(),
        EnvPreset {
            key: clean_key,
            value: value.to_string(),
            description: description.trim().to_string(),
            scope,
            builtin: false,
        },
    );
    save_custom_map(app_data_dir, &map)?;
    Ok(list_env_presets(app_data_dir))
}

pub fn delete_custom_env_preset(
    app_data_dir: &Path,
    key: &str,
) -> Result<Vec<EnvPreset>, DbError> {
    let clean_key = validate_env_key(key)?;
    let mut map = load_custom_map(app_data_dir);
    map.remove(&clean_key);
    save_custom_map(app_data_dir, &map)?;
    Ok(list_env_presets(app_data_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_builtins_applies_custom_overrides_and_rejects_invalid_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let initial = list_env_presets(dir.path());
        assert!(initial.iter().any(|p| p.key == "LANG" && p.value == "ja_JP.UTF-8"));

        assert!(save_custom_env_preset(dir.path(), "BAD KEY", "1", "", EnvPresetScope::Both).is_err());
        assert!(save_custom_env_preset(dir.path(), "A=B", "1", "", EnvPresetScope::Both).is_err());

        let after_add = save_custom_env_preset(
            dir.path(),
            "MY_CUSTOM_FLAG",
            "on",
            "Custom test preset",
            EnvPresetScope::Wine,
        )
        .unwrap();
        let custom = after_add.iter().find(|p| p.key == "MY_CUSTOM_FLAG").unwrap();
        assert_eq!(custom.value, "on");
        assert!(!custom.builtin);

        let after_delete = delete_custom_env_preset(dir.path(), "MY_CUSTOM_FLAG").unwrap();
        assert!(!after_delete.iter().any(|p| p.key == "MY_CUSTOM_FLAG"));
    }
}
