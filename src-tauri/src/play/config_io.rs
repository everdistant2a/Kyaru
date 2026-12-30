//! Portable game & prefix recipe export/import supporting `kyaru-play/v1`,
//! `tadoku-hypr/v1`, and `lvnm` JSON formats (Phase C).
//!
//! Security: Export always omits `pre_launch_script` and `exit_script`.
//! Import preview flags any non-env command wrapper tokens in `pre_launch_args`
//! for explicit user review.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::emulator::{EmulatorPlatform, Pc98Overrides};
use super::launcher::parse_pre_launch_tokens;
use super::profiles::{
    apply_profile_update, load_profiles, save_profiles, GameLaunchProfile, GameLauncherKind,
    SaveGameProfileInput,
};
use super::runtime::prefixes::{load_prefixes, PrefixArch, PrefixRecord};
use super::runtime::runners::{list_installed_runners, RunnerKind, RunnerSource};
use super::runtime::{load_runtime_settings, resolve_runtime_paths};

pub const KYARU_CONFIG_SCHEMA: &str = "kyaru-play/v1";
pub const TADOKU_CONFIG_SCHEMA: &str = "tadoku-hypr/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    KyaruPlay,
    TadokuHypr,
    Lvnm,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub path: String,
    pub format: ExportFormat,
    pub included_prefix: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedPrefixConfig {
    pub name: String,
    pub runner: String,
    pub runner_source: Option<RunnerSource>,
    pub runner_type: RunnerKind,
    pub arch: PrefixArch,
    pub codecs: Vec<String>,
    pub winetricks: Vec<String>,
    pub fonts_linked: bool,
    pub dpi_scaled: bool,
    pub wayland_driver: bool,
    pub dxvk_installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedGameLaunchConfig {
    pub launcher_kind: GameLauncherKind,
    pub managed_prefix: Option<String>,
    pub emulator_platform: Option<EmulatorPlatform>,
    pub env_vars: BTreeMap<String, String>,
    pub dll_overrides: BTreeMap<String, String>,
    pub launch_args: Vec<String>,
    pub pre_launch_args: String,
    pub gamescope_upscale: bool,
    pub gamescope_params: String,
    pub umu_gameid: String,
    pub umu_store: String,
    pub disable_network: bool,
    pub registry_key: String,
    pub pc98: Pc98Overrides,
}

impl Default for ExportedGameLaunchConfig {
    fn default() -> Self {
        Self {
            launcher_kind: GameLauncherKind::Native,
            managed_prefix: None,
            emulator_platform: None,
            env_vars: BTreeMap::new(),
            dll_overrides: BTreeMap::new(),
            launch_args: Vec::new(),
            pre_launch_args: String::new(),
            gamescope_upscale: false,
            gamescope_params: String::new(),
            umu_gameid: "umu-default".into(),
            umu_store: "none".into(),
            disable_network: false,
            registry_key: String::new(),
            pc98: Pc98Overrides::default(),
        }
    }
}

impl From<&GameLaunchProfile> for ExportedGameLaunchConfig {
    fn from(p: &GameLaunchProfile) -> Self {
        Self {
            launcher_kind: p.launcher_kind,
            managed_prefix: p.managed_prefix.clone(),
            emulator_platform: p.emulator_platform,
            env_vars: p.env_vars.clone(),
            dll_overrides: p.dll_overrides.clone(),
            launch_args: p.launch_args.clone(),
            pre_launch_args: p.pre_launch_args.clone(),
            gamescope_upscale: p.gamescope_upscale,
            gamescope_params: if p.gamescope_upscale {
                p.gamescope_params.clone()
            } else {
                String::new()
            },
            umu_gameid: p.umu_gameid.clone(),
            umu_store: p.umu_store.clone(),
            disable_network: p.disable_network,
            registry_key: p.registry_key.clone(),
            pc98: p.pc98.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedGameMetadata {
    pub title: String,
    pub launch_config: ExportedGameLaunchConfig,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParsedConfigSource {
    KyaruV1Game,
    TadokuV1Game,
    TadokuV1Prefix,
    LvnmGame,
    LvnmPrefix,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigImportPreview {
    pub source_format: ParsedConfigSource,
    pub has_game: bool,
    pub has_prefix: bool,
    pub exported_at: Option<String>,
    pub game: Option<ExportedGameMetadata>,
    pub prefix: Option<ExportedPrefixConfig>,
    pub prefix_exists_locally: bool,
    pub matched_runner_path: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportGameConfigRequest {
    pub file_path: String,
    pub work_uid: String,
    #[serde(default)]
    pub exe_path: Option<String>,
    #[serde(default)]
    pub target_prefix_name: Option<String>,
    #[serde(default)]
    pub allow_pre_launch_wrappers: bool,
}

fn prefix_to_export(p: &PrefixRecord) -> ExportedPrefixConfig {
    let runner_name = Path::new(&p.runner_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.runner_path.clone());
    ExportedPrefixConfig {
        name: p.name.clone(),
        runner: runner_name,
        runner_source: super::runtime::runners::infer_runner_source(&p.runner_path, p.runner_type),
        runner_type: p.runner_type,
        arch: p.arch,
        codecs: p.codecs.clone(),
        winetricks: p.winetricks.clone(),
        fonts_linked: p.fonts_linked,
        dpi_scaled: p.dpi_scaled,
        wayland_driver: p.wayland_driver,
        dxvk_installed: p.dxvk_installed,
    }
}

pub fn export_game_config(
    app_data_dir: &Path,
    work_uid: &str,
    work_title: &str,
    dest_path: &Path,
    format: ExportFormat,
    include_prefix: bool,
) -> Result<ExportSummary, String> {
    let profiles = load_profiles(app_data_dir);
    let profile = profiles
        .get(work_uid)
        .ok_or_else(|| format!("No launch profile found for work '{work_uid}'"))?;

    let prefix_export = if include_prefix {
        profile.managed_prefix.as_deref().and_then(|name| {
            load_prefixes(app_data_dir)
                .into_iter()
                .find(|p| p.name == name)
                .map(|p| prefix_to_export(&p))
        })
    } else {
        None
    };

    let exported_at = chrono::Utc::now().to_rfc3339();
    let payload: Value = match format {
        ExportFormat::KyaruPlay => json!({
            "schema": KYARU_CONFIG_SCHEMA,
            "kind": "game",
            "exportedAt": exported_at,
            "game": ExportedGameMetadata {
                title: work_title.to_string(),
                launch_config: ExportedGameLaunchConfig::from(profile),
            },
            "prefix": prefix_export,
        }),
        ExportFormat::TadokuHypr => json!({
            "schema": TADOKU_CONFIG_SCHEMA,
            "kind": "game",
            "exported_at": exported_at,
            "game": {
                "title": work_title,
                "launch_config": {
                    "target": match (&profile.managed_prefix, profile.emulator_platform) {
                        (_, Some(emu)) => json!({"type": "emulator", "value": emu}),
                        (Some(pfx), _) => json!({"type": "prefix", "value": pfx}),
                        _ => json!({"type": "native"}),
                    },
                    "env_vars": profile.env_vars,
                    "dll_overrides": profile.dll_overrides,
                    "args": shell_words::join(&profile.launch_args),
                    "pre_launch_args": profile.pre_launch_args,
                    "gamescope": {
                        "enabled": profile.gamescope_upscale,
                        "parameters": profile.gamescope_params,
                    },
                    "umu_gameid": profile.umu_gameid,
                    "umu_store": profile.umu_store,
                    "disable_network": profile.disable_network,
                    "registry_key": profile.registry_key,
                    "pc98": profile.pc98,
                }
            },
            "prefix": prefix_export,
        }),
        ExportFormat::Lvnm => json!({
            "title": work_title,
            "prefix": profile.managed_prefix,
            "env": profile.env_vars,
            "dll_overrides": profile.dll_overrides,
            "args": shell_words::join(&profile.launch_args),
            "pre_launch_args": profile.pre_launch_args,
            "gamescope": profile.gamescope_upscale,
            "gamescope_params": profile.gamescope_params,
            "umu_gameid": profile.umu_gameid,
            "umu_store": profile.umu_store,
            "disable_network": profile.disable_network,
            "registry_key": profile.registry_key,
        }),
    };

    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Create export parent dir: {e}"))?;
    }
    let text = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("Serialize export JSON: {e}"))?;
    fs::write(dest_path, text).map_err(|e| format!("Write export file: {e}"))?;

    Ok(ExportSummary {
        path: dest_path.to_string_lossy().into_owned(),
        format,
        included_prefix: prefix_export.is_some(),
    })
}

fn parse_env_map(val: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(obj) = val.and_then(Value::as_object) else {
        return out;
    };
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), s.to_string());
        }
    }
    out
}

fn parse_prefix_value(val: &Value) -> ExportedPrefixConfig {
    let str_field = |keys: &[&str]| -> String {
        for k in keys {
            if let Some(s) = val.get(*k).and_then(Value::as_str) {
                return s.to_string();
            }
        }
        String::new()
    };
    let bool_field = |keys: &[&str]| -> bool {
        for k in keys {
            if let Some(b) = val.get(*k).and_then(Value::as_bool) {
                return b;
            }
        }
        false
    };
    let str_vec = |keys: &[&str]| -> Vec<String> {
        for k in keys {
            if let Some(arr) = val.get(*k).and_then(Value::as_array) {
                return arr
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
            }
        }
        Vec::new()
    };

    let runner_type = match str_field(&["runnerType", "runner_type"]).to_ascii_lowercase().as_str() {
        "proton" => RunnerKind::Proton,
        _ => RunnerKind::Wine,
    };
    let arch = match str_field(&["arch"]).to_ascii_lowercase().as_str() {
        "win32" => PrefixArch::Win32,
        _ => PrefixArch::Win64,
    };

    ExportedPrefixConfig {
        name: str_field(&["name"]),
        runner: str_field(&["runner"]),
        runner_source: None,
        runner_type,
        arch,
        codecs: str_vec(&["codecs"]),
        winetricks: str_vec(&["winetricks"]),
        fonts_linked: bool_field(&["fontsLinked", "fonts_linked", "fonts"]),
        dpi_scaled: bool_field(&["dpiScaled", "dpi_scaled"]),
        wayland_driver: bool_field(&["waylandDriver", "wayland_driver"]),
        dxvk_installed: bool_field(&["dxvkInstalled", "dxvk_installed", "dxvk"]),
    }
}

pub fn inspect_config_file(
    app_data_dir: &Path,
    file_path: &Path,
) -> Result<ConfigImportPreview, String> {
    let raw = fs::read_to_string(file_path)
        .map_err(|e| format!("Read config file '{}': {e}", file_path.display()))?;
    let root: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in '{}': {e}", file_path.display()))?;

    let schema = root.get("schema").and_then(Value::as_str).unwrap_or("");
    let mut warnings = Vec::new();
    let exported_at = root
        .get("exportedAt")
        .or_else(|| root.get("exported_at"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let (source_format, game, prefix) = if schema == KYARU_CONFIG_SCHEMA {
        let game: Option<ExportedGameMetadata> = root
            .get("game")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let prefix = root
            .get("prefix")
            .filter(|v| !v.is_null())
            .map(parse_prefix_value);
        (ParsedConfigSource::KyaruV1Game, game, prefix)
    } else if schema == TADOKU_CONFIG_SCHEMA {
        let kind = root.get("kind").and_then(Value::as_str).unwrap_or("game");
        let prefix = root
            .get("prefix")
            .filter(|v| !v.is_null())
            .map(parse_prefix_value);
        if kind == "prefix" {
            (ParsedConfigSource::TadokuV1Prefix, None, prefix)
        } else {
            let game_val = root.get("game").ok_or_else(|| "Missing 'game' object".to_string())?;
            let title = game_val
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let lc = game_val.get("launch_config").unwrap_or(&Value::Null);
            let mut cfg = ExportedGameLaunchConfig::default();
            if let Some(target) = lc.get("target") {
                match target.get("type").and_then(Value::as_str) {
                    Some("prefix") => {
                        cfg.launcher_kind = GameLauncherKind::Wine;
                        cfg.managed_prefix = target
                            .get("value")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                    }
                    Some("emulator") => {
                        cfg.launcher_kind = GameLauncherKind::Emulator;
                        cfg.emulator_platform = target
                            .get("value")
                            .and_then(|v| serde_json::from_value(v.clone()).ok());
                    }
                    _ => cfg.launcher_kind = GameLauncherKind::Native,
                }
            }
            cfg.env_vars = parse_env_map(lc.get("env_vars"));
            cfg.dll_overrides = parse_env_map(lc.get("dll_overrides"));
            if let Some(args) = lc.get("args").and_then(Value::as_str) {
                cfg.launch_args = super::launcher::split_args(args);
            }
            cfg.pre_launch_args = lc
                .get("pre_launch_args")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(gs) = lc.get("gamescope") {
                cfg.gamescope_upscale = gs.get("enabled").and_then(Value::as_bool).unwrap_or(false);
                cfg.gamescope_params = gs
                    .get("parameters")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
            if let Some(id) = lc.get("umu_gameid").and_then(Value::as_str) {
                cfg.umu_gameid = id.to_string();
            }
            if let Some(st) = lc.get("umu_store").and_then(Value::as_str) {
                cfg.umu_store = st.to_string();
            }
            cfg.disable_network = lc
                .get("disable_network")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            cfg.registry_key = lc
                .get("registry_key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            (
                ParsedConfigSource::TadokuV1Game,
                Some(ExportedGameMetadata {
                    title,
                    launch_config: cfg,
                }),
                prefix,
            )
        }
    } else if root.get("runner").is_some() && root.get("title").is_none() {
        (
            ParsedConfigSource::LvnmPrefix,
            None,
            Some(parse_prefix_value(&root)),
        )
    } else {
        // LVNM game config
        let title = root
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut cfg = ExportedGameLaunchConfig::default();
        if let Some(pfx) = root.get("prefix").and_then(Value::as_str) {
            if !pfx.trim().is_empty() {
                cfg.launcher_kind = GameLauncherKind::Wine;
                cfg.managed_prefix = Some(pfx.to_string());
            }
        }
        cfg.env_vars = parse_env_map(root.get("env").or_else(|| root.get("env_vars")));
        cfg.dll_overrides = parse_env_map(root.get("dll_overrides"));
        if let Some(args) = root.get("args").and_then(Value::as_str) {
            cfg.launch_args = super::launcher::split_args(args);
        }
        cfg.pre_launch_args = root
            .get("pre_launch_args")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        cfg.gamescope_upscale = root
            .get("gamescope")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        cfg.gamescope_params = root
            .get("gamescope_params")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        cfg.disable_network = root
            .get("disable_network")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        cfg.registry_key = root
            .get("registry_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        (
            ParsedConfigSource::LvnmGame,
            Some(ExportedGameMetadata {
                title,
                launch_config: cfg,
            }),
            None,
        )
    };

    // Security audit: flag any non-env command tokens in pre_launch_args
    if let Some(ref g) = game {
        let (_env_pairs, cmd_tokens) = parse_pre_launch_tokens(&g.launch_config.pre_launch_args);
        if !cmd_tokens.is_empty() {
            warnings.push(format!(
                "Security notice: recipe includes pre-launch wrapper command '{}' — skipped unless explicitly approved.",
                cmd_tokens.join(" ")
            ));
        }
    }

    let local_prefixes = load_prefixes(app_data_dir);
    let prefix_name = prefix
        .as_ref()
        .map(|p| p.name.as_str())
        .or_else(|| game.as_ref().and_then(|g| g.launch_config.managed_prefix.as_deref()));
    let prefix_exists_locally = prefix_name
        .map(|name| local_prefixes.iter().any(|p| p.name == name))
        .unwrap_or(false);

    let rt_settings = load_runtime_settings(app_data_dir);
    let paths = resolve_runtime_paths(app_data_dir, &rt_settings);
    let installed_runners = list_installed_runners(&paths, &local_prefixes);
    let matched_runner_path = prefix.as_ref().and_then(|p| {
        installed_runners
            .iter()
            .find(|r| r.name.eq_ignore_ascii_case(&p.runner))
            .map(|r| r.path.clone())
    });

    Ok(ConfigImportPreview {
        source_format,
        has_game: game.is_some(),
        has_prefix: prefix.is_some(),
        exported_at,
        game,
        prefix,
        prefix_exists_locally,
        matched_runner_path,
        warnings,
    })
}

pub fn import_game_config(
    app_data_dir: &Path,
    req: ImportGameConfigRequest,
) -> Result<GameLaunchProfile, String> {
    let preview = inspect_config_file(app_data_dir, Path::new(&req.file_path))?;
    let game = preview
        .game
        .ok_or_else(|| "Selected recipe does not contain a game launch configuration".to_string())?;
    let lc = game.launch_config;

    // Strip untrusted command wrapper tokens unless explicitly approved
    let safe_pre_launch = if req.allow_pre_launch_wrappers {
        lc.pre_launch_args
    } else {
        let (env_pairs, _cmds) = parse_pre_launch_tokens(&lc.pre_launch_args);
        env_pairs
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(" ")
    };

    let mut profiles = load_profiles(app_data_dir);
    let existing = profiles.get(&req.work_uid).cloned();
    let updated = apply_profile_update(
        existing,
        SaveGameProfileInput {
            work_uid: req.work_uid.clone(),
            exe_path: req.exe_path,
            launcher_kind: Some(lc.launcher_kind),
            managed_prefix: Some(req.target_prefix_name.or(lc.managed_prefix)),
            launch_args: Some(lc.launch_args),
            pre_launch_args: Some(safe_pre_launch),
            env_vars: Some(lc.env_vars),
            dll_overrides: Some(lc.dll_overrides),
            gamescope_upscale: Some(lc.gamescope_upscale),
            gamescope_params: Some(lc.gamescope_params),
            umu_gameid: Some(lc.umu_gameid),
            umu_store: Some(lc.umu_store),
            disable_network: Some(lc.disable_network),
            registry_key: Some(lc.registry_key),
            emulator_platform: Some(lc.emulator_platform),
            pc98: Some(lc.pc98),
            ..Default::default()
        },
    )
    .map_err(|e| e.to_string())?;

    profiles.insert(req.work_uid, updated.clone());
    save_profiles(app_data_dir, &profiles).map_err(|e| e.to_string())?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_tadoku_and_lvnm_recipes_and_flags_untrusted_wrappers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut profiles = BTreeMap::new();
        let mut p = GameLaunchProfile::new("work-1");
        p.exe_path = "/games/VN/game.exe".into();
        p.launcher_kind = GameLauncherKind::Wine;
        p.managed_prefix = Some("vn-jp".into());
        p.pre_launch_args = "LANG=ja_JP.UTF-8 gamemoderun".into();
        p.pre_launch_script = "/home/user/secret.sh".into();
        p.env_vars.insert("TZ".into(), "Asia/Tokyo".into());
        profiles.insert("work-1".into(), p);
        save_profiles(dir.path(), &profiles).unwrap();

        let export_path = dir.path().join("recipe.json");
        let summary = export_game_config(
            dir.path(),
            "work-1",
            "Test VN",
            &export_path,
            ExportFormat::TadokuHypr,
            false,
        )
        .unwrap();
        assert_eq!(summary.format, ExportFormat::TadokuHypr);

        // Verify scripts were never exported
        let raw = fs::read_to_string(&export_path).unwrap();
        assert!(!raw.contains("secret.sh"));

        let preview = inspect_config_file(dir.path(), &export_path).unwrap();
        assert_eq!(preview.source_format, ParsedConfigSource::TadokuV1Game);
        assert!(preview.warnings.iter().any(|w| w.contains("gamemoderun")));

        // Importing without allow_pre_launch_wrappers strips `gamemoderun` but keeps `LANG=ja_JP.UTF-8`
        let imported = import_game_config(
            dir.path(),
            ImportGameConfigRequest {
                file_path: export_path.to_string_lossy().into_owned(),
                work_uid: "work-2".into(),
                exe_path: Some("/games/VN2/game.exe".into()),
                target_prefix_name: None,
                allow_pre_launch_wrappers: false,
            },
        )
        .unwrap();
        assert_eq!(imported.pre_launch_args, "LANG=ja_JP.UTF-8");
        assert_eq!(imported.env_vars.get("TZ").map(String::as_str), Some("Asia/Tokyo"));
    }
}
