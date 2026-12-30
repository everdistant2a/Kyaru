//! Console & PC-98 emulator settings, BIOS inspection, and launch command builder (Phase C).
//!
//! Supports PSX, PS2, PS3 (including 9-char RPCS3 title IDs), PSP, Switch, 3DS,
//! NDS, PS Vita, and PC-98 (`RetroArch` + `np2kai` core with BIOS check and
//! per-game hardware overrides).

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;

use super::launcher::{parse_pre_launch_tokens, split_args, AvailableLaunchTools, LaunchPlan};
use super::profiles::GameLaunchProfile;
use super::runtime::{clean_env, RuntimeSettings};

const PC98_BIOS_FILES: &[&str] = &["font.bmp", "bios.rom", "itf.rom", "sound.rom"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmulatorPlatform {
    Psx,
    Ps2,
    Ps3,
    Psp,
    Switch,
    ThreeDs,
    Nds,
    PsVita,
    Pc98,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pc98Overrides {
    pub model: String,
    pub base_clock: String,
    pub cpu_multiplier: String,
    pub ram_size: String,
    pub sound_board: String,
    pub gdc: String,
}

impl Pc98Overrides {
    pub fn has_any(&self) -> bool {
        !self.model.trim().is_empty()
            || !self.base_clock.trim().is_empty()
            || !self.cpu_multiplier.trim().is_empty()
            || !self.ram_size.trim().is_empty()
            || !self.sound_board.trim().is_empty()
            || !self.gdc.trim().is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmulatorConfigEntry {
    pub path: String,
    pub args: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pc98EmulatorConfig {
    pub retroarch_path: String,
    pub core_path: String,
    pub system_path: String,
    pub args: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmulatorsSettings {
    pub psx: EmulatorConfigEntry,
    pub ps2: EmulatorConfigEntry,
    pub ps3: EmulatorConfigEntry,
    pub psp: EmulatorConfigEntry,
    pub switch: EmulatorConfigEntry,
    pub three_ds: EmulatorConfigEntry,
    pub nds: EmulatorConfigEntry,
    pub ps_vita: EmulatorConfigEntry,
    pub pc98: Pc98EmulatorConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pc98BiosStatus {
    pub resolved_system_dir: String,
    pub np2kai_dir: String,
    pub found_files: Vec<String>,
    pub missing_files: Vec<String>,
}

pub fn emulators_settings_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("emulators.json")
}

pub fn load_emulators_settings(app_data_dir: &Path) -> EmulatorsSettings {
    let path = emulators_settings_path(app_data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return EmulatorsSettings::default();
    };
    serde_json::from_str::<EmulatorsSettings>(&raw).unwrap_or_default()
}

pub fn save_emulators_settings(
    app_data_dir: &Path,
    settings: &EmulatorsSettings,
) -> Result<(), DbError> {
    let path = emulators_settings_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|e| DbError::Validation(format!("Serialize emulators settings failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn resolve_pc98_system_dir(app_data_dir: &Path, configured_system_path: &str) -> PathBuf {
    let trimmed = configured_system_path.trim();
    if !trimmed.is_empty() {
        PathBuf::from(trimmed)
    } else {
        app_data_dir.join("play").join("emulators").join("pc98").join("system")
    }
}

fn dir_contains_case_insensitive(dir: &Path, target_name: &str) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case(target_name)
        {
            return true;
        }
    }
    false
}

pub fn inspect_pc98_bios(app_data_dir: &Path, configured_system_path: &str) -> Pc98BiosStatus {
    let system_dir = resolve_pc98_system_dir(app_data_dir, configured_system_path);
    let np2kai_dir = system_dir.join("np2kai");
    let mut found_files = Vec::new();
    let mut missing_files = Vec::new();

    for name in PC98_BIOS_FILES {
        if dir_contains_case_insensitive(&np2kai_dir, name)
            || dir_contains_case_insensitive(&system_dir, name)
        {
            found_files.push((*name).to_string());
        } else {
            missing_files.push((*name).to_string());
        }
    }

    Pc98BiosStatus {
        resolved_system_dir: system_dir.to_string_lossy().into_owned(),
        np2kai_dir: np2kai_dir.to_string_lossy().into_owned(),
        found_files,
        missing_files,
    }
}

/// Returns true for 9-character PS3 Title IDs (e.g. `BLJM60123`, `NPJB00123`).
pub fn is_ps3_game_id(input: &str) -> bool {
    let bytes = input.trim().as_bytes();
    bytes.len() == 9
        && bytes[..4].iter().all(|b| b.is_ascii_uppercase())
        && bytes[4..].iter().all(|b| b.is_ascii_digit())
}

pub fn is_appimage_file(path: &Path) -> bool {
    if let Ok(mut file) = File::open(path) {
        let mut buf = [0u8; 16];
        if let Ok(n) = file.read(&mut buf) {
            if n >= 11 && &buf[0..4] == b"\x7fELF" {
                return &buf[8..11] == b"AI\x01" || &buf[8..11] == b"AI\x02";
            }
            return false;
        }
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("appimage"))
}

fn sanitize_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "game".into()
    } else {
        cleaned
    }
}

fn write_pc98_override_config(
    app_data_dir: &Path,
    work_uid: &str,
    system_dir: &Path,
    overrides: &Pc98Overrides,
) -> Result<PathBuf, String> {
    let cfg_dir = app_data_dir
        .join("play")
        .join("emulators")
        .join("pc98")
        .join("configs");
    fs::create_dir_all(&cfg_dir).map_err(|e| format!("Create PC-98 config dir: {e}"))?;

    let mut lines = vec![format!(
        "system_directory = \"{}\"",
        system_dir.to_string_lossy()
    )];
    if overrides.has_any() {
        let opt_path = cfg_dir.join(format!("{}_np2kai.opt", sanitize_id(work_uid)));
        let mut opt_lines = Vec::new();
        if !overrides.model.trim().is_empty() {
            opt_lines.push(format!("np2kai_model = \"{}\"", overrides.model.trim()));
        }
        if !overrides.base_clock.trim().is_empty() {
            opt_lines.push(format!(
                "np2kai_clk_base = \"{}\"",
                overrides.base_clock.trim()
            ));
        }
        if !overrides.cpu_multiplier.trim().is_empty() {
            opt_lines.push(format!(
                "np2kai_clk_mult = \"{}\"",
                overrides.cpu_multiplier.trim()
            ));
        }
        if !overrides.ram_size.trim().is_empty() {
            opt_lines.push(format!("np2kai_ExMemory = \"{}\"", overrides.ram_size.trim()));
        }
        if !overrides.sound_board.trim().is_empty() {
            opt_lines.push(format!(
                "np2kai_SNDboard = \"{}\"",
                overrides.sound_board.trim()
            ));
        }
        if !overrides.gdc.trim().is_empty() {
            opt_lines.push(format!("np2kai_gdc = \"{}\"", overrides.gdc.trim()));
        }
        fs::write(&opt_path, opt_lines.join("\n"))
            .map_err(|e| format!("Write PC-98 core options: {e}"))?;
        lines.push(format!(
            "core_options_path = \"{}\"",
            opt_path.to_string_lossy()
        ));
    }

    let cfg_path = cfg_dir.join(format!("{}_retroarch.cfg", sanitize_id(work_uid)));
    fs::write(&cfg_path, lines.join("\n"))
        .map_err(|e| format!("Write RetroArch appendconfig: {e}"))?;
    Ok(cfg_path)
}

pub fn build_emulator_launch_plan(
    app_data_dir: &Path,
    profile: &GameLaunchProfile,
    platform: EmulatorPlatform,
    emulators: &EmulatorsSettings,
    runtime_settings: &RuntimeSettings,
    tools: AvailableLaunchTools,
) -> Result<LaunchPlan, String> {
    let rom_or_id = profile.exe_path.trim();
    if rom_or_id.is_empty() {
        return Err("ROM / ISO / Title ID path is not configured for this emulator game".into());
    }

    let mut env: HashMap<String, String> = clean_env();
    let mut warnings = Vec::new();
    let mut display_keys: HashSet<String> = HashSet::new();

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

    let mut argv = Vec::new();
    argv.extend(pre_cmd);

    if profile.disable_network {
        if !tools.firejail {
            warnings.push("'firejail' was not found on PATH.".into());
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

    let working_dir = if !profile.working_dir.trim().is_empty() {
        PathBuf::from(profile.working_dir.trim())
    } else if Path::new(rom_or_id).exists() {
        Path::new(rom_or_id)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    } else {
        PathBuf::from(".")
    };

    match platform {
        EmulatorPlatform::Pc98 => {
            let retroarch = emulators.pc98.retroarch_path.trim();
            let core = emulators.pc98.core_path.trim();
            if retroarch.is_empty() {
                return Err(
                    "RetroArch path is not configured in Play Runtime → Emulators".into(),
                );
            }
            if core.is_empty() {
                return Err(
                    "PC-98 np2kai core path is not configured in Play Runtime → Emulators".into(),
                );
            }
            let bios = inspect_pc98_bios(app_data_dir, &emulators.pc98.system_path);
            if !bios.missing_files.is_empty() {
                warnings.push(format!(
                    "Missing PC-98 BIOS files in {}: {}",
                    bios.np2kai_dir,
                    bios.missing_files.join(", ")
                ));
            }
            let append_cfg = write_pc98_override_config(
                app_data_dir,
                &profile.work_uid,
                Path::new(&bios.resolved_system_dir),
                &profile.pc98,
            )?;
            argv.push(retroarch.to_string());
            argv.push("-L".into());
            argv.push(core.to_string());
            argv.push("--appendconfig".into());
            argv.push(append_cfg.to_string_lossy().into_owned());
            argv.extend(split_args(&emulators.pc98.args));
            argv.extend(profile.launch_args.iter().cloned());
            argv.push(rom_or_id.to_string());
        }
        other => {
            let entry = match other {
                EmulatorPlatform::Psx => &emulators.psx,
                EmulatorPlatform::Ps2 => &emulators.ps2,
                EmulatorPlatform::Ps3 => &emulators.ps3,
                EmulatorPlatform::Psp => &emulators.psp,
                EmulatorPlatform::Switch => &emulators.switch,
                EmulatorPlatform::ThreeDs => &emulators.three_ds,
                EmulatorPlatform::Nds => &emulators.nds,
                EmulatorPlatform::PsVita => &emulators.ps_vita,
                EmulatorPlatform::Pc98 => unreachable!(),
            };
            let emu_exe = entry.path.trim();
            if emu_exe.is_empty() {
                return Err(format!(
                    "Emulator executable for '{other:?}' is not configured in Play Runtime → Emulators"
                ));
            }
            if is_appimage_file(Path::new(emu_exe)) {
                env.insert("APPIMAGE_EXTRACT_AND_RUN".into(), "1".into());
                display_keys.insert("APPIMAGE_EXTRACT_AND_RUN".into());
            }
            argv.push(emu_exe.to_string());
            argv.extend(split_args(&entry.args));
            if other == EmulatorPlatform::Ps3 && is_ps3_game_id(rom_or_id) {
                argv.push("--no-gui".into());
                argv.push(format!("--rpcs3-game-id={rom_or_id}"));
            } else {
                argv.push(rom_or_id.to_string());
            }
            argv.extend(profile.launch_args.iter().cloned());
        }
    }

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
        prefix_path: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_ps3_ids_inspects_pc98_bios_and_builds_pc98_launch_plan() {
        assert!(is_ps3_game_id("BLJM60123"));
        assert!(!is_ps3_game_id("/games/ps3/EBOOT.BIN"));

        let dir = tempfile::tempdir().expect("tempdir");
        let np2kai_dir = dir
            .path()
            .join("play")
            .join("emulators")
            .join("pc98")
            .join("system")
            .join("np2kai");
        fs::create_dir_all(&np2kai_dir).unwrap();
        fs::write(np2kai_dir.join("FONT.BMP"), b"font").unwrap();
        fs::write(np2kai_dir.join("bios.rom"), b"bios").unwrap();

        let bios = inspect_pc98_bios(dir.path(), "");
        assert_eq!(bios.found_files, vec!["font.bmp", "bios.rom"]);
        assert_eq!(bios.missing_files, vec!["itf.rom", "sound.rom"]);

        let mut profile = GameLaunchProfile::new("work-pc98");
        profile.exe_path = "/roms/pc98/yu-no.hdi".into();
        profile.pc98.model = "PC-9801VX".into();
        profile.pc98.sound_board = "PC9801-86".into();

        let mut emus = EmulatorsSettings::default();
        emus.pc98.retroarch_path = "/usr/bin/retroarch".into();
        emus.pc98.core_path = "/usr/lib/libretro/np2kai_libretro.so".into();

        let plan = build_emulator_launch_plan(
            dir.path(),
            &profile,
            EmulatorPlatform::Pc98,
            &emus,
            &RuntimeSettings::default(),
            AvailableLaunchTools {
                umu_run: true,
                gamescope: true,
                firejail: true,
            },
        )
        .unwrap();

        assert_eq!(plan.argv[0], "/usr/bin/retroarch");
        assert!(plan.argv.contains(&"-L".to_string()));
        assert!(plan.argv.contains(&"--appendconfig".to_string()));
        assert!(plan.argv.contains(&"/roms/pc98/yu-no.hdi".to_string()));
        assert!(plan.warnings.iter().any(|w| w.contains("itf.rom")));
    }
}
