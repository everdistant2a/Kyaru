//! Device-local game launch & hook profiles (`<app_data_dir>/play/profiles.json`).
//!
//! Kept outside SQLite sync snapshots so machine-specific `.exe` paths, Wine/Proton
//! prefixes, and Steam AppIDs never collide across devices, while still associating
//! each game with its synced `works.uid` (`category = 'Playing'`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;

use super::capture::NormalizedRect;

pub const PLAY_PROFILES_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookEngineKind {
    #[default]
    Luna,
    Agent,
    Ocr,
    Websocket,
    Clipboard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GameLauncherKind {
    #[default]
    Native,
    Wine,
    Proton,
    Steam,
    Emulator,
}

/// ASLR-invariant thread identifier remembered per game across launches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookSignature {
    pub hookcode: String,
    pub ctx_low16: u16,
    pub ctx2_low16: u16,
}

impl HookSignature {
    pub fn from_raw(hookcode: &str, ctx: u64, ctx2: u64) -> Self {
        Self {
            hookcode: hookcode.to_string(),
            ctx_low16: (ctx & 0xFFFF) as u16,
            ctx2_low16: (ctx2 & 0xFFFF) as u16,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameLaunchProfile {
    pub work_uid: String,
    #[serde(default)]
    pub exe_path: String,
    #[serde(default)]
    pub working_dir: String,
    #[serde(default)]
    pub launcher_kind: GameLauncherKind,
    #[serde(default)]
    pub wine_prefix: Option<String>,
    #[serde(default)]
    pub proton_path: Option<String>,
    #[serde(default)]
    pub steam_app_id: Option<String>,
    #[serde(default)]
    pub launch_args: Vec<String>,
    #[serde(default)]
    pub preferred_engine: HookEngineKind,
    #[serde(default)]
    pub saved_hook_signature: Option<HookSignature>,
    #[serde(default)]
    pub manual_hcode: Option<String>,
    #[serde(default)]
    pub agent_script_path: Option<String>,
    #[serde(default)]
    pub websocket_url: Option<String>,
    #[serde(default = "default_revision_window_ms")]
    pub revision_window_ms: u32,
    #[serde(default = "default_codepage")]
    pub codepage: u32,
    #[serde(default = "default_true")]
    pub auto_attach: bool,
    #[serde(default)]
    pub gamescope_upscale: bool,
    #[serde(default)]
    pub locale_emulator: bool,
    #[serde(default)]
    pub ocr_region_norm: Option<NormalizedRect>,
    #[serde(default)]
    pub ocr_binarize: bool,
    #[serde(default)]
    pub last_played_at_ms: Option<i64>,
    #[serde(default)]
    pub updated_at_ms: i64,
}

fn default_revision_window_ms() -> u32 {
    250
}

fn default_codepage() -> u32 {
    932
}

fn default_true() -> bool {
    true
}

impl GameLaunchProfile {
    pub fn new(work_uid: impl Into<String>) -> Self {
        Self {
            work_uid: work_uid.into(),
            exe_path: String::new(),
            working_dir: String::new(),
            launcher_kind: GameLauncherKind::Native,
            wine_prefix: None,
            proton_path: None,
            steam_app_id: None,
            launch_args: Vec::new(),
            preferred_engine: HookEngineKind::Luna,
            saved_hook_signature: None,
            manual_hcode: None,
            agent_script_path: None,
            websocket_url: None,
            revision_window_ms: default_revision_window_ms(),
            codepage: default_codepage(),
            auto_attach: true,
            gamescope_upscale: false,
            locale_emulator: false,
            ocr_region_norm: None,
            ocr_binarize: false,
            last_played_at_ms: None,
            updated_at_ms: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Returns a copy safe to expose over LAN (`allow_lan = true`), stripping
    /// host filesystem paths while retaining non-sensitive engine preferences.
    pub fn redacted_for_lan(&self) -> Self {
        let mut copy = self.clone();
        copy.exe_path.clear();
        copy.working_dir.clear();
        copy.wine_prefix = None;
        copy.proton_path = None;
        copy.agent_script_path = copy.agent_script_path.as_deref().and_then(|p| {
            Path::new(p)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        });
        copy
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveGameProfileInput {
    pub work_uid: String,
    #[serde(default)]
    pub exe_path: Option<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub launcher_kind: Option<GameLauncherKind>,
    #[serde(default)]
    pub wine_prefix: Option<Option<String>>,
    #[serde(default)]
    pub proton_path: Option<Option<String>>,
    #[serde(default)]
    pub steam_app_id: Option<Option<String>>,
    #[serde(default)]
    pub launch_args: Option<Vec<String>>,
    #[serde(default)]
    pub preferred_engine: Option<HookEngineKind>,
    #[serde(default)]
    pub saved_hook_signature: Option<Option<HookSignature>>,
    #[serde(default)]
    pub manual_hcode: Option<Option<String>>,
    #[serde(default)]
    pub agent_script_path: Option<Option<String>>,
    #[serde(default)]
    pub websocket_url: Option<Option<String>>,
    #[serde(default)]
    pub revision_window_ms: Option<u32>,
    #[serde(default)]
    pub codepage: Option<u32>,
    #[serde(default)]
    pub auto_attach: Option<bool>,
    #[serde(default)]
    pub gamescope_upscale: Option<bool>,
    #[serde(default)]
    pub locale_emulator: Option<bool>,
    #[serde(default)]
    pub ocr_region_norm: Option<Option<NormalizedRect>>,
    #[serde(default)]
    pub ocr_binarize: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesDocument {
    version: u32,
    profiles: BTreeMap<String, GameLaunchProfile>,
}

impl Default for ProfilesDocument {
    fn default() -> Self {
        Self {
            version: PLAY_PROFILES_VERSION,
            profiles: BTreeMap::new(),
        }
    }
}

pub fn profiles_file_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("profiles.json")
}

pub fn load_profiles(app_data_dir: &Path) -> BTreeMap<String, GameLaunchProfile> {
    let path = profiles_file_path(app_data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str::<ProfilesDocument>(&raw)
        .map(|doc| doc.profiles)
        .unwrap_or_default()
}

pub fn save_profiles(
    app_data_dir: &Path,
    profiles: &BTreeMap<String, GameLaunchProfile>,
) -> Result<(), DbError> {
    let path = profiles_file_path(app_data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let doc = ProfilesDocument {
        version: PLAY_PROFILES_VERSION,
        profiles: profiles.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&doc)
        .map_err(|e| DbError::Validation(format!("Serialize play profiles failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn apply_profile_update(
    existing: Option<GameLaunchProfile>,
    input: SaveGameProfileInput,
) -> Result<GameLaunchProfile, DbError> {
    let uid = input.work_uid.trim();
    if uid.is_empty() {
        return Err(DbError::Validation("workUid is required".into()));
    }
    let mut profile = existing.unwrap_or_else(|| GameLaunchProfile::new(uid));
    profile.work_uid = uid.to_string();
    if let Some(v) = input.exe_path {
        profile.exe_path = v.trim().to_string();
    }
    if let Some(v) = input.working_dir {
        profile.working_dir = v.trim().to_string();
    }
    if let Some(v) = input.launcher_kind {
        profile.launcher_kind = v;
    }
    if let Some(v) = input.wine_prefix {
        profile.wine_prefix = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.proton_path {
        profile.proton_path = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.steam_app_id {
        profile.steam_app_id = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.launch_args {
        profile.launch_args = v;
    }
    if let Some(v) = input.preferred_engine {
        profile.preferred_engine = v;
    }
    if let Some(v) = input.saved_hook_signature {
        profile.saved_hook_signature = v;
    }
    if let Some(v) = input.manual_hcode {
        profile.manual_hcode = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.agent_script_path {
        profile.agent_script_path = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.websocket_url {
        profile.websocket_url = v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(v) = input.revision_window_ms {
        profile.revision_window_ms = v.clamp(20, 3000);
    }
    if let Some(v) = input.codepage {
        if v > 0 {
            profile.codepage = v;
        }
    }
    if let Some(v) = input.auto_attach {
        profile.auto_attach = v;
    }
    if let Some(v) = input.gamescope_upscale {
        profile.gamescope_upscale = v;
    }
    if let Some(v) = input.locale_emulator {
        profile.locale_emulator = v;
    }
    if let Some(v) = input.ocr_region_norm {
        profile.ocr_region_norm = v.map(|r| r.clamped());
    }
    if let Some(v) = input.ocr_binarize {
        profile.ocr_binarize = v;
    }
    profile.updated_at_ms = chrono::Utc::now().timestamp_millis();
    Ok(profile)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayShelfGame {
    pub work_uid: String,
    pub title: String,
    pub variant: String,
    pub subcategory: String,
    pub tracking_status: String,
    pub cover_blob_sha256: Option<String>,
    pub profile: Option<GameLaunchProfile>,
    pub bound: bool,
    pub last_played_at_ms: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_profiles_and_redacts_host_paths_for_lan() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut map = BTreeMap::new();
        let updated = apply_profile_update(
            None,
            SaveGameProfileInput {
                work_uid: "work-vn-1".into(),
                exe_path: Some("/mnt/games/SubaHibi/BGI.exe".into()),
                working_dir: Some("/mnt/games/SubaHibi".into()),
                launcher_kind: Some(GameLauncherKind::Proton),
                wine_prefix: Some(Some("/home/user/.steam/compatdata/1234/pfx".into())),
                proton_path: Some(Some("/opt/proton/proton".into())),
                steam_app_id: Some(Some("1234".into())),
                launch_args: None,
                preferred_engine: Some(HookEngineKind::Luna),
                saved_hook_signature: Some(Some(HookSignature::from_raw(
                    "HB0@1234",
                    0x1111_2222,
                    0x3333_4444,
                ))),
                manual_hcode: None,
                agent_script_path: Some(Some("/data/scripts/PC_Steam_Test.js".into())),
                websocket_url: None,
                revision_window_ms: Some(180),
                codepage: Some(932),
                auto_attach: Some(true),
                gamescope_upscale: Some(true),
                locale_emulator: None,
                ocr_region_norm: Some(Some(NormalizedRect::default_vn_dialogue())),
                ocr_binarize: Some(true),
            },
        )
        .unwrap();
        map.insert(updated.work_uid.clone(), updated);
        save_profiles(dir.path(), &map).unwrap();

        let reloaded = load_profiles(dir.path());
        let p = reloaded.get("work-vn-1").expect("saved profile");
        assert_eq!(p.exe_path, "/mnt/games/SubaHibi/BGI.exe");
        assert_eq!(p.revision_window_ms, 180);
        assert!(p.ocr_binarize);
        assert!(p.ocr_region_norm.is_some());
        assert_eq!(
            p.saved_hook_signature.as_ref().map(|s| s.ctx_low16),
            Some(0x2222)
        );

        let lan = p.redacted_for_lan();
        assert!(lan.exe_path.is_empty());
        assert!(lan.working_dir.is_empty());
        assert!(lan.wine_prefix.is_none());
        assert!(lan.proton_path.is_none());
        assert_eq!(lan.agent_script_path.as_deref(), Some("PC_Steam_Test.js"));
        assert_eq!(lan.preferred_engine, HookEngineKind::Luna);
    }
}
