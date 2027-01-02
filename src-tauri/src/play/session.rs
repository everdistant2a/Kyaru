//! Generation-tagged Play hook session controller (`PlayController`).
//!
//! Coordinates:
//! - Device-local game profiles (`profiles.json`) merged with synced `Playing` works
//! - Active hook sessions (`LunaHook` via `kimochi-hookd`, `Agent` via
//!   `frida-inject`, local/online OCR, external `ws://` texthooker, or clipboard feed)
//! - Thread discovery with noise filtering & 3-line auto-save of `HookSignature`
//! - Unified OCR `model_store` & `text_hook/store` lifecycle management
//! - Live broadcast of `PlaySessionSnapshot`, `PlayLineEvent`, and model progress events
//! - Automatic `ReadingEventInput` telemetry ingestion into `TelemetryRuntime` and
//!   `LineSnapshotRing` + `PcmAudioRing` capture for `mine_play_line`

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use crate::db::error::DbError;
use crate::db::models::MediaCategory;
use crate::db::DbHandle;
use crate::telemetry::runtime::{MiningEventInput, ReadingEventInput, TelemetryRuntime};

use super::audio_ring::{
    LineSnapshotEntry, LineSnapshotRing, MinePlayLineInput, MinePlayLineResult, PcmAudioRing,
};
use super::capture_bridge::{
    CaptureFrame, CaptureManager, CapturePreviewSnapshot, CaptureRect, CaptureRequest,
    CaptureSource, CaptureSourceInfo, CaptureSourceKind, CaptureStatusOverview,
    LocalTextObserverStatus, NormalizedRect,
};
use super::game_pause::{PauseManager, PauseReason, PauseStatusSnapshot};
use super::gamepad::{GamepadManager, PlayGamepadEvent, PlayGamepadStatus};
use super::ocr::{
    attach_surfaces_to_blocks, attach_surfaces_to_lines, filter_furigana_lines,
    group_ocr_lines_into_blocks, list_ocr_engines, resolve_auto_ocr_watcher_label, run_ocr_engine,
    Engine as OcrModelEngine, ModelStatus as OcrModelStatus, Observers as OcrObservers,
    OcrAutoStatus, OcrBlock, OcrContext, OcrEngineId, OcrLine, OcrObservation, OcrOverviewSnapshot,
    OcrScanResult, OcrSettings,
};
use super::overlay::{
    align_hook_to_ocr_boxes_with_options, detect_overlay_platform, split_speaker_name, CardLook,
    GamepadMode, GlyphAlignmentSpan, OverlayConfig, OverlayPixelRect, OverlayPlatformStatus,
    OverlayPointerEvent, OverlayStateSnapshot, OverlayVocabMark, OverlayVocabMarkKind,
    ShowCardMode, TextSourceMode, UpdateOverlayConfigInput, GAMESCOPE_LEASE_MS,
};
use super::overlay_input::OverlayInputManager;
use super::overlay_platform::OverlayPlatformManager;
use super::profiles::{
    apply_profile_update, load_profiles, save_profiles, GameLaunchProfile, HookEngineKind,
    HookSignature, PlayShelfGame, SaveGameProfileInput,
};
use super::text_hook::bridge::{
    apply_text_cleaning, compose_frida_bundle, contains_japanese, download_and_install_package,
    extract_cumulative_delta, get_engines_overview, is_likely_noise_thread,
    list_hookable_process_choices, locate_hook_helper, match_agent_script_for_target, program_name,
    rank_candidates_against_blocks, resolve_active_package_dir, resolve_target_process,
    search_agent_scripts, uninstall_package, AgentScriptEntry, EngineDownloadProgressEvent,
    EnginePackageId, EnginePackageStatus, HookEnginesOverview, HookProcessesResponse, HookVia,
    MatchedAgentScript, RepeatHandling, RevisionWindow, TextCleaningOptions, TextReplacementRule,
    ThreadCandidate, ThreadPickResult, WitnessAction, WitnessTracker, AGENT_EVENT_PREFIX,
};
use super::wine::{
    detect_emulator_platform, list_running_game_processes, unix_path_to_wine_z, RunningGameProcess,
};

const MAX_RECENT_LINES: usize = 200;
const AUTO_SAVE_LINE_THRESHOLD: u32 = 3;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookTargetInfo {
    pub source_id: String,
    pub hookable: bool,
    pub pid: Option<u32>,
    pub bits: Option<u32>,
    pub exe: Option<String>,
    pub emulator: bool,
    pub reason: Option<String>,
    pub agent: Option<MatchedAgentScript>,
    pub via: Option<HookVia>,
    #[serde(default)]
    pub matched_work_uid: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlaySessionPhase {
    #[default]
    Idle,
    Starting,
    Attached,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayHookThread {
    pub key: String,
    pub pid: u32,
    pub name: String,
    pub hookcode: String,
    pub ctx_low16: u16,
    pub ctx2_low16: u16,
    pub latest_text: String,
    pub sample_count: u64,
    pub likely_noise: bool,
    pub has_japanese: bool,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayLineEvent {
    pub line_id: String,
    pub work_uid: Option<String>,
    pub thread_key: String,
    pub text: String,
    pub source: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaySessionSnapshot {
    pub generation: u64,
    pub phase: PlaySessionPhase,
    pub work_uid: Option<String>,
    pub work_title: Option<String>,
    pub engine: Option<HookEngineKind>,
    pub pid: Option<u32>,
    pub selected_thread_key: Option<String>,
    pub selected_by: Option<String>,
    pub matched_agent: Option<MatchedAgentScript>,
    pub threads: Vec<PlayHookThread>,
    pub recent_lines: Vec<PlayLineEvent>,
    pub preloaded_modules: Vec<String>,
    pub status_message: Option<String>,
    pub last_error: Option<String>,
    pub signature_auto_saved: bool,
    pub capture_source_id: Option<String>,
    pub ocr_region_norm: Option<NormalizedRect>,
    pub ocr_binarize: bool,
    pub witness_vouched_at_ms: Option<i64>,
    pub witness_missed_clicks: u32,
    pub auto_pick_note: Option<String>,
}

impl Default for PlaySessionSnapshot {
    fn default() -> Self {
        Self {
            generation: 0,
            phase: PlaySessionPhase::Idle,
            work_uid: None,
            work_title: None,
            engine: None,
            pid: None,
            selected_thread_key: None,
            selected_by: None,
            matched_agent: None,
            threads: Vec::new(),
            recent_lines: Vec::new(),
            preloaded_modules: Vec::new(),
            status_message: None,
            last_error: None,
            signature_auto_saved: false,
            capture_source_id: None,
            ocr_region_norm: None,
            ocr_binarize: false,
            witness_vouched_at_ms: None,
            witness_missed_clicks: 0,
            auto_pick_note: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPlayHookInput {
    #[serde(default)]
    pub work_uid: Option<String>,
    #[serde(default)]
    pub engine: Option<HookEngineKind>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub bits: Option<u32>,
    #[serde(default)]
    pub agent_script_path: Option<String>,
    #[serde(default)]
    pub manual_hcode: Option<String>,
    #[serde(default)]
    pub websocket_url: Option<String>,
    #[serde(default)]
    pub revision_window_ms: Option<u32>,
    #[serde(default)]
    pub codepage: Option<u32>,
    #[serde(default)]
    pub capture_source_id: Option<String>,
    #[serde(default)]
    pub ocr_region_norm: Option<NormalizedRect>,
    #[serde(default)]
    pub ocr_binarize: Option<bool>,
}

struct ActiveRuntime {
    generation: u64,
    phase: PlaySessionPhase,
    work_uid: Option<String>,
    work_title: Option<String>,
    active_app_key: Option<String>,
    engine: Option<HookEngineKind>,
    pid: Option<u32>,
    selected_thread_key: Option<String>,
    selected_by: Option<String>,
    matched_agent: Option<MatchedAgentScript>,
    threads: BTreeMap<String, PlayHookThread>,
    thread_last_box: BTreeMap<String, String>,
    recent_lines: VecDeque<PlayLineEvent>,
    preloaded_modules: Vec<String>,
    status_message: Option<String>,
    last_error: Option<String>,
    revision_window: RevisionWindow,
    selected_distinct_lines: u32,
    signature_auto_saved: bool,
    capture_source_id: Option<String>,
    ocr_region_norm: Option<NormalizedRect>,
    ocr_binarize: bool,
    ocr_other_text: bool,
    auto_ocr_other_text: bool,
    witness: WitnessTracker,
    auto_pick_note: Option<String>,
    overlay_visible: bool,
    overlay_config: OverlayConfig,
    overlay_platform_status: OverlayPlatformStatus,
    aligned_spans: Vec<GlyphAlignmentSpan>,
    ocr_lines: Vec<OcrLine>,
    ocr_blocks: Vec<OcrBlock>,
    ocr_engine: Option<OcrEngineId>,
    ocr_scanning: bool,
    ocr_frame_width: Option<u32>,
    ocr_frame_height: Option<u32>,
    ocr_crop_norm: Option<NormalizedRect>,
    gamescope_lease_until_ms: Option<i64>,
    line_ring: LineSnapshotRing,
    audio_ring: PcmAudioRing,
    pause_manager: PauseManager,
    helper_stdin_tx: Option<mpsc::UnboundedSender<String>>,
    child: Option<Child>,
}

impl ActiveRuntime {
    fn new(pause_manager: PauseManager) -> Self {
        Self {
            generation: 0,
            phase: PlaySessionPhase::Idle,
            work_uid: None,
            work_title: None,
            active_app_key: None,
            engine: None,
            pid: None,
            selected_thread_key: None,
            selected_by: None,
            matched_agent: None,
            threads: BTreeMap::new(),
            thread_last_box: BTreeMap::new(),
            recent_lines: VecDeque::with_capacity(MAX_RECENT_LINES),
            preloaded_modules: Vec::new(),
            status_message: None,
            last_error: None,
            revision_window: RevisionWindow::new(250),
            selected_distinct_lines: 0,
            signature_auto_saved: false,
            capture_source_id: None,
            ocr_region_norm: None,
            ocr_binarize: false,
            ocr_other_text: true,
            auto_ocr_other_text: true,
            witness: WitnessTracker::default(),
            auto_pick_note: None,
            overlay_visible: false,
            overlay_config: OverlayConfig::default(),
            overlay_platform_status: detect_overlay_platform(),
            aligned_spans: Vec::new(),
            ocr_lines: Vec::new(),
            ocr_blocks: Vec::new(),
            ocr_engine: None,
            ocr_scanning: false,
            ocr_frame_width: None,
            ocr_frame_height: None,
            ocr_crop_norm: None,
            gamescope_lease_until_ms: None,
            line_ring: LineSnapshotRing::default(),
            audio_ring: PcmAudioRing::default(),
            pause_manager,
            helper_stdin_tx: None,
            child: None,
        }
    }

    fn sync_pause_spans_to_audio_ring(&mut self) {
        let spans = self.pause_manager.pause_spans();
        self.audio_ring.set_pause_spans(spans);
    }

    fn release_all_active_pause_reasons(&mut self) {
        for reason in [
            PauseReason::Lookup,
            PauseReason::RadialMenu,
            PauseReason::CropEditor,
            PauseReason::Manual,
        ] {
            self.pause_manager.release(reason);
        }
        self.sync_pause_spans_to_audio_ring();
    }

    fn text_source_mode(&self) -> TextSourceMode {
        match self.engine {
            Some(HookEngineKind::Luna | HookEngineKind::Agent) => TextSourceMode::Hook,
            Some(HookEngineKind::Clipboard) => TextSourceMode::Clipboard,
            Some(HookEngineKind::Websocket) => TextSourceMode::Websocket,
            Some(HookEngineKind::Ocr) | None => TextSourceMode::Ocr,
        }
    }

    fn snapshot(&self) -> PlaySessionSnapshot {
        let mut threads: Vec<PlayHookThread> = self.threads.values().cloned().collect();
        threads.sort_by(|a, b| {
            a.likely_noise
                .cmp(&b.likely_noise)
                .then_with(|| b.has_japanese.cmp(&a.has_japanese))
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
        });
        PlaySessionSnapshot {
            generation: self.generation,
            phase: self.phase,
            work_uid: self.work_uid.clone(),
            work_title: self.work_title.clone(),
            engine: self.engine,
            pid: self.pid,
            selected_thread_key: self.selected_thread_key.clone(),
            selected_by: self.selected_by.clone(),
            matched_agent: self.matched_agent.clone(),
            threads,
            recent_lines: self.recent_lines.iter().cloned().collect(),
            preloaded_modules: self.preloaded_modules.clone(),
            status_message: self.status_message.clone(),
            last_error: self.last_error.clone(),
            signature_auto_saved: self.signature_auto_saved,
            capture_source_id: self.capture_source_id.clone(),
            ocr_region_norm: self.ocr_region_norm,
            ocr_binarize: self.ocr_binarize,
            witness_vouched_at_ms: self.witness.vouched_at_ms,
            witness_missed_clicks: self.witness.missed_clicks,
            auto_pick_note: self.auto_pick_note.clone(),
        }
    }

    fn overlay_snapshot(&self) -> OverlayStateSnapshot {
        let latest = self.recent_lines.back();
        let raw_text = latest.map(|l| l.text.as_str()).unwrap_or("");
        let (current_speaker, current_text) = if self.overlay_config.separate_speaker_names {
            split_speaker_name(raw_text)
        } else {
            (None, raw_text.to_string())
        };
        let pause_status = self.pause_manager.status_snapshot();
        OverlayStateSnapshot {
            visible: self.overlay_visible,
            config: self.overlay_config.clone(),
            current_line_id: latest.map(|l| l.line_id.clone()),
            current_text,
            aligned_spans: self.aligned_spans.clone(),
            lookup_paused: pause_status.paused,
            pause_status,
            gamescope_lease_until_ms: self.gamescope_lease_until_ms,
            platform: self.overlay_platform_status.clone(),
            ocr_lines: self.ocr_lines.clone(),
            ocr_blocks: self.ocr_blocks.clone(),
            ocr_engine: self.ocr_engine,
            ocr_scanning: self.ocr_scanning,
            ocr_frame_width: self.ocr_frame_width,
            ocr_frame_height: self.ocr_frame_height,
            ocr_crop_norm: self.ocr_crop_norm,
            current_speaker,
            active_app_key: self.active_app_key.clone(),
            active_work_uid: self.work_uid.clone(),
            text_source_mode: self.text_source_mode(),
            ocr_other_text: self.ocr_other_text,
        }
    }
}

fn load_json_or_default<T: serde::de::DeserializeOwned + Default>(path: &std::path::Path) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_json_atomic<T: Serialize>(path: &std::path::Path, value: &T) -> Result<(), DbError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| DbError::Validation(format!("JSON serialize failed: {e}")))?;
    std::fs::write(&tmp, bytes)?;
    crate::fs_utils::rename_with_retry(&tmp, path)?;
    Ok(())
}

pub(crate) fn extra_data_marks_nsfw(extra_data_json: &str) -> bool {
    let Ok(map) = serde_json::from_str::<BTreeMap<String, String>>(extra_data_json) else {
        return false;
    };
    map.iter().any(|(k, v)| {
        let key_lower = k.trim().to_ascii_lowercase();
        let is_nsfw_key = matches!(
            key_lower.as_str(),
            "nsfw" | "18+" | "r18" | "eroge" | "adult" | "hentai"
        );
        if !is_nsfw_key {
            return false;
        }
        let val_lower = v.trim().to_ascii_lowercase();
        val_lower.is_empty() || matches!(val_lower.as_str(), "true" | "1" | "yes")
    })
}

fn default_true_setting() -> bool {
    true
}

fn default_text_size() -> String {
    "medium".to_string()
}

fn default_bg_opacity() -> f32 {
    1.0
}

fn default_line_delay_ms() -> u32 {
    100
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TexthookerDefaults {
    #[serde(default)]
    pub show_card: ShowCardMode,
    #[serde(default)]
    pub card_look: CardLook,
    #[serde(default = "default_true_setting")]
    pub auto_align: bool,
    #[serde(default = "default_text_size")]
    pub text_size: String,
    #[serde(default = "default_bg_opacity")]
    pub background_opacity: f32,
    #[serde(default = "default_true_setting")]
    pub hook_automatically: bool,
    #[serde(default = "default_true_setting")]
    pub agent_scripts: bool,
    #[serde(default)]
    pub custom_scripts: bool,
    #[serde(default = "default_line_delay_ms")]
    pub line_delay_ms: u32,
    #[serde(default = "default_true_setting")]
    pub separate_speaker_names: bool,
    #[serde(default)]
    pub repeated_characters: RepeatHandling,
    #[serde(default = "default_true_setting")]
    pub join_split_lines: bool,
    #[serde(default = "default_true_setting")]
    pub remove_script_codes: bool,
    #[serde(default = "default_true_setting")]
    pub ocr_other_text: bool,
    #[serde(default = "default_true_setting")]
    pub auto_ocr_other_text: bool,
    #[serde(default)]
    pub show_ocr_in_log: bool,
}

impl Default for TexthookerDefaults {
    fn default() -> Self {
        Self {
            show_card: ShowCardMode::Always,
            card_look: CardLook::Theme,
            auto_align: true,
            text_size: "medium".to_string(),
            background_opacity: 1.0,
            hook_automatically: true,
            agent_scripts: true,
            custom_scripts: false,
            line_delay_ms: 100,
            separate_speaker_names: true,
            repeated_characters: RepeatHandling::Auto,
            join_split_lines: true,
            remove_script_codes: true,
            ocr_other_text: true,
            auto_ocr_other_text: true,
            show_ocr_in_log: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerGameTexthookerSettings {
    pub app_key: String,
    pub display_name: String,
    #[serde(default)]
    pub text_mode: TextSourceMode,
    #[serde(default)]
    pub custom_hook_process: Option<String>,
    #[serde(default)]
    pub remembered_thread_key: Option<String>,
    #[serde(default)]
    pub hook_codes: Vec<String>,
    #[serde(default)]
    pub replacements: Vec<TextReplacementRule>,
    #[serde(default)]
    pub overrides: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub card_rect_norm: Option<NormalizedRect>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TexthookerSettingsSnapshot {
    #[serde(default)]
    pub defaults: TexthookerDefaults,
    #[serde(default)]
    pub per_game: BTreeMap<String, PerGameTexthookerSettings>,
}

struct OcrCacheEntry {
    pixel_hash: u64,
    crop_pixels: [u32; 4],
    observation: OcrObservation,
}

struct PlayControllerInner {
    app_data_dir: PathBuf,
    resource_dirs: Vec<PathBuf>,
    db: DbHandle,
    telemetry: TelemetryRuntime,
    capture: CaptureManager,
    profiles: Mutex<BTreeMap<String, GameLaunchProfile>>,
    custom_hook_processes: Mutex<BTreeMap<String, String>>,
    replacements: Mutex<Vec<TextReplacementRule>>,
    texthooker_settings: Mutex<TexthookerSettingsSnapshot>,
    ocr_ctx: Arc<OcrContext>,
    ocr_observers: Mutex<OcrObservers>,
    ocr_settings: Mutex<OcrSettings>,
    ocr_last_cache: Mutex<VecDeque<OcrCacheEntry>>,
    ocr_auto_status: Mutex<OcrAutoStatus>,
    ocr_auto_cancel: Mutex<Option<Arc<AtomicBool>>>,
    ocr_hover_paused: AtomicBool,
    ocr_hover_notify: tokio::sync::Notify,
    runtime: Mutex<ActiveRuntime>,
    overlay_platform: Mutex<OverlayPlatformManager>,
    overlay_input: Mutex<OverlayInputManager>,
    gamepad: GamepadManager,
    engine_cancel: Mutex<Option<Arc<AtomicBool>>>,
    launch_logs: super::launcher::LaunchLogManager,
    active_launches: super::launcher::ActiveLaunchTracker,
    runtime_tasks: super::runtime::tasks::RuntimeTaskManager,
    state_tx: broadcast::Sender<PlaySessionSnapshot>,
    line_tx: broadcast::Sender<PlayLineEvent>,
    overlay_tx: broadcast::Sender<OverlayStateSnapshot>,
    engine_progress_tx: broadcast::Sender<EngineDownloadProgressEvent>,
    ocr_model_progress_tx: broadcast::Sender<OcrModelStatus>,
    launch_log_tx: broadcast::Sender<super::launcher::GameLaunchLogEvent>,
    runtime_task_tx: broadcast::Sender<super::runtime::tasks::RuntimeTaskEvent>,
}

struct EngineCancelReset<'a>(&'a Mutex<Option<Arc<AtomicBool>>>, Arc<AtomicBool>);

impl Drop for EngineCancelReset<'_> {
    fn drop(&mut self) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &self.1)) {
            *guard = None;
        }
    }
}

struct OcrScanningReset<'a> {
    ctrl: &'a PlayController,
    armed: bool,
}

impl<'a> OcrScanningReset<'a> {
    fn arm(ctrl: &'a PlayController) -> Self {
        Self { ctrl, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for OcrScanningReset<'_> {
    fn drop(&mut self) {
        if self.armed {
            {
                let mut rt = self
                    .ctrl
                    .inner
                    .runtime
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                rt.ocr_scanning = false;
            }
            self.ctrl.broadcast_overlay();
        }
    }
}

#[derive(Clone)]
pub struct PlayController {
    inner: Arc<PlayControllerInner>,
}

impl PlayController {
    pub fn new(
        app_data_dir: PathBuf,
        resource_dirs: Vec<PathBuf>,
        db: DbHandle,
        telemetry: TelemetryRuntime,
    ) -> Self {
        let profiles = load_profiles(&app_data_dir);
        let custom_hook_processes: BTreeMap<String, String> =
            load_json_or_default(&app_data_dir.join("play").join("custom_hook_processes.json"));
        let replacements: Vec<TextReplacementRule> =
            load_json_or_default(&app_data_dir.join("play").join("replacements.json"));
        let texthooker_settings: TexthookerSettingsSnapshot =
            load_json_or_default(&app_data_dir.join("play").join("texthooker_settings.json"));
        let mut ocr_settings: OcrSettings =
            load_json_or_default(&app_data_dir.join("play").join("ocr_settings.json"));
        ocr_settings.normalize();
        let mut initial_overlay_config: OverlayConfig =
            load_json_or_default(&app_data_dir.join("play").join("overlay_config.json"));
        initial_overlay_config.apply_patch(UpdateOverlayConfigInput::default());
        let initial_gamepad_config = initial_overlay_config.gamepad.clone();
        let mut pause_manager = PauseManager::new(app_data_dir.clone());
        let _ = pause_manager.recover_stale_journal();
        let initial_runtime = ActiveRuntime {
            overlay_config: initial_overlay_config,
            ocr_engine: Some(ocr_settings.active_engine),
            ocr_other_text: texthooker_settings.defaults.ocr_other_text,
            auto_ocr_other_text: texthooker_settings.defaults.auto_ocr_other_text,
            ..ActiveRuntime::new(pause_manager)
        };
        let ocr_ctx = Arc::new(OcrContext::new(
            app_data_dir.clone(),
            resource_dirs.clone(),
        ));
        let ocr_observers = OcrObservers::new(Arc::clone(&ocr_ctx));
        let initial_engines = list_ocr_engines(&ocr_ctx);
        let initial_watcher = resolve_auto_ocr_watcher_label(&ocr_settings, &initial_engines);
        let ocr_auto_status = OcrAutoStatus {
            enabled: false,
            state: "idle".into(),
            source_id: None,
            watcher_name: initial_watcher,
            consecutive_errors: 0,
            last_scan_ms: None,
            last_error: None,
            last_activity: None,
        };
        let (state_tx, _) = broadcast::channel(64);
        let (line_tx, _) = broadcast::channel(256);
        let (overlay_tx, _) = broadcast::channel(64);
        let (engine_progress_tx, _) = broadcast::channel(128);
        let (ocr_model_progress_tx, _) = broadcast::channel(128);
        let (launch_log_tx, _) = broadcast::channel(256);
        let (runtime_task_tx, _) = broadcast::channel(256);

        {
            let ctx_for_cb = Arc::clone(&ocr_ctx);
            let tx_for_cb = ocr_model_progress_tx.clone();
            ocr_ctx.model_store.on_change(move |engine, _transition| {
                let status = ctx_for_cb
                    .model_store
                    .status(engine, &ctx_for_cb.resource_dirs);
                let _ = tx_for_cb.send(status);
            });
        }

        let launch_logs = super::launcher::LaunchLogManager::new();
        let log_tx_clone = launch_log_tx.clone();
        launch_logs.set_sink(Arc::new(move |ev| {
            let _ = log_tx_clone.send(ev);
        }));

        let inner = Arc::new(PlayControllerInner {
            app_data_dir,
            resource_dirs,
            db,
            telemetry,
            capture: CaptureManager::new(),
            profiles: Mutex::new(profiles),
            custom_hook_processes: Mutex::new(custom_hook_processes),
            replacements: Mutex::new(replacements),
            texthooker_settings: Mutex::new(texthooker_settings),
            ocr_ctx,
            ocr_observers: Mutex::new(ocr_observers),
            ocr_settings: Mutex::new(ocr_settings),
            ocr_last_cache: Mutex::new(VecDeque::with_capacity(8)),
            ocr_auto_status: Mutex::new(ocr_auto_status),
            ocr_auto_cancel: Mutex::new(None),
            ocr_hover_paused: AtomicBool::new(false),
            ocr_hover_notify: tokio::sync::Notify::new(),
            runtime: Mutex::new(initial_runtime),
            overlay_platform: Mutex::new(OverlayPlatformManager::new()),
            overlay_input: Mutex::new(OverlayInputManager::new()),
            gamepad: GamepadManager::new(initial_gamepad_config),
            engine_cancel: Mutex::new(None),
            launch_logs,
            active_launches: super::launcher::ActiveLaunchTracker::default(),
            runtime_tasks: super::runtime::tasks::RuntimeTaskManager::new(),
            state_tx,
            line_tx,
            overlay_tx,
            engine_progress_tx,
            ocr_model_progress_tx,
            launch_log_tx,
            runtime_task_tx,
        });

        let weak_inner = Arc::downgrade(&inner);
        inner.gamepad.set_lookup_hold_callback(Arc::new(move |held| {
            if let Some(strong) = weak_inner.upgrade() {
                let mut input = strong
                    .overlay_input
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let _ = input.set_gamepad_lookup_held(held);
            }
        }));

        Self { inner }
    }

    pub fn set_app_handle(&self, handle: tauri::AppHandle) {
        let mut mgr = self
            .inner
            .overlay_platform
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        mgr.set_app_handle(handle.clone());
        let status = mgr.status();
        drop(mgr);
        {
            let mut input = self
                .inner
                .overlay_input
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            input.set_app_handle(handle);
        }
        let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.overlay_platform_status = status;
    }

    pub fn start_gamepad_monitor(&self) {
        self.inner.gamepad.start();
    }

    pub fn get_gamepad_status(&self) -> PlayGamepadStatus {
        self.inner.gamepad.status()
    }

    pub fn subscribe_gamepad(&self) -> broadcast::Receiver<PlayGamepadEvent> {
        self.inner.gamepad.subscribe()
    }

    pub fn ocr_context(&self) -> Arc<OcrContext> {
        Arc::clone(&self.inner.ocr_ctx)
    }

    pub fn ocr_observers(&self) -> &Mutex<OcrObservers> {
        &self.inner.ocr_observers
    }

    pub fn ocr_observer_lock(&self) -> std::sync::MutexGuard<'_, OcrObservers> {
        self.inner
            .ocr_observers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(not(target_os = "android"))]
    pub fn capture_whole_frame(&self, source_id: &str) -> Result<kimochi_capture::Frame, DbError> {
        let request = CaptureRequest {
            source_id: source_id.to_string(),
            crop: None,
            binarize: false,
        };
        let frame = self
            .inner
            .capture
            .capture_frame(&request)
            .map_err(|e| DbError::Validation(e.to_string()))?;
        let stride = (frame.info.width as usize) * 4;
        Ok(kimochi_capture::Frame {
            info: kimochi_capture::FrameInfo {
                source_id: frame.info.source_id,
                width: frame.info.width,
                height: frame.info.height,
                stride,
                full_width: frame.info.full_width,
                full_height: frame.info.full_height,
                crop_pixels: frame.info.crop_pixels,
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: frame.info.total_ms,
                pixels_ms: 0.0,
                total_ms: frame.info.total_ms,
            },
            pixels: frame.rgba,
        })
    }

    pub fn app_data_dir(&self) -> &std::path::Path {
        &self.inner.app_data_dir
    }

    pub fn profiles_snapshot(&self) -> BTreeMap<String, GameLaunchProfile> {
        self.inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn runtime_tasks(&self) -> &super::runtime::tasks::RuntimeTaskManager {
        &self.inner.runtime_tasks
    }

    pub fn runtime_event_sink(&self) -> super::runtime::tasks::RuntimeEventSink {
        let tx = self.inner.runtime_task_tx.clone();
        Arc::new(move |ev| {
            let _ = tx.send(ev);
        })
    }

    pub fn subscribe_state(&self) -> broadcast::Receiver<PlaySessionSnapshot> {
        self.inner.state_tx.subscribe()
    }

    pub fn subscribe_lines(&self) -> broadcast::Receiver<PlayLineEvent> {
        self.inner.line_tx.subscribe()
    }

    pub fn subscribe_overlay(&self) -> broadcast::Receiver<OverlayStateSnapshot> {
        self.inner.overlay_tx.subscribe()
    }

    pub fn subscribe_overlay_pointer(&self) -> broadcast::Receiver<OverlayPointerEvent> {
        self.inner
            .overlay_input
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribe_pointer()
    }

    pub fn subscribe_engine_progress(&self) -> broadcast::Receiver<EngineDownloadProgressEvent> {
        self.inner.engine_progress_tx.subscribe()
    }

    pub fn subscribe_ocr_model_progress(&self) -> broadcast::Receiver<OcrModelStatus> {
        self.inner.ocr_model_progress_tx.subscribe()
    }

    pub fn subscribe_launch_logs(&self) -> broadcast::Receiver<super::launcher::GameLaunchLogEvent> {
        self.inner.launch_log_tx.subscribe()
    }

    pub fn subscribe_runtime_tasks(
        &self,
    ) -> broadcast::Receiver<super::runtime::tasks::RuntimeTaskEvent> {
        self.inner.runtime_task_tx.subscribe()
    }

    pub fn get_launch_logs(&self, work_uid: &str) -> Vec<super::launcher::LaunchLogEntry> {
        self.inner.launch_logs.get(work_uid)
    }

    pub fn clear_launch_logs(&self, work_uid: &str) {
        self.inner.launch_logs.clear(work_uid);
    }

    pub fn list_running_work_uids(&self) -> Vec<String> {
        self.inner.active_launches.list_running_work_uids()
    }

    fn build_profile_launch_plan(
        &self,
        profile: &GameLaunchProfile,
    ) -> Result<super::launcher::LaunchPlan, DbError> {
        let runtime_settings = super::runtime::load_runtime_settings(&self.inner.app_data_dir);
        let tools = super::launcher::AvailableLaunchTools::detect();
        if profile.launcher_kind == super::profiles::GameLauncherKind::Emulator {
            if let Some(platform) = profile.emulator_platform {
                let emulators =
                    super::emulator::load_emulators_settings(&self.inner.app_data_dir);
                return super::emulator::build_emulator_launch_plan(
                    &self.inner.app_data_dir,
                    profile,
                    platform,
                    &emulators,
                    &runtime_settings,
                    tools,
                )
                .map_err(DbError::Validation);
            }
        }
        let managed_prefix = profile.managed_prefix.as_deref().and_then(|name| {
            super::runtime::prefixes::load_prefixes(&self.inner.app_data_dir)
                .into_iter()
                .find(|p| p.name == name)
        });
        super::launcher::build_launch_plan(
            profile,
            managed_prefix.as_ref(),
            &runtime_settings,
            tools,
        )
        .map_err(DbError::Validation)
    }

    pub fn preview_launch_command(
        &self,
        work_uid: &str,
    ) -> Result<super::launcher::LaunchCommandPreview, DbError> {
        let profile = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(work_uid)
            .cloned()
            .ok_or_else(|| DbError::NotFound(format!("No launch profile for work '{work_uid}'")))?;
        let plan = self.build_profile_launch_plan(&profile)?;
        Ok(plan.to_preview())
    }

    pub async fn launch_game(
        &self,
        work_uid: &str,
        auto_hook: bool,
    ) -> Result<super::launcher::LaunchGameResult, DbError> {
        let profile = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(work_uid)
            .cloned()
            .ok_or_else(|| DbError::NotFound(format!("No launch profile for work '{work_uid}'")))?;

        let plan = self.build_profile_launch_plan(&profile)?;

        let command_line = super::launcher::format_command_line(&plan.argv);
        let warnings = plan.warnings.clone();
        let prefix_path = plan.prefix_path.clone();

        // Update last_played_at_ms
        {
            let mut profiles = self
                .inner
                .profiles
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(p) = profiles.get_mut(work_uid) {
                p.last_played_at_ms = Some(chrono::Utc::now().timestamp_millis());
                let _ = save_profiles(&self.inner.app_data_dir, &profiles);
            }
        }

        let ctrl_for_exit = self.clone();
        let uid_for_exit = work_uid.to_string();
        let pid = super::launcher::spawn_game_process(
            work_uid.to_string(),
            &plan,
            &profile.pre_launch_script,
            profile.pre_launch_script_wait,
            profile.exit_script.clone(),
            self.inner.launch_logs.clone(),
            self.inner.active_launches.clone(),
            move || {
                let ctrl = ctrl_for_exit.clone();
                let uid = uid_for_exit.clone();
                tokio::spawn(async move {
                    let should_stop = {
                        let rt = ctrl.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        rt.work_uid.as_deref() == Some(uid.as_str())
                    };
                    if should_stop {
                        let _ = ctrl.stop_hook_session().await;
                    }
                });
            },
        )
        .await
        .map_err(DbError::Validation)?;

        let mut hooked_pid = None;
        if auto_hook && profile.auto_attach {
            let discovered = super::launcher::wait_for_hookable_pid(
                pid,
                &profile.exe_path,
                prefix_path.as_deref(),
                10_000,
            )
            .await
            .or(if pid > 0 { Some(pid) } else { None });
            if let Some(target_pid) = discovered {
                let matched_source =
                    self.find_capture_source_for_target(target_pid, &profile.exe_path);
                let _ = self
                    .start_hook_session(StartPlayHookInput {
                        work_uid: Some(work_uid.to_string()),
                        engine: Some(profile.preferred_engine),
                        pid: Some(target_pid),
                        bits: None,
                        manual_hcode: profile.manual_hcode.clone(),
                        agent_script_path: profile.agent_script_path.clone(),
                        websocket_url: profile.websocket_url.clone(),
                        codepage: Some(profile.codepage),
                        revision_window_ms: Some(profile.revision_window_ms),
                        capture_source_id: matched_source,
                        ocr_region_norm: profile.ocr_region_norm,
                        ocr_binarize: Some(profile.ocr_binarize),
                    })
                    .await;
                hooked_pid = Some(target_pid);
            }
        }

        Ok(super::launcher::LaunchGameResult {
            work_uid: work_uid.to_string(),
            pid,
            hooked_pid,
            command_line,
            warnings,
        })
    }

    pub async fn stop_launched_game(&self, work_uid: &str) -> Result<bool, DbError> {
        let Some(rec) = self.inner.active_launches.remove(work_uid) else {
            return Ok(false);
        };
        let _ = super::launcher::stop_launched_process(rec.pid);
        self.inner
            .launch_logs
            .push(work_uid, "system", format!("Sent stop signal to PID {}", rec.pid));
        let should_stop = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.work_uid.as_deref() == Some(work_uid)
        };
        if should_stop {
            let _ = self.stop_hook_session().await;
        }
        Ok(true)
    }

    pub fn cancel_engine_install(&self) -> bool {
        let guard = self
            .inner
            .engine_cancel
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = guard.as_ref() {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    pub fn is_session_active(&self) -> bool {
        let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
        matches!(rt.phase, PlaySessionPhase::Starting | PlaySessionPhase::Attached)
    }

    pub fn session_snapshot(&self) -> PlaySessionSnapshot {
        self.inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot()
    }

    fn broadcast_snapshot(&self) {
        let snap = self.session_snapshot();
        let _ = self.inner.state_tx.send(snap);
    }

    fn broadcast_overlay(&self) {
        let snap = self.get_overlay_state();
        let _ = self.inner.overlay_tx.send(snap);
    }

    /// Lists all active `Playing` works merged with device-local launch profiles.
    pub async fn list_play_shelf(&self, allow_lan: bool) -> Result<Vec<PlayShelfGame>, DbError> {
        let works = self
            .inner
            .db
            .read(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT w.uid, w.title, w.variant, w.subcategory, w.tracking_status,
                            w.cover_blob_sha256, w.extra_data,
                            EXISTS(
                              SELECT 1 FROM work_tags wt
                              JOIN tags t ON t.id = wt.tag_id
                              WHERE wt.work_id = w.id
                                AND LOWER(t.name) IN ('nsfw', '18+', 'r18', 'eroge', 'hentai', 'adult', 'sexual content')
                            ) AS has_nsfw_tag
                     FROM works w
                     WHERE w.category = 'Playing' AND w.status = 'Active'
                     ORDER BY w.updated_at DESC, w.title COLLATE NOCASE ASC",
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, bool>(7)?,
                    ))
                })?;
                let mut out = Vec::new();
                for r in rows {
                    out.push(r?);
                }
                Ok(out)
            })
            .await?;

        let profiles = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        let mut shelf: Vec<PlayShelfGame> = works
            .into_iter()
            .map(
                |(uid, title, variant, subcategory, tracking_status, cover, extra_data_json, has_nsfw_tag)| {
                    let is_nsfw = has_nsfw_tag || extra_data_marks_nsfw(&extra_data_json);
                    let raw_profile = profiles.get(&uid).cloned();
                    let bound = raw_profile.as_ref().is_some_and(|p| {
                        !p.exe_path.is_empty()
                            || p.steam_app_id.is_some()
                            || p.websocket_url.is_some()
                    });
                    let last_played_at_ms = raw_profile.as_ref().and_then(|p| p.last_played_at_ms);
                    let profile = raw_profile.map(|p| {
                        if allow_lan {
                            p.redacted_for_lan()
                        } else {
                            p
                        }
                    });
                    PlayShelfGame {
                        work_uid: uid,
                        title,
                        variant,
                        subcategory,
                        tracking_status,
                        cover_blob_sha256: cover,
                        is_nsfw,
                        profile,
                        bound,
                        last_played_at_ms,
                    }
                },
            )
            .collect();

        shelf.sort_by(|a, b| {
            b.last_played_at_ms
                .cmp(&a.last_played_at_ms)
                .then_with(|| b.bound.cmp(&a.bound))
                .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
        });
        Ok(shelf)
    }

    pub async fn save_game_profile(
        &self,
        input: SaveGameProfileInput,
    ) -> Result<GameLaunchProfile, DbError> {
        let uid = input.work_uid.trim().to_string();
        if uid.is_empty() {
            return Err(DbError::Validation("workUid is required".into()));
        }
        // Confirm work exists.
        let check_uid = uid.clone();
        let exists = self
            .inner
            .db
            .read(move |conn| {
                let found: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM works WHERE uid = ?1",
                        params![check_uid],
                        |row| row.get(0),
                    )
                    .ok();
                Ok(found.is_some())
            })
            .await?;
        if !exists {
            return Err(DbError::NotFound(format!("Work '{uid}' not found")));
        }

        let mut guard = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let existing = guard.get(&uid).cloned();
        let updated = apply_profile_update(existing, input)?;
        guard.insert(uid, updated.clone());
        save_profiles(&self.inner.app_data_dir, &guard)?;
        Ok(updated)
    }

    pub fn delete_game_profile(&self, work_uid: &str) -> Result<(), DbError> {
        let mut guard = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(work_uid.trim());
        save_profiles(&self.inner.app_data_dir, &guard)?;
        Ok(())
    }

    pub fn get_engines_overview(&self, allow_lan: bool) -> HookEnginesOverview {
        get_engines_overview(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            self.is_session_active(),
            allow_lan,
        )
    }

    fn parse_ocr_model_engine(engine_key: &str) -> Result<OcrModelEngine, DbError> {
        OcrModelEngine::from_key(engine_key.trim().to_ascii_lowercase().as_str()).ok_or_else(|| {
            DbError::Validation(format!(
                "Unknown OCR model engine '{engine_key}' (expected onnxruntime, meikiocr, ppocr, mangaocr, vocr, or screenai)"
            ))
        })
    }

    fn ocr_package_to_model_engine(id: EnginePackageId) -> Option<OcrModelEngine> {
        match id {
            EnginePackageId::OcrPaddle => Some(OcrModelEngine::PpOcr),
            EnginePackageId::OcrMeiki => Some(OcrModelEngine::Meiki),
            EnginePackageId::OcrVocr6 => Some(OcrModelEngine::Vocr),
            _ => None,
        }
    }

    /// Lists lifecycle status for all on-demand OCR models + shared ONNX Runtime
    /// (`onnxruntime`, `meikiocr`, `ppocr`, `mangaocr`, `vocr`, `screenai`).
    pub fn list_ocr_models(&self) -> Vec<OcrModelStatus> {
        OcrModelEngine::ALL
            .iter()
            .map(|&engine| {
                self.inner
                    .ocr_ctx
                    .model_store
                    .status(engine, &self.inner.ocr_ctx.resource_dirs)
            })
            .collect()
    }

    pub fn get_ocr_model_status(&self, engine_key: &str) -> Result<OcrModelStatus, DbError> {
        let engine = Self::parse_ocr_model_engine(engine_key)?;
        Ok(self
            .inner
            .ocr_ctx
            .model_store
            .status(engine, &self.inner.ocr_ctx.resource_dirs))
    }

    /// Starts (or resumes from `.part`) downloading the requested OCR model or
    /// `onnxruntime`. Progress transitions broadcast on `subscribe_ocr_model_progress`.
    pub fn start_ocr_model_download(&self, engine_key: &str) -> Result<OcrModelStatus, DbError> {
        let engine = Self::parse_ocr_model_engine(engine_key)?;
        self.inner.ocr_ctx.model_store.start(engine);
        Ok(self
            .inner
            .ocr_ctx
            .model_store
            .status(engine, &self.inner.ocr_ctx.resource_dirs))
    }

    pub fn pause_ocr_model_download(&self, engine_key: &str) -> Result<OcrModelStatus, DbError> {
        let engine = Self::parse_ocr_model_engine(engine_key)?;
        self.inner.ocr_ctx.model_store.pause(engine);
        Ok(self
            .inner
            .ocr_ctx
            .model_store
            .status(engine, &self.inner.ocr_ctx.resource_dirs))
    }

    pub fn cancel_ocr_model_download(&self, engine_key: &str) -> Result<OcrModelStatus, DbError> {
        let engine = Self::parse_ocr_model_engine(engine_key)?;
        self.inner
            .ocr_ctx
            .model_store
            .cancel(engine)
            .map_err(DbError::Validation)?;
        Ok(self
            .inner
            .ocr_ctx
            .model_store
            .status(engine, &self.inner.ocr_ctx.resource_dirs))
    }

    pub fn delete_ocr_model(&self, engine_key: &str) -> Result<OcrModelStatus, DbError> {
        let engine = Self::parse_ocr_model_engine(engine_key)?;
        self.inner.ocr_ctx.unload_engine(engine);
        if let Ok(mut obs) = self.inner.ocr_observers.lock() {
            obs.close_engine(engine.key());
        }
        self.inner
            .ocr_ctx
            .model_store
            .delete(engine)
            .map_err(DbError::Validation)?;
        Ok(self
            .inner
            .ocr_ctx
            .model_store
            .status(engine, &self.inner.ocr_ctx.resource_dirs))
    }

    pub async fn install_engine(
        &self,
        id: EnginePackageId,
    ) -> Result<EnginePackageStatus, DbError> {
        if let Some(model_engine) = Self::ocr_package_to_model_engine(id) {
            self.inner.ocr_ctx.model_store.start(model_engine);
            let status = self
                .inner
                .ocr_ctx
                .model_store
                .status(model_engine, &self.inner.ocr_ctx.resource_dirs);
            let dir = self.inner.ocr_ctx.model_store.dir(model_engine);
            let ready = status.state == "ready";
            return Ok(EnginePackageStatus {
                id,
                name: status.name,
                license: match id {
                    EnginePackageId::OcrVocr6 => "GPL-3.0".into(),
                    _ => "Apache-2.0".into(),
                },
                installed: ready,
                source: if ready {
                    super::text_hook::bridge::PackageInstallSource::UserOverride
                } else {
                    super::text_hook::bridge::PackageInstallSource::NotInstalled
                },
                bundled_available: false,
                version: ready.then(|| "managed".to_string()),
                pinned_version: "managed".into(),
                install_dir: dir.to_string_lossy().into_owned(),
                has_rollback: false,
                file_count: 0,
                installed_at_ms: None,
            });
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self
                .inner
                .engine_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.is_some() {
                return Err(DbError::Conflict(
                    "Another engine download is already in progress.".into(),
                ));
            }
            *guard = Some(cancel_flag.clone());
        }
        let _reset_guard = EngineCancelReset(&self.inner.engine_cancel, cancel_flag.clone());
        let progress_tx = self.inner.engine_progress_tx.clone();
        download_and_install_package(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            id,
            self.is_session_active(),
            Some(cancel_flag),
            move |ev| {
                let _ = progress_tx.send(ev);
            },
        )
        .await
    }

    pub fn uninstall_engine(&self, id: EnginePackageId) -> Result<EnginePackageStatus, DbError> {
        if let Some(model_engine) = Self::ocr_package_to_model_engine(id) {
            let status = self.delete_ocr_model(model_engine.key())?;
            let dir = self.inner.ocr_ctx.model_store.dir(model_engine);
            return Ok(EnginePackageStatus {
                id,
                name: status.name,
                license: match id {
                    EnginePackageId::OcrVocr6 => "GPL-3.0".into(),
                    _ => "Apache-2.0".into(),
                },
                installed: status.state == "ready",
                source: super::text_hook::bridge::PackageInstallSource::NotInstalled,
                bundled_available: false,
                version: None,
                pinned_version: "managed".into(),
                install_dir: dir.to_string_lossy().into_owned(),
                has_rollback: false,
                file_count: 0,
                installed_at_ms: None,
            });
        }
        uninstall_package(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            id,
            self.is_session_active(),
        )
    }

    pub fn list_running_processes(&self) -> Vec<RunningGameProcess> {
        list_running_game_processes()
    }

    pub fn capture_manager(&self) -> &CaptureManager {
        &self.inner.capture
    }

    pub fn active_capture_source_id(&self) -> Option<String> {
        self.inner
            .runtime
            .lock()
            .ok()
            .and_then(|rt| rt.capture_source_id.clone())
    }

    pub fn get_capture_status(&self) -> CaptureStatusOverview {
        self.inner.capture.status()
    }

    pub fn get_local_text_observer_status(&self) -> LocalTextObserverStatus {
        self.inner.capture.local_text_observer_status()
    }

    pub fn request_capture_permission(&self) -> CaptureStatusOverview {
        self.inner.capture.request_permission()
    }

    pub fn list_capture_sources(&self) -> Vec<CaptureSourceInfo> {
        self.inner.capture.enumerate().unwrap_or_default()
    }

    pub fn capture_source_frame(
        &self,
        request: CaptureRequest,
    ) -> Result<CapturePreviewSnapshot, DbError> {
        let frame = self
            .inner
            .capture
            .capture_frame(&request)
            .map_err(|e| DbError::Validation(e.to_string()))?;
        Ok(CapturePreviewSnapshot {
            frame_id: frame.info.frame_id,
            source_id: frame.info.source_id,
            width: frame.info.width,
            height: frame.info.height,
            full_width: frame.info.full_width,
            full_height: frame.info.full_height,
            crop_pixels: frame.info.crop_pixels,
            captured_at_ms: frame.info.captured_at_ms,
            total_ms: frame.info.total_ms,
        })
    }

    pub fn get_capture_preview_meta(&self) -> Option<CapturePreviewSnapshot> {
        self.inner.capture.last_preview_meta()
    }

    pub fn get_capture_preview_png(&self) -> Option<Vec<u8>> {
        self.inner.capture.last_preview_png()
    }

    pub fn get_capture_thumbnail_png(
        &self,
        source_id: &str,
        max_edge: u32,
    ) -> Result<Vec<u8>, DbError> {
        self.inner
            .capture
            .thumbnail_png(source_id, max_edge)
            .map_err(|e| DbError::Validation(e.to_string()))
    }

    /// Matches a running process / window target against Kyaru's device-local
    /// `GameLaunchProfile`s (`profiles.json` -> synced `works.uid` with `category = 'Playing'`).
    pub fn resolve_profile_for_target(
        &self,
        pid: Option<u32>,
        exe_name: Option<&str>,
        prefix_hint: Option<&str>,
    ) -> Option<String> {
        if let Some(p) = pid {
            if let Some(uid) = self.inner.active_launches.find_work_uid_by_pid(p) {
                return Some(uid);
            }
        }
        let target_prog = exe_name
            .map(program_name)
            .filter(|s| !s.is_empty());
        let prefix_norm = prefix_hint
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let profiles = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref prog) = target_prog {
            for (uid, profile) in profiles.iter() {
                if !profile.exe_path.is_empty() && program_name(&profile.exe_path) == *prog {
                    return Some(uid.clone());
                }
            }
        }
        if let Some(prefix) = prefix_norm {
            for (uid, profile) in profiles.iter() {
                if profile.wine_prefix.as_deref() == Some(prefix)
                    || profile.managed_prefix.as_deref() == Some(prefix)
                {
                    return Some(uid.clone());
                }
            }
        }
        None
    }

    /// Finds the best capture window matching a launched game PID or executable name.
    fn find_capture_source_for_target(&self, pid: u32, exe_path: &str) -> Option<String> {
        let sources = self.list_capture_sources();
        if pid > 0 {
            if let Some(src) = sources.iter().find(|s| s.pid == Some(pid)) {
                return Some(src.id.clone());
            }
        }
        let target_prog = program_name(exe_path);
        if !target_prog.is_empty() {
            if let Some(src) = sources.iter().find(|s| {
                s.app_name
                    .as_deref()
                    .is_some_and(|a| program_name(a) == target_prog)
            }) {
                return Some(src.id.clone());
            }
        }
        None
    }

    /// Probes one or more capture windows (`source_ids`) to determine whether each
    /// can be hooked, its resolved game process (including Gamescope / custom hook
    /// process resolution), any matched `GameLaunchProfile` work UID, and any
    /// automatically matched Agent script.
    pub fn probe_hook_targets(&self, source_ids: &[String]) -> BTreeMap<String, HookTargetInfo> {
        let sources = self.list_capture_sources();
        let running = list_running_game_processes();
        let custom_map = self
            .inner
            .custom_hook_processes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        let mut out = BTreeMap::new();
        for sid in source_ids {
            let Some(src) = sources.iter().find(|s| s.id == *sid) else {
                out.insert(
                    sid.clone(),
                    HookTargetInfo {
                        source_id: sid.clone(),
                        hookable: false,
                        pid: None,
                        bits: None,
                        exe: None,
                        emulator: false,
                        reason: Some("Window is no longer available".into()),
                        agent: None,
                        via: None,
                        matched_work_uid: None,
                    },
                );
                continue;
            };
            let info = self.resolve_single_hook_target(src, &running, &custom_map);
            out.insert(sid.clone(), info);
        }
        out
    }

    fn resolve_single_hook_target(
        &self,
        src: &CaptureSource,
        running: &[RunningGameProcess],
        custom_map: &BTreeMap<String, String>,
    ) -> HookTargetInfo {
        let app_key = src
            .app_name
            .as_deref()
            .map(program_name)
            .unwrap_or_default();
        let custom_override = if app_key.is_empty() {
            None
        } else {
            custom_map.get(&app_key).map(String::as_str)
        };
        let (resolved_proc, via) =
            resolve_target_process(src.pid, src.app_name.as_deref(), custom_override, running);

        let pid = resolved_proc.map(|p| p.pid).or(src.pid);
        let exe_name = resolved_proc
            .map(|p| p.name.clone())
            .or_else(|| src.app_name.clone());
        let bits = resolved_proc.and_then(|p| p.bits);
        let is_wine = resolved_proc.is_some_and(|p| p.is_wine);
        let prefix_hint = resolved_proc.and_then(|p| p.wine_prefix.as_deref());
        let emu_platform = resolved_proc
            .and_then(|p| p.emulator_platform.clone())
            .or_else(|| {
                exe_name
                    .as_deref()
                    .and_then(detect_emulator_platform)
                    .map(str::to_string)
            });

        let matched_work_uid =
            self.resolve_profile_for_target(pid, exe_name.as_deref(), prefix_hint);

        let agent = match_agent_script_for_target(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            &src.title,
            src.app_name.as_deref(),
            exe_name.as_deref(),
            emu_platform.as_deref(),
        );

        let hookable = if cfg!(target_os = "windows") {
            pid.is_some()
        } else {
            is_wine || agent.is_some() || emu_platform.is_some()
        };
        let reason = if hookable {
            None
        } else if pid.is_none() {
            Some("Compositor did not disclose a PID; choose a Custom Hook Process.".into())
        } else {
            Some("Native Linux window with no matching Agent script (use OCR or Custom Hook Process).".into())
        };

        HookTargetInfo {
            source_id: src.id.clone(),
            hookable,
            pid,
            bits,
            exe: exe_name,
            emulator: emu_platform.is_some(),
            reason,
            agent,
            via,
            matched_work_uid,
        }
    }

    pub fn list_hook_processes(&self, source_id: Option<&str>) -> HookProcessesResponse {
        let running = list_running_game_processes();
        let sources = self.list_capture_sources();
        let src = source_id.and_then(|sid| sources.iter().find(|s| s.id == sid));
        let exclude_pid = src.and_then(|s| s.pid);
        HookProcessesResponse {
            window: src.and_then(|s| s.app_name.clone()),
            window_exe: src.map(|s| s.title.clone()),
            processes: list_hookable_process_choices(&running, exclude_pid),
        }
    }

    pub fn set_custom_hook_process(
        &self,
        window_app: &str,
        target_program: Option<&str>,
    ) -> Result<(), DbError> {
        let key = program_name(window_app);
        if key.is_empty() {
            return Err(DbError::Validation("windowApp is required".into()));
        }
        let mut guard = self
            .inner
            .custom_hook_processes
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(target) = target_program.map(program_name).filter(|s| !s.is_empty()) {
            guard.insert(key, target);
        } else {
            guard.remove(&key);
        }
        save_json_atomic(
            &self
                .inner
                .app_data_dir
                .join("play")
                .join("custom_hook_processes.json"),
            &*guard,
        )
    }

    /// Kimochi-style window-first hook starter: probes `source_id`, automatically
    /// resolves the matching `GameLaunchProfile` work UID, chooses Agent when a
    /// script matches else LunaHook, and launches the session without requiring
    /// manual PID/script setup.
    pub async fn start_hook_from_source(
        &self,
        source_id: String,
        work_uid: Option<String>,
        engine_override: Option<HookEngineKind>,
    ) -> Result<PlaySessionSnapshot, DbError> {
        let targets = self.probe_hook_targets(std::slice::from_ref(&source_id));
        let target = targets.get(&source_id).ok_or_else(|| {
            DbError::Validation("Selected capture window is no longer available.".into())
        })?;
        let chosen_engine = match engine_override {
            Some(eng) => eng,
            None if target.agent.is_some() => HookEngineKind::Agent,
            None => HookEngineKind::Luna,
        };
        let agent_script_path = target.agent.as_ref().map(|a| a.path.clone());
        let matched_agent = target.agent.clone();
        let resolved_work_uid = work_uid.or_else(|| target.matched_work_uid.clone());

        let snap = self
            .start_hook_session(StartPlayHookInput {
                work_uid: resolved_work_uid,
                engine: Some(chosen_engine),
                pid: target.pid,
                bits: target.bits,
                agent_script_path,
                manual_hcode: None,
                websocket_url: None,
                revision_window_ms: None,
                codepage: None,
                capture_source_id: Some(source_id),
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await?;

        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.generation == snap.generation {
                rt.matched_agent = matched_agent;
                if chosen_engine == HookEngineKind::Agent {
                    rt.selected_by = Some("agent".into());
                }
            }
        }
        self.broadcast_snapshot();
        Ok(self.session_snapshot())
    }

    pub fn select_thread_optional(
        &self,
        thread_key: Option<&str>,
    ) -> Result<PlaySessionSnapshot, DbError> {
        match thread_key {
            Some(key) => {
                let res = self.select_thread(key)?;
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    rt.selected_by = Some("manual".into());
                }
                self.broadcast_snapshot();
                Ok(res)
            }
            None => {
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    rt.selected_thread_key = None;
                    rt.selected_by = None;
                    rt.auto_pick_note = Some("Automatic thread selection active".into());
                }
                self.broadcast_snapshot();
                Ok(self.session_snapshot())
            }
        }
    }

    pub fn get_text_replacements(&self) -> Vec<TextReplacementRule> {
        self.inner
            .replacements
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn save_text_replacements(
        &self,
        rules: Vec<TextReplacementRule>,
    ) -> Result<Vec<TextReplacementRule>, DbError> {
        let mut guard = self
            .inner
            .replacements
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = rules.clone();
        save_json_atomic(
            &self.inner.app_data_dir.join("play").join("replacements.json"),
            &*guard,
        )?;
        Ok(rules)
    }

    pub fn get_texthooker_settings(&self) -> TexthookerSettingsSnapshot {
        self.inner
            .texthooker_settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn save_texthooker_settings(
        &self,
        mut settings: TexthookerSettingsSnapshot,
    ) -> Result<TexthookerSettingsSnapshot, DbError> {
        settings.defaults.line_delay_ms = settings.defaults.line_delay_ms.clamp(50, 1200);
        settings.defaults.background_opacity =
            settings.defaults.background_opacity.clamp(0.4, 1.0);
        if settings.defaults.card_look == CardLook::Transparent {
            settings.defaults.auto_align = true;
        }
        for entry in settings.per_game.values_mut() {
            entry.card_rect_norm = entry.card_rect_norm.map(|r| r.clamped());
        }
        let prev_settings = {
            let mut guard = self
                .inner
                .texthooker_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = guard.clone();
            *guard = settings.clone();
            prev
        };
        save_json_atomic(
            &self
                .inner
                .app_data_dir
                .join("play")
                .join("texthooker_settings.json"),
            &settings,
        )?;

        // Live-update active session revision delay, OCR-other-text flags, and overlay card appearance
        let saved_overlay_cfg = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.revision_window = RevisionWindow::new(u64::from(settings.defaults.line_delay_ms));
            rt.ocr_other_text = settings.defaults.ocr_other_text;
            rt.auto_ocr_other_text = settings.defaults.auto_ocr_other_text;
            rt.overlay_config.apply_patch(UpdateOverlayConfigInput {
                show_card: Some(settings.defaults.show_card),
                card_look: Some(settings.defaults.card_look),
                auto_align: Some(settings.defaults.auto_align),
                opacity: Some(settings.defaults.background_opacity),
                separate_speaker_names: Some(settings.defaults.separate_speaker_names),
                ..Default::default()
            });
            if let Some(app_key) = rt.active_app_key.clone() {
                let prev_rect = prev_settings
                    .per_game
                    .get(&app_key)
                    .and_then(|g| g.card_rect_norm);
                let next_rect = settings
                    .per_game
                    .get(&app_key)
                    .and_then(|g| g.card_rect_norm);
                if prev_rect.is_some() && next_rect.is_none() {
                    rt.overlay_config.card_rect_norm = OverlayConfig::default().card_rect_norm;
                    rt.overlay_config.auto_align = true;
                } else if let Some(rect) = next_rect {
                    rt.overlay_config.card_rect_norm = rect.clamped();
                    if rt.overlay_config.card_look != CardLook::Transparent {
                        rt.overlay_config.auto_align = false;
                    }
                }
            }
            if should_skip_auto_align(rt.engine, rt.overlay_config.show_card) {
                rt.aligned_spans.clear();
            } else if !rt.ocr_lines.is_empty() {
                let hook_text = rt
                    .recent_lines
                    .back()
                    .map(|l| l.text.as_str())
                    .unwrap_or("");
                let sep = rt.overlay_config.separate_speaker_names;
                let lines = rt.ocr_lines.clone();
                rt.aligned_spans = align_hook_to_ocr_boxes_with_options(hook_text, &lines, sep);
            }
            rt.overlay_config.clone()
        };
        let _ = save_json_atomic(
            &self
                .inner
                .app_data_dir
                .join("play")
                .join("overlay_config.json"),
            &saved_overlay_cfg,
        );
        self.cancel_auto_ocr_if_disabled();
        self.broadcast_overlay();
        Ok(settings)
    }

    pub fn get_ocr_overview(&self) -> OcrOverviewSnapshot {
        let engines = list_ocr_engines(&self.inner.ocr_ctx);
        let settings = self
            .inner
            .ocr_settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let watcher = resolve_auto_ocr_watcher_label(&settings, &engines);
        let mut auto_status = self
            .inner
            .ocr_auto_status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        auto_status.watcher_name = watcher;
        OcrOverviewSnapshot {
            engines,
            settings,
            auto_status,
        }
    }

    pub fn save_ocr_settings(
        &self,
        mut settings: OcrSettings,
    ) -> Result<OcrOverviewSnapshot, DbError> {
        settings.normalize();
        {
            let mut guard = self
                .inner
                .ocr_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *guard = settings.clone();
        }
        save_json_atomic(
            &self.inner.app_data_dir.join("play").join("ocr_settings.json"),
            &settings,
        )?;
        if let Ok(mut cache) = self.inner.ocr_last_cache.lock() {
            cache.clear();
        }
        if let Some(watcher) = settings.active_engine.watcher_key() {
            if let Ok(mut obs) = self.inner.ocr_observers.lock() {
                obs.select(watcher);
            }
        }
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_engine = Some(settings.active_engine);
        }
        self.broadcast_overlay();
        Ok(self.get_ocr_overview())
    }

    pub fn set_source_crop(
        &self,
        source_key: &str,
        crop: Option<NormalizedRect>,
    ) -> Result<OcrOverviewSnapshot, DbError> {
        let key = source_key.trim().to_string();
        if key.is_empty() {
            return Err(DbError::Validation("sourceKey is required".into()));
        }
        let stored_crop = crop.map(|r| r.clamped()).filter(|rect| {
            !(rect.x <= 0.005
                && rect.y <= 0.005
                && rect.width >= 0.99
                && rect.height >= 0.99)
        });
        let updated = {
            let mut guard = self
                .inner
                .ocr_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(rect) = stored_crop {
                guard.per_source_crops.insert(key.clone(), rect);
            } else {
                guard.per_source_crops.remove(&key);
            }
            guard.clone()
        };
        save_json_atomic(
            &self.inner.app_data_dir.join("play").join("ocr_settings.json"),
            &updated,
        )?;
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_region_norm = stored_crop;
            rt.ocr_crop_norm = stored_crop;
        }
        if let Ok(mut cache) = self.inner.ocr_last_cache.lock() {
            cache.clear();
        }
        self.broadcast_snapshot();
        self.broadcast_overlay();
        Ok(self.get_ocr_overview())
    }

    fn resolve_source_app_name(&self, source_id: &str) -> Option<String> {
        self.list_capture_sources()
            .into_iter()
            .find(|s| s.id == source_id)
            .and_then(|s| s.app_name)
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
    }

    fn resolve_crop_for_source(
        &self,
        settings: &OcrSettings,
        source_id: &str,
        cached_app_name: Option<&str>,
    ) -> Option<NormalizedRect> {
        if let Some(rect) = lookup_source_crop(&settings.per_source_crops, source_id, cached_app_name)
        {
            return Some(rect);
        }
        if cached_app_name.is_none() && !settings.per_source_crops.is_empty() {
            let app_name = self.resolve_source_app_name(source_id);
            return lookup_source_crop(
                &settings.per_source_crops,
                source_id,
                app_name.as_deref(),
            );
        }
        None
    }

    /// Runs the active OCR engine on an already-captured frame, attaches surface
    /// colors in crop-local frame space, translates boxes into full-frame pixel
    /// space when cropped, updates overlay state, and emits new lines.
    async fn run_ocr_on_captured_frame(
        &self,
        source_id: &str,
        captured: CaptureFrame,
        crop: Option<NormalizedRect>,
        force: bool,
    ) -> Result<OcrScanResult, DbError> {
        let started = std::time::Instant::now();
        let settings = self
            .inner
            .ocr_settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let engine = settings.active_engine;
        let resolved_crop = crop.or_else(|| {
            let (fw, fh) = (captured.info.full_width, captured.info.full_height);
            let [cx, cy, cw, ch] = captured.info.crop_pixels;
            if fw > 0 && fh > 0 && (cx != 0 || cy != 0 || cw != fw || ch != fh) {
                Some(
                    NormalizedRect {
                        x: f64::from(cx) / f64::from(fw),
                        y: f64::from(cy) / f64::from(fh),
                        width: f64::from(cw) / f64::from(fw),
                        height: f64::from(ch) / f64::from(fh),
                    }
                    .clamped(),
                )
            } else {
                None
            }
        });

        let frame = captured.to_ocr_frame();
        let full_w = if captured.info.full_width > 0 {
            captured.info.full_width
        } else {
            frame.width
        };
        let full_h = if captured.info.full_height > 0 {
            captured.info.full_height
        } else {
            frame.height
        };
        let mut scan_guard = OcrScanningReset::arm(self);
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_scanning = true;
            rt.ocr_engine = Some(engine);
            rt.ocr_frame_width = Some(full_w);
            rt.ocr_frame_height = Some(full_h);
            rt.ocr_crop_norm = resolved_crop;
        }
        self.broadcast_overlay();

        if force {
            if let Ok(mut cache) = self.inner.ocr_last_cache.lock() {
                cache.clear();
            }
        } else if let Ok(cache) = self.inner.ocr_last_cache.lock() {
            // Only reuse cached OCR on an exact pixel-hash + crop_pixels match. Matching on
            // coarse 9x8 dHash distance <= 1 falsely suppresses short dialogue
            // changes inside a static dialogue box.
            if let Some(entry) = cache.iter().rev().find(|e| {
                e.pixel_hash == frame.pixel_hash && e.crop_pixels == captured.info.crop_pixels
            }) {
                let cached_lines = entry.observation.lines.clone();
                let cached_blocks = entry.observation.blocks.clone();
                drop(cache);
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    rt.ocr_scanning = false;
                    rt.ocr_engine = Some(engine);
                    rt.ocr_frame_width = Some(full_w);
                    rt.ocr_frame_height = Some(full_h);
                    rt.ocr_crop_norm = resolved_crop;
                    rt.ocr_lines = cached_lines.clone();
                    rt.ocr_blocks = cached_blocks.clone();
                    if cached_lines.is_empty()
                        || should_skip_auto_align(rt.engine, rt.overlay_config.show_card)
                    {
                        rt.aligned_spans.clear();
                    } else {
                        let hook_text = rt
                            .recent_lines
                            .back()
                            .map(|l| l.text.as_str())
                            .unwrap_or("");
                        let sep = rt.overlay_config.separate_speaker_names;
                        rt.aligned_spans =
                            align_hook_to_ocr_boxes_with_options(hook_text, &cached_lines, sep);
                    }
                }
                scan_guard.disarm();
                self.broadcast_overlay();
                return Ok(OcrScanResult {
                    engine,
                    lines: cached_lines,
                    blocks: cached_blocks,
                    emitted_line: None,
                    cached: true,
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                });
            }
        }

        let raw_lines = run_ocr_engine(
            Arc::clone(&self.inner.ocr_ctx),
            engine,
            frame.clone(),
            source_id.to_string(),
        )
        .await
        .map_err(DbError::Validation)?;

        let (lines, blocks, emitted_line) = self
            .finalize_captured_ocr_lines(
                &captured,
                &frame,
                engine,
                resolved_crop,
                &settings,
                raw_lines,
            )
            .await?;
        scan_guard.disarm();
        self.broadcast_overlay();

        let now_ms = chrono::Utc::now().timestamp_millis();
        if let Ok(mut st) = self.inner.ocr_auto_status.lock() {
            st.last_scan_ms = Some(now_ms);
            st.last_error = None;
            st.consecutive_errors = 0;
            st.last_activity = Some(if emitted_line.is_some() {
                format!("Scanned {} line(s) via {}", lines.len(), engine.display_name())
            } else if lines.is_empty() {
                format!("No text found ({})", engine.display_name())
            } else {
                format!("Unchanged ({})", engine.display_name())
            });
        }

        Ok(OcrScanResult {
            engine,
            lines,
            blocks,
            emitted_line,
            cached: false,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    async fn finalize_captured_ocr_lines(
        &self,
        captured: &CaptureFrame,
        frame: &super::capture_bridge::CapturedFrame,
        engine: OcrEngineId,
        resolved_crop: Option<NormalizedRect>,
        settings: &OcrSettings,
        mut raw_lines: Vec<OcrLine>,
    ) -> Result<(Vec<OcrLine>, Vec<OcrBlock>, Option<PlayLineEvent>), DbError> {
        if raw_lines.iter().any(|l| l.surface.is_none()) {
            attach_surfaces_to_lines(&mut raw_lines, frame);
        }
        let mut lines = if settings.filter_furigana {
            filter_furigana_lines(raw_lines, settings.furigana_strength)
        } else {
            raw_lines
        };
        let mut blocks = group_ocr_lines_into_blocks(&lines);
        attach_surfaces_to_blocks(&mut blocks, frame);

        let full_w = if captured.info.full_width > 0 {
            captured.info.full_width
        } else {
            frame.width
        };
        let full_h = if captured.info.full_height > 0 {
            captured.info.full_height
        } else {
            frame.height
        };
        let (crop_ox, crop_oy) = (
            f64::from(captured.info.crop_pixels[0]),
            f64::from(captured.info.crop_pixels[1]),
        );
        if crop_ox != 0.0 || crop_oy != 0.0 {
            for line in &mut lines {
                line.x += crop_ox;
                line.y += crop_oy;
            }
            for block in &mut blocks {
                block.bbox = [
                    block.bbox[0] + crop_ox,
                    block.bbox[1] + crop_oy,
                    block.bbox[2] + crop_ox,
                    block.bbox[3] + crop_oy,
                ];
                for line in &mut block.lines {
                    line.x += crop_ox;
                    line.y += crop_oy;
                }
            }
        }

        if let Ok(mut cache) = self.inner.ocr_last_cache.lock() {
            if cache.len() >= 8 {
                cache.pop_front();
            }
            cache.push_back(OcrCacheEntry {
                pixel_hash: frame.pixel_hash,
                crop_pixels: captured.info.crop_pixels,
                observation: OcrObservation {
                    engine: engine.display_name().to_string(),
                    lines: lines.clone(),
                    blocks: blocks.clone(),
                    cached: false,
                    observed_at_ms: frame.captured_at_ms,
                },
            });
        }

        let emitted_line = if !lines.is_empty() {
            self.ingest_ocr_observation(lines.clone()).await?
        } else {
            None
        };

        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_scanning = false;
            rt.ocr_engine = Some(engine);
            rt.ocr_frame_width = Some(full_w);
            rt.ocr_frame_height = Some(full_h);
            rt.ocr_crop_norm = resolved_crop;
            rt.ocr_lines = lines.clone();
            rt.ocr_blocks = blocks.clone();
            if lines.is_empty()
                || should_skip_auto_align(rt.engine, rt.overlay_config.show_card)
            {
                rt.aligned_spans.clear();
            } else {
                let hook_text = rt
                    .recent_lines
                    .back()
                    .map(|l| l.text.as_str())
                    .unwrap_or("");
                let sep = rt.overlay_config.separate_speaker_names;
                rt.aligned_spans = align_hook_to_ocr_boxes_with_options(hook_text, &lines, sep);
            }
        }

        Ok((lines, blocks, emitted_line))
    }

    /// Captures the chosen window/display (cropped to the source's saved OCR region
    /// if configured), runs the active OCR engine, applies furigana/small-text
    /// filtering, updates overlay alignment, and emits new lines to the Reading Log.
    pub async fn scan_ocr_once(
        &self,
        source_id: &str,
        force: bool,
    ) -> Result<OcrScanResult, DbError> {
        let source_id_owned = source_id.trim().to_string();
        if source_id_owned.is_empty() {
            return Err(DbError::Validation(
                "Choose a capture source before scanning.".into(),
            ));
        }

        let settings = self
            .inner
            .ocr_settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let crop = self.resolve_crop_for_source(&settings, &source_id_owned, None);
        let binarize = settings.binarize;

        let mut scan_guard = OcrScanningReset::arm(self);
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_scanning = true;
            rt.ocr_engine = Some(settings.active_engine);
            rt.ocr_crop_norm = crop;
        }
        self.broadcast_overlay();

        let capture_req = CaptureRequest {
            source_id: source_id_owned.clone(),
            crop,
            binarize,
        };
        let inner_clone = self.inner.clone();
        let captured = tokio::task::spawn_blocking(move || {
            inner_clone
                .capture
                .capture_frame(&capture_req)
                .map_err(|e| DbError::Validation(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Validation(format!("Capture worker failed: {e}")))??;

        // Disarm outer capture guard; run_ocr_on_captured_frame owns its own reset guard.
        scan_guard.disarm();
        self.run_ocr_on_captured_frame(&source_id_owned, captured, crop, force)
            .await
    }

    /// Pauses or resumes the Auto-OCR background loop while the user hovers an
    /// overlay box or interacts with the dictionary popup, without clearing state
    /// or incrementing consecutive errors.
    pub fn set_auto_ocr_hover_paused(&self, paused: bool) {
        let was_paused = self.inner.ocr_hover_paused.swap(paused, Ordering::SeqCst);
        if was_paused && !paused {
            self.inner.ocr_hover_notify.notify_waiters();
        }
    }

    pub fn is_auto_ocr_hover_paused(&self) -> bool {
        self.inner.ocr_hover_paused.load(Ordering::SeqCst)
    }

    fn should_disable_background_auto_ocr_now(&self) -> bool {
        let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
        should_disable_background_auto_ocr(
            rt.engine,
            rt.overlay_config.show_card,
            rt.ocr_other_text,
            rt.auto_ocr_other_text,
        )
    }

    /// Cancels any running background Auto-OCR loop when `show_card == Never`
    /// in non-OCR mode and `ocr_other_text && auto_ocr_other_text` is not active.
    fn cancel_auto_ocr_if_disabled(&self) {
        if !self.should_disable_background_auto_ocr_now() {
            return;
        }
        let cancelled = {
            let mut cancel_guard = self
                .inner
                .ocr_auto_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(flag) = cancel_guard.take() {
                flag.store(true, Ordering::SeqCst);
                true
            } else {
                false
            }
        };
        self.inner.ocr_hover_notify.notify_waiters();
        let was_enabled = {
            let mut st = self
                .inner
                .ocr_auto_status
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = st.enabled;
            if prev || cancelled {
                st.enabled = false;
                st.state = "idle".into();
                st.consecutive_errors = 0;
                st.last_activity = Some("Auto-Align OCR paused (Show card: Never)".into());
            }
            prev
        };
        if cancelled || was_enabled {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.ocr_scanning = false;
        }
    }

    /// Turns Kimochi-style **Auto OCR** on or off for `source_id`.
    /// Watches the cropped region with adaptive polling, waits for `settle_readings`
    /// consistent frames (up to `max_wait_ms`), respects `min_interval_ms`, and
    /// auto-pauses after 5 consecutive errors.
    pub fn set_auto_ocr_enabled(
        &self,
        enabled: bool,
        source_id: Option<String>,
    ) -> OcrAutoStatus {
        // Cancel any previously running watcher loop first.
        {
            let mut cancel_guard = self
                .inner
                .ocr_auto_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(flag) = cancel_guard.take() {
                flag.store(true, Ordering::SeqCst);
            }
        }
        self.inner.ocr_hover_notify.notify_waiters();

        let engines = list_ocr_engines(&self.inner.ocr_ctx);
        let settings = self
            .inner
            .ocr_settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let watcher_name = resolve_auto_ocr_watcher_label(&settings, &engines);

        let target_source = source_id.and_then(|s| {
            let trimmed = s.trim().to_string();
            (!trimmed.is_empty()).then_some(trimmed)
        });

        let battery_disabled = enabled && self.should_disable_background_auto_ocr_now();

        if !enabled || target_source.is_none() || battery_disabled {
            self.inner.ocr_hover_paused.store(false, Ordering::SeqCst);
            let snap = {
                let mut st = self
                    .inner
                    .ocr_auto_status
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                st.enabled = false;
                st.state = "idle".into();
                st.source_id = target_source;
                st.watcher_name = watcher_name;
                st.consecutive_errors = 0;
                st.last_activity = Some(if battery_disabled {
                    "Auto-Align OCR skipped (Show card: Never)".into()
                } else {
                    "Auto OCR off".into()
                });
                st.clone()
            };
            {
                let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if rt.ocr_scanning {
                    rt.ocr_scanning = false;
                }
            }
            self.broadcast_overlay();
            return snap;
        }

        let source_id_str = target_source.clone().unwrap();
        let initial_app_name = self.resolve_source_app_name(&source_id_str);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut cancel_guard = self
                .inner
                .ocr_auto_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *cancel_guard = Some(Arc::clone(&cancel_flag));
        }
        let status_snap = {
            let mut st = self
                .inner
                .ocr_auto_status
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.enabled = true;
            st.state = "watching".into();
            st.source_id = Some(source_id_str.clone());
            st.watcher_name = watcher_name;
            st.consecutive_errors = 0;
            st.last_error = None;
            st.last_activity = Some("Auto OCR watching".into());
            st.clone()
        };

        let ctrl = self.clone();
        tokio::spawn(async move {
            let mut source_app_name = initial_app_name;
            let mut last_crop: Option<NormalizedRect> = None;
            let mut last_scanned: Option<FrameSignature> = None;
            let mut candidate: Option<FrameSignature> = None;
            let mut stable_count: u8 = 0;
            let mut change_started_at: Option<std::time::Instant> = None;
            let mut last_ocr_at: Option<std::time::Instant> = None;
            let mut consecutive_errors: u32 = 0;

            while !cancel_flag.load(Ordering::Relaxed) {
                if ctrl.should_disable_background_auto_ocr_now() {
                    if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                        st.enabled = false;
                        st.state = "idle".into();
                        st.last_activity =
                            Some("Auto-Align OCR paused (Show card: Never)".into());
                    }
                    break;
                }
                if ctrl.inner.ocr_hover_paused.load(Ordering::SeqCst) {
                    let notified = ctrl.inner.ocr_hover_notify.notified();
                    if ctrl.inner.ocr_hover_paused.load(Ordering::SeqCst) {
                        tokio::select! {
                            _ = notified => {}
                            _ = tokio::time::sleep(std::time::Duration::from_millis(150)) => {}
                        }
                    }
                    continue;
                }

                let cfg = ctrl
                    .inner
                    .ocr_settings
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if source_app_name.is_none() && !cfg.per_source_crops.is_empty() {
                    source_app_name = ctrl.resolve_source_app_name(&source_id_str);
                }
                let crop = lookup_source_crop(
                    &cfg.per_source_crops,
                    &source_id_str,
                    source_app_name.as_deref(),
                );
                if crop != last_crop {
                    last_crop = crop;
                    last_scanned = None;
                    candidate = None;
                    stable_count = 0;
                    change_started_at = None;
                }
                let req = CaptureRequest {
                    source_id: source_id_str.clone(),
                    crop,
                    binarize: cfg.binarize,
                };
                let inner_c = ctrl.inner.clone();
                let cap_res = tokio::task::spawn_blocking(move || inner_c.capture.capture_frame(&req))
                    .await
                    .map_err(|e| e.to_string())
                    .and_then(|r| r.map_err(|e| e.to_string()));

                if ctrl.inner.ocr_hover_paused.load(Ordering::SeqCst) {
                    continue;
                }

                let mut idle_frame = true;
                match cap_res {
                    Ok(frame) => {
                        let differs_from_last_scan = last_scanned
                            .as_ref()
                            .map(|prev| frames_meaningfully_differ(prev, &frame))
                            .unwrap_or(true);

                        if differs_from_last_scan {
                            idle_frame = false;
                            let same_as_candidate = candidate
                                .as_ref()
                                .map(|cand| !frames_meaningfully_differ(cand, &frame))
                                .unwrap_or(false);
                            if same_as_candidate {
                                stable_count = stable_count.saturating_add(1);
                            } else {
                                candidate = Some(FrameSignature::from_frame(&frame));
                                stable_count = 1;
                                change_started_at = Some(std::time::Instant::now());
                            }

                            let waited_long_enough = change_started_at
                                .is_some_and(|t| t.elapsed().as_millis() >= u128::from(cfg.max_wait_ms));
                            let settled = stable_count >= cfg.settle_readings || waited_long_enough;
                            let interval_ok = last_ocr_at
                                .map(|t| t.elapsed().as_millis() >= u128::from(cfg.min_interval_ms))
                                .unwrap_or(true);

                            if settled && interval_ok {
                                if ctrl.inner.ocr_hover_paused.load(Ordering::SeqCst) {
                                    continue;
                                }
                                if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                                    st.state = "scanning".into();
                                }
                                let scanned_sig = FrameSignature::from_frame(&frame);
                                match ctrl
                                    .run_ocr_on_captured_frame(&source_id_str, frame, crop, false)
                                    .await
                                {
                                    Ok(_) => {
                                        last_scanned = Some(scanned_sig);
                                        candidate = None;
                                        stable_count = 0;
                                        change_started_at = None;
                                        last_ocr_at = Some(std::time::Instant::now());
                                        consecutive_errors = 0;
                                        if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                                            st.state = "watching".into();
                                        }
                                    }
                                    Err(err) => {
                                        consecutive_errors += 1;
                                        last_ocr_at = Some(std::time::Instant::now());
                                        if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                                            st.consecutive_errors = consecutive_errors;
                                            st.last_error = Some(err.to_string());
                                            if consecutive_errors >= 5 {
                                                st.enabled = false;
                                                st.state = "paused_error".into();
                                                st.last_activity = Some(
                                                    "Auto OCR paused after repeated errors".into(),
                                                );
                                                break;
                                            }
                                            st.state = "watching".into();
                                        }
                                    }
                                }
                            } else if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                                st.state = "settling".into();
                            }
                        } else {
                            candidate = None;
                            stable_count = 0;
                            change_started_at = None;
                            if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                                if st.state != "watching" {
                                    st.state = "watching".into();
                                }
                            }
                        }
                    }
                    Err(err) => {
                        consecutive_errors += 1;
                        if let Ok(mut st) = ctrl.inner.ocr_auto_status.lock() {
                            st.consecutive_errors = consecutive_errors;
                            st.last_error = Some(err);
                            if consecutive_errors >= 5 {
                                st.enabled = false;
                                st.state = "paused_error".into();
                                st.last_activity =
                                    Some("Auto OCR paused after capture errors".into());
                                break;
                            }
                        }
                    }
                }

                let sleep_ms = if cfg.adaptive_polling {
                    if idle_frame {
                        (cfg.base_poll_ms * 2).min(2000)
                    } else {
                        (cfg.base_poll_ms / 2).max(200)
                    }
                } else {
                    cfg.base_poll_ms
                };
                tokio::time::sleep(std::time::Duration::from_millis(u64::from(sleep_ms))).await;
            }
        });

        status_snap
    }

    pub fn search_agent_scripts(
        &self,
        query: Option<&str>,
        process_hint: Option<&str>,
        limit: usize,
    ) -> Vec<AgentScriptEntry> {
        search_agent_scripts(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            query,
            process_hint,
            limit,
        )
    }

    fn resolve_session_app_key(
        &self,
        capture_source_id: Option<&str>,
        profile: Option<&GameLaunchProfile>,
        work_uid: Option<&str>,
    ) -> Option<String> {
        let exe_key = profile
            .map(|p| p.exe_path.trim())
            .filter(|p| !p.is_empty())
            .and_then(|p| p.rsplit(['\\', '/']).next())
            .map(|b| b.trim().to_ascii_lowercase())
            .filter(|b| !b.is_empty());

        if let Some(sid) = capture_source_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(src) = self.list_capture_sources().into_iter().find(|s| s.id == sid) {
                if src.kind == CaptureSourceKind::Window {
                    if let Some(app_key) = src
                        .app_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|a| !a.is_empty())
                        .and_then(|a| a.rsplit(['\\', '/']).next())
                        .map(|b| b.trim().to_ascii_lowercase())
                        .filter(|b| !b.is_empty())
                    {
                        return Some(app_key);
                    }
                }
            }
            if let Some(key) = exe_key {
                return Some(key);
            }
            return Some(sid.to_ascii_lowercase());
        }

        if let Some(key) = exe_key {
            return Some(key);
        }

        work_uid
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(str::to_string)
    }

    /// Starts a text-hook session (`LunaHook`, `Agent`, `Ocr`, `Websocket`, or `Clipboard`).
    pub async fn start_hook_session(
        &self,
        input: StartPlayHookInput,
    ) -> Result<PlaySessionSnapshot, DbError> {
        // Stop any existing session first cleanly.
        let _ = self.stop_hook_session().await;

        let profile = input.work_uid.as_deref().and_then(|uid| {
            self.inner
                .profiles
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(uid)
                .cloned()
        });

        let work_title = if let Some(uid) = input.work_uid.clone() {
            self.inner
                .db
                .read(move |conn| {
                    conn.query_row(
                        "SELECT title FROM works WHERE uid = ?1",
                        params![uid],
                        |row| row.get::<_, String>(0),
                    )
                    .map(Some)
                    .or(Ok(None))
                })
                .await
                .unwrap_or(None)
        } else {
            None
        };

        let engine = input
            .engine
            .or_else(|| profile.as_ref().map(|p| p.preferred_engine))
            .unwrap_or(HookEngineKind::Luna);
        let revision_ms = input
            .revision_window_ms
            .or_else(|| profile.as_ref().map(|p| p.revision_window_ms))
            .unwrap_or(250);
        let codepage = input
            .codepage
            .or_else(|| profile.as_ref().map(|p| p.codepage))
            .unwrap_or(932);
        let ocr_region_norm = input
            .ocr_region_norm
            .or_else(|| profile.as_ref().and_then(|p| p.ocr_region_norm))
            .map(|r| r.clamped())
            .or_else(|| {
                if engine == HookEngineKind::Ocr {
                    Some(NormalizedRect::default_vn_dialogue())
                } else {
                    None
                }
            });
        let ocr_binarize = input
            .ocr_binarize
            .or_else(|| profile.as_ref().map(|p| p.ocr_binarize))
            .unwrap_or(false);

        let active_app_key = self.resolve_session_app_key(
            input.capture_source_id.as_deref(),
            profile.as_ref(),
            input.work_uid.as_deref(),
        );
        let (per_game_card_rect, default_auto_align, ocr_other_text, auto_ocr_other_text) = {
            let ts = self
                .inner
                .texthooker_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rect = active_app_key
                .as_deref()
                .and_then(|k| ts.per_game.get(k))
                .and_then(|g| g.card_rect_norm);
            (
                rect,
                ts.defaults.auto_align,
                ts.defaults.ocr_other_text,
                ts.defaults.auto_ocr_other_text,
            )
        };

        let generation = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.generation = rt.generation.wrapping_add(1).max(1);
            rt.phase = PlaySessionPhase::Starting;
            rt.work_uid = input.work_uid.clone();
            rt.work_title = work_title;
            rt.active_app_key = active_app_key;
            rt.engine = Some(engine);
            rt.pid = input.pid;
            rt.selected_thread_key = None;
            rt.threads.clear();
            rt.thread_last_box.clear();
            rt.recent_lines.clear();
            rt.preloaded_modules.clear();
            rt.last_error = None;
            rt.revision_window = RevisionWindow::new(u64::from(revision_ms));
            rt.selected_distinct_lines = 0;
            rt.signature_auto_saved = false;
            rt.capture_source_id = input.capture_source_id.clone();
            rt.ocr_region_norm = ocr_region_norm;
            rt.ocr_crop_norm = ocr_region_norm;
            rt.ocr_binarize = ocr_binarize;
            rt.ocr_other_text = ocr_other_text;
            rt.auto_ocr_other_text = auto_ocr_other_text;
            if let Some(rect) = per_game_card_rect {
                rt.overlay_config.card_rect_norm = rect.clamped();
                if rt.overlay_config.card_look != CardLook::Transparent {
                    rt.overlay_config.auto_align = false;
                }
            } else {
                rt.overlay_config.card_rect_norm = OverlayConfig::default().card_rect_norm;
                rt.overlay_config.auto_align = if rt.overlay_config.card_look == CardLook::Transparent
                {
                    true
                } else {
                    default_auto_align
                };
            }
            rt.aligned_spans.clear();
            rt.ocr_lines.clear();
            rt.ocr_blocks.clear();
            rt.ocr_scanning = false;
            rt.ocr_frame_width = None;
            rt.ocr_frame_height = None;
            rt.witness = WitnessTracker::default();
            rt.auto_pick_note = None;
            rt.status_message = Some(format!("Starting {:?} hook session…", engine));
            rt.generation
        };
        self.cancel_auto_ocr_if_disabled();
        self.broadcast_snapshot();
        self.broadcast_overlay();

        if let Some(uid) = input.work_uid.as_deref() {
            let mut guard = self
                .inner
                .profiles
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(p) = guard.get_mut(uid) {
                p.last_played_at_ms = Some(chrono::Utc::now().timestamp_millis());
                let _ = save_profiles(&self.inner.app_data_dir, &guard);
            }
        }

        match engine {
            HookEngineKind::Luna => {
                let pid = input.pid.ok_or_else(|| {
                    DbError::Validation("Select a running game PID to attach LunaHook.".into())
                })?;
                let Some((luna_dir, _)) = resolve_active_package_dir(
                    &self.inner.app_data_dir,
                    &self.inner.resource_dirs,
                    EnginePackageId::LunaHook,
                ) else {
                    self.mark_session_error(
                        generation,
                        "LunaHook was not found in built-in resources or user overrides.",
                    );
                    return Err(DbError::Validation(
                        "LunaHook is not available. Reinstall or check Engine Manager.".into(),
                    ));
                };
                let helper =
                    locate_hook_helper(&self.inner.app_data_dir, &self.inner.resource_dirs)
                        .ok_or_else(|| {
                            let msg = "kimochi-hookd-x64.exe was not found beside Kyaru. Build or place it in <app_data>/texthook/helper/.";
                            self.mark_session_error(generation, msg);
                            DbError::Validation(msg.into())
                        })?;

                let mut cmd =
                    self.build_luna_helper_command(pid, &helper, &luna_dir, revision_ms, codepage)?;
                let mut child = cmd.spawn().map_err(|e| {
                    let msg = format!("Failed launching hook helper: {e}");
                    self.mark_session_error(generation, &msg);
                    DbError::Validation(msg)
                })?;

                let stdout = child.stdout.take();
                let mut stdin = child.stdin.take();
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();
                if let Some(mut child_stdin) = stdin.take() {
                    tokio::spawn(async move {
                        while let Some(line) = rx.recv().await {
                            if child_stdin.write_all(line.as_bytes()).await.is_err() {
                                break;
                            }
                            if child_stdin.write_all(b"\n").await.is_err() {
                                break;
                            }
                            let _ = child_stdin.flush().await;
                        }
                    });
                }
                let bits = input.bits.unwrap_or(64);
                let _ = tx.send(
                    serde_json::json!({
                        "cmd": "attach",
                        "pid": pid,
                        "bits": bits,
                        "pcHooks": "auto",
                    })
                    .to_string(),
                );
                if let Some(hcode) = input
                    .manual_hcode
                    .or_else(|| profile.and_then(|p| p.manual_hcode))
                {
                    if !hcode.trim().is_empty() {
                        let _ = tx.send(
                            serde_json::json!({
                                "cmd": "insert",
                                "pid": pid,
                                "code": hcode.trim(),
                            })
                            .to_string(),
                        );
                    }
                }

                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.generation == generation {
                        rt.helper_stdin_tx = Some(tx);
                        rt.child = Some(child);
                        rt.phase = PlaySessionPhase::Attached;
                        rt.status_message = Some(format!("Attached LunaHook to PID {pid}"));
                    }
                }
                if let Some(out) = stdout {
                    let ctrl = self.clone();
                    tokio::spawn(async move {
                        ctrl.read_helper_stdout(generation, out).await;
                    });
                }
                self.broadcast_snapshot();
                Ok(self.session_snapshot())
            }
            HookEngineKind::Agent => {
                let pid = input.pid.ok_or_else(|| {
                    DbError::Validation("Select a running game or emulator PID for Agent.".into())
                })?;
                let script_path_str = input
                    .agent_script_path
                    .or_else(|| profile.and_then(|p| p.agent_script_path))
                    .ok_or_else(|| {
                        DbError::Validation("Select an Agent (.js) script first.".into())
                    })?;
                let script_path = PathBuf::from(&script_path_str);
                let bundled = compose_frida_bundle(&script_path).map_err(|msg| {
                    self.mark_session_error(generation, &msg);
                    DbError::Validation(msg)
                })?;
                let bundle_file = self
                    .inner
                    .app_data_dir
                    .join("play")
                    .join(format!("agent-bundle-{generation}.js"));
                if let Some(parent) = bundle_file.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&bundle_file, bundled)?;

                let mut cmd = match self.build_agent_frida_command(pid, &bundle_file) {
                    Ok(c) => c,
                    Err(err) => {
                        self.mark_session_error(generation, &err.to_string());
                        return Err(err);
                    }
                };
                let mut child = cmd.spawn().map_err(|e| {
                    let msg = format!("Failed launching frida-inject: {e}");
                    self.mark_session_error(generation, &msg);
                    DbError::Validation(msg)
                })?;
                let stderr = child.stderr.take();
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.generation == generation {
                        rt.child = Some(child);
                        rt.phase = PlaySessionPhase::Attached;
                        rt.status_message = Some(format!(
                            "Agent attached to PID {pid} ({})",
                            script_path
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_default()
                        ));
                    }
                }
                if let Some(err_stream) = stderr {
                    let ctrl = self.clone();
                    tokio::spawn(async move {
                        ctrl.read_agent_stderr(generation, err_stream).await;
                    });
                }
                self.broadcast_snapshot();
                Ok(self.session_snapshot())
            }
            HookEngineKind::Ocr => {
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.generation == generation {
                        rt.phase = PlaySessionPhase::Attached;
                        rt.selected_thread_key = Some("ocr:dialogue".into());
                        rt.status_message = Some(match rt.capture_source_id.as_deref() {
                            Some(src) => format!("OCR Mode active on capture source {src}"),
                            None => "OCR Mode active — ready for game window frames".into(),
                        });
                    }
                }
                self.broadcast_snapshot();
                Ok(self.session_snapshot())
            }
            HookEngineKind::Websocket | HookEngineKind::Clipboard => {
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.generation == generation {
                        rt.phase = PlaySessionPhase::Attached;
                        rt.status_message = Some(match engine {
                            HookEngineKind::Websocket => format!(
                                "Listening for external WebSocket texthooker lines{}",
                                input
                                    .websocket_url
                                    .as_deref()
                                    .map(|u| format!(" ({u})"))
                                    .unwrap_or_default()
                            ),
                            HookEngineKind::Clipboard => {
                                "Listening for clipboard dialogue lines".into()
                            }
                            _ => String::new(),
                        });
                    }
                }
                self.broadcast_snapshot();
                Ok(self.session_snapshot())
            }
        }
    }

    fn build_agent_frida_command(
        &self,
        pid: u32,
        bundle_file: &std::path::Path,
    ) -> Result<tokio::process::Command, DbError> {
        #[cfg(target_os = "linux")]
        if let Ok(ctx) = super::wine::inspect_linux_wine_context(pid) {
            if let Some((frida_wine_dir, _)) = resolve_active_package_dir(
                &self.inner.app_data_dir,
                &self.inner.resource_dirs,
                EnginePackageId::FridaWine,
            ) {
                let frida_wine_exe = frida_wine_dir.join("frida-inject.exe");
                if frida_wine_exe.is_file() {
                    let cmdline_bytes =
                        std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
                    let first_arg = cmdline_bytes
                        .split(|&b| b == 0)
                        .next()
                        .map(|b| String::from_utf8_lossy(b).trim().to_string())
                        .unwrap_or_default();
                    let win_exe_name = first_arg
                        .rsplit(['\\', '/'])
                        .next()
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| {
                            list_running_game_processes()
                                .into_iter()
                                .find(|p| p.pid == pid)
                                .map(|p| p.name)
                        })
                        .ok_or_else(|| {
                            DbError::Validation(format!(
                                "Could not determine Windows executable name for Wine PID {pid}"
                            ))
                        })?;

                    let mut cmd = crate::fs_utils::silent_tokio_command(&ctx.wine_binary);
                    cmd.env_clear();
                    for (k, v) in &ctx.env {
                        cmd.env(k, v);
                    }
                    cmd.arg(unix_path_to_wine_z(&frida_wine_exe))
                        .arg("-n")
                        .arg(win_exe_name)
                        .arg("-s")
                        .arg(unix_path_to_wine_z(bundle_file))
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::piped());
                    return Ok(cmd);
                }
            }
        }

        let Some((frida_dir, _)) = resolve_active_package_dir(
            &self.inner.app_data_dir,
            &self.inner.resource_dirs,
            EnginePackageId::FridaNative,
        ) else {
            return Err(DbError::Validation(
                "Frida native runtime is not available. Reinstall or check Engine Manager.".into(),
            ));
        };
        let frida_bin = if cfg!(windows) {
            frida_dir.join("frida-inject.exe")
        } else {
            frida_dir.join("frida-inject")
        };
        if !frida_bin.is_file() {
            return Err(DbError::Validation(
                "Frida native binary (`frida-inject`) is missing.".into(),
            ));
        }

        let mut cmd = crate::fs_utils::silent_tokio_command(&frida_bin);
        cmd.args(["-p", &pid.to_string(), "-s"])
            .arg(bundle_file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        Ok(cmd)
    }

    fn build_luna_helper_command(
        &self,
        pid: u32,
        helper: &std::path::Path,
        luna_dir: &std::path::Path,
        flush_ms: u32,
        codepage: u32,
    ) -> Result<tokio::process::Command, DbError> {
        #[cfg(target_os = "linux")]
        {
            let ctx = super::wine::inspect_linux_wine_context(pid)
                .map_err(DbError::Validation)?;
            let mut cmd = crate::fs_utils::silent_tokio_command(&ctx.wine_binary);
            cmd.env_clear();
            for (k, v) in &ctx.env {
                cmd.env(k, v);
            }
            cmd.arg(unix_path_to_wine_z(helper))
                .arg("luna")
                .arg("--dir")
                .arg(unix_path_to_wine_z(luna_dir))
                .arg("--flush-ms")
                .arg(flush_ms.to_string())
                .arg("--codepage")
                .arg(codepage.to_string())
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            Ok(cmd)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = pid;
            let mut cmd = crate::fs_utils::silent_tokio_command(helper);
            cmd.arg("luna")
                .arg("--dir")
                .arg(luna_dir)
                .arg("--flush-ms")
                .arg(flush_ms.to_string())
                .arg("--codepage")
                .arg(codepage.to_string())
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            Ok(cmd)
        }
    }

    fn mark_session_error(&self, generation: u64, msg: &str) {
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.generation == generation {
                rt.phase = PlaySessionPhase::Error;
                rt.last_error = Some(msg.to_string());
            }
        }
        self.broadcast_snapshot();
    }

    async fn read_helper_stdout(&self, generation: u64, stdout: tokio::process::ChildStdout) {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            self.handle_helper_json_event(generation, &val).await;
        }
        // Flush any pending burst on exit.
        self.flush_pending_line(generation).await;
    }

    async fn read_agent_stderr(&self, generation: u64, stderr: tokio::process::ChildStderr) {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(idx) = line.find(AGENT_EVENT_PREFIX) else {
                continue;
            };
            let json_part = &line[idx + AGENT_EVENT_PREFIX.len()..];
            let Ok(val) = serde_json::from_str::<serde_json::Value>(json_part) else {
                continue;
            };
            let is_copy = val.get("cmd").and_then(|v| v.as_str()) == Some("copy")
                || val.get("event").and_then(|v| v.as_str()) == Some("text");
            if is_copy {
                if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                    let _ = self
                        .ingest_hook_thread_text(
                            generation,
                            "agent:main",
                            0,
                            "Agent",
                            "AGENT:script",
                            0,
                            0,
                            text,
                        )
                        .await;
                }
            }
        }
    }

    async fn handle_helper_json_event(&self, generation: u64, val: &serde_json::Value) {
        let event = val.get("event").and_then(|v| v.as_str()).unwrap_or("");
        match event {
            "preloaded_modules" => {
                let mods: Vec<String> = val
                    .get("modules")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                {
                    let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.generation == generation {
                        rt.preloaded_modules = mods;
                    }
                }
                self.broadcast_snapshot();
            }
            "thread" => {
                let key = val.get("key").and_then(|v| v.as_str()).unwrap_or("");
                if key.is_empty() {
                    return;
                }
                let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let name = val.get("name").and_then(|v| v.as_str()).unwrap_or("Hook");
                let hookcode = val.get("hookcode").and_then(|v| v.as_str()).unwrap_or("");
                let ctx_low16 = val.get("ctxLow16").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                let ctx2_low16 = val.get("ctx2Low16").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                self.register_thread(generation, key, pid, name, hookcode, ctx_low16, ctx2_low16);
            }
            "text" => {
                let key = val.get("key").and_then(|v| v.as_str()).unwrap_or("");
                let text = val.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                if !key.is_empty() && !text.is_empty() {
                    let _ = self
                        .ingest_hook_thread_text(generation, key, pid, "Hook", "", 0, 0, text)
                        .await;
                }
            }
            "error" => {
                let msg = val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Hook helper error");
                self.mark_session_error(generation, msg);
            }
            _ => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn register_thread(
        &self,
        generation: u64,
        key: &str,
        pid: u32,
        name: &str,
        hookcode: &str,
        ctx_low16: u16,
        ctx2_low16: u16,
    ) {
        let now = chrono::Utc::now().timestamp_millis();
        let saved_sig = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.work_uid.as_deref().and_then(|uid| {
                self.inner
                    .profiles
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(uid)
                    .and_then(|p| p.saved_hook_signature.clone())
            })
        };

        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.generation != generation {
                return;
            }
            rt.threads
                .entry(key.to_string())
                .or_insert_with(|| PlayHookThread {
                    key: key.to_string(),
                    pid,
                    name: name.to_string(),
                    hookcode: hookcode.to_string(),
                    ctx_low16,
                    ctx2_low16,
                    latest_text: String::new(),
                    sample_count: 0,
                    likely_noise: false,
                    has_japanese: false,
                    updated_at_ms: now,
                });
            // Auto-select if this thread matches the saved ASLR-invariant HookSignature.
            if rt.selected_thread_key.is_none() {
                if let Some(sig) = saved_sig {
                    if sig.hookcode == hookcode
                        && sig.ctx_low16 == ctx_low16
                        && sig.ctx2_low16 == ctx2_low16
                    {
                        rt.selected_thread_key = Some(key.to_string());
                        rt.status_message = Some(format!("Auto-selected saved hook: {name}"));
                    }
                }
            }
        }
        self.broadcast_snapshot();
    }

    pub fn select_thread(&self, thread_key: &str) -> Result<PlaySessionSnapshot, DbError> {
        let now = chrono::Utc::now().timestamp_millis();
        {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.threads.contains_key(thread_key) {
                return Err(DbError::NotFound(format!(
                    "Hook thread '{thread_key}' not found"
                )));
            }
            rt.selected_thread_key = Some(thread_key.to_string());
            rt.selected_distinct_lines = 0;
            rt.signature_auto_saved = false;
            rt.witness.reset_for_selection(now);
            rt.auto_pick_note = None;
        }
        self.broadcast_snapshot();
        Ok(self.session_snapshot())
    }

    /// Evaluates OCR-detected screen lines against all active hook threads to
    /// automatically pick or vouch for the true dialogue thread.
    pub fn auto_pick_thread_from_ocr(
        &self,
        lines: Vec<OcrLine>,
    ) -> Result<Option<ThreadPickResult>, DbError> {
        let blocks = group_ocr_lines_into_blocks(&lines);
        if blocks.is_empty() {
            return Ok(None);
        }
        let now = chrono::Utc::now().timestamp_millis();
        let picked = {
            let mut rt_guard = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let rt = &mut *rt_guard;
            let candidates: Vec<ThreadCandidate<'_>> = rt
                .threads
                .values()
                .filter(|t| !t.likely_noise && !t.latest_text.is_empty())
                .map(|t| ThreadCandidate {
                    key: t.key.as_str(),
                    name: t.name.as_str(),
                    hookcode: t.hookcode.as_str(),
                    text: t.latest_text.as_str(),
                    recent_burst: 0,
                    sample_count: t.sample_count,
                })
                .collect();
            let ranked = rank_candidates_against_blocks(&candidates, &blocks);
            if let Some(selected_key) = rt.selected_thread_key.clone() {
                let action = rt
                    .witness
                    .evaluate_witness(&selected_key, &candidates, &blocks, now);
                match action {
                    WitnessAction::SwitchThread(new_key) => {
                        rt.selected_thread_key = Some(new_key.clone());
                        rt.selected_distinct_lines = 0;
                        rt.signature_auto_saved = false;
                        rt.auto_pick_note =
                            Some(format!("OCR Witness switched to better thread ({new_key})"));
                        ranked.into_iter().find(|r| r.key == new_key)
                    }
                    WitnessAction::DropSelectedThread => {
                        rt.selected_thread_key = None;
                        rt.auto_pick_note = Some(
                            "OCR Witness dropped silent thread after 3 unsure reads".into(),
                        );
                        None
                    }
                    WitnessAction::None | WitnessAction::RequestWitnessRead => {
                        if rt.witness.vouched_at_ms == Some(now) {
                            rt.auto_pick_note = Some("OCR Witness vouched active thread".into());
                        }
                        ranked.into_iter().find(|r| r.key == selected_key)
                    }
                }
            } else if let Some(best) = ranked.into_iter().next() {
                rt.selected_thread_key = Some(best.key.clone());
                rt.selected_distinct_lines = 0;
                rt.signature_auto_saved = false;
                rt.witness.reset_for_selection(now);
                rt.witness.vouched_at_ms = Some(now);
                rt.auto_pick_note = Some(format!(
                    "Auto-picked thread {} ({} matched chars)",
                    best.key, best.matched_chars
                ));
                Some(best)
            } else {
                rt.auto_pick_note = Some("No hook thread matched the current OCR frame".into());
                None
            }
        };
        self.broadcast_snapshot();
        Ok(picked)
    }

    /// Ingests an OCR frame observation in OCR Mode, grouping detected lines
    /// into dialogue blocks and emitting the primary dialogue block as a line.
    pub async fn ingest_ocr_observation(
        &self,
        lines: Vec<OcrLine>,
    ) -> Result<Option<PlayLineEvent>, DbError> {
        let blocks = group_ocr_lines_into_blocks(&lines);
        let Some(primary) = blocks.first() else {
            return Ok(None);
        };
        let generation = self
            .inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation;
        self.ingest_hook_thread_text(
            generation,
            "ocr:dialogue",
            0,
            "Local OCR",
            "OCR:dialogue",
            0,
            0,
            &primary.text,
        )
        .await
    }

    pub fn insert_manual_hcode(&self, code: &str) -> Result<(), DbError> {
        let trimmed = code.trim();
        if trimmed.is_empty() {
            return Err(DbError::Validation("Hook code cannot be empty".into()));
        }
        let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let pid = rt
            .pid
            .ok_or_else(|| DbError::Validation("No attached PID for manual hook code".into()))?;
        let tx = rt
            .helper_stdin_tx
            .as_ref()
            .ok_or_else(|| DbError::Validation("Active engine does not accept H-codes".into()))?;
        tx.send(
            serde_json::json!({
                "cmd": "insert",
                "pid": pid,
                "code": trimmed,
            })
            .to_string(),
        )
        .map_err(|_| DbError::Validation("Hook helper channel closed".into()))?;
        Ok(())
    }

    /// Feeds text from an active hook thread (or external WebSocket/OCR/test source),
    /// updates thread previews, auto-saves the signature after 3 distinct lines,
    /// and emits telemetry into `TelemetryRuntime`.
    #[allow(clippy::too_many_arguments)]
    pub async fn ingest_hook_thread_text(
        &self,
        generation: u64,
        thread_key: &str,
        pid: u32,
        name: &str,
        hookcode: &str,
        ctx_low16: u16,
        ctx2_low16: u16,
        raw_text: &str,
    ) -> Result<Option<PlayLineEvent>, DbError> {
        let cleaning_opts = {
            let guard = self
                .inner
                .texthooker_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            TextCleaningOptions {
                repeated_characters: guard.defaults.repeated_characters,
                join_split_lines: guard.defaults.join_split_lines,
                remove_script_codes: guard.defaults.remove_script_codes,
                separate_speaker_names: guard.defaults.separate_speaker_names,
            }
        };
        let rules = self
            .inner
            .replacements
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let cleaned = apply_text_cleaning(raw_text, &cleaning_opts, &rules);
        if cleaned.is_empty() {
            return Ok(None);
        }
        let now = chrono::Utc::now().timestamp_millis();

        let (should_emit, work_uid, engine_source, auto_save_sig) = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if generation != 0 && rt.generation != generation {
                return Ok(None);
            }
            let prev_box = rt
                .thread_last_box
                .get(thread_key)
                .cloned()
                .unwrap_or_default();
            let delta = extract_cumulative_delta(&prev_box, &cleaned);
            rt.thread_last_box.insert(thread_key.to_string(), cleaned.clone());

            let entry = rt
                .threads
                .entry(thread_key.to_string())
                .or_insert_with(|| PlayHookThread {
                    key: thread_key.to_string(),
                    pid,
                    name: name.to_string(),
                    hookcode: hookcode.to_string(),
                    ctx_low16,
                    ctx2_low16,
                    latest_text: String::new(),
                    sample_count: 0,
                    likely_noise: false,
                    has_japanese: false,
                    updated_at_ms: now,
                });
            entry.sample_count += 1;
            entry.latest_text = delta.clone();
            entry.has_japanese = entry.has_japanese || contains_japanese(&delta);
            entry.likely_noise =
                is_likely_noise_thread(&entry.name, &delta, entry.sample_count.min(100) as usize)
                    && !entry.has_japanese;
            entry.updated_at_ms = now;

            // Auto-select single Agent/OCR/WebSocket/Clipboard stream (or standalone OCR scan)
            // if nothing is selected yet.
            let is_ocr_thread = thread_key == "ocr:dialogue";
            if rt.selected_thread_key.is_none()
                && (is_ocr_thread
                    || matches!(
                        rt.engine,
                        Some(
                            HookEngineKind::Agent
                                | HookEngineKind::Ocr
                                | HookEngineKind::Websocket
                                | HookEngineKind::Clipboard
                        )
                    ))
            {
                rt.selected_thread_key = Some(thread_key.to_string());
            }

            let is_selected = rt.selected_thread_key.as_deref() == Some(thread_key);
            if !is_selected {
                if rt.selected_thread_key.is_some()
                    && rt.engine != Some(HookEngineKind::Ocr)
                    && contains_japanese(&delta)
                    && rt.witness.note_rival_line(now) == WitnessAction::RequestWitnessRead
                {
                    rt.auto_pick_note =
                        Some("Rival thread active — OCR witness check ready".into());
                }
                (None, None, "kyaru:hook", None)
            } else {
                let mut ready = rt.revision_window.push(thread_key, &delta, now as u64);
                // Immediate flush for non-typewriter / external or single-shot lines when window is idle.
                if ready.is_none()
                    && (is_ocr_thread
                        || matches!(
                            rt.engine,
                            Some(
                                HookEngineKind::Agent
                                    | HookEngineKind::Ocr
                                    | HookEngineKind::Websocket
                                    | HookEngineKind::Clipboard
                            )
                        ))
                {
                    ready = rt.revision_window.flush();
                }

                let mut save_sig = None;
                if let Some((_, ref emitted_text)) = ready {
                    rt.witness.note_selected_line(emitted_text, now);
                    rt.selected_distinct_lines += 1;
                    if rt.selected_distinct_lines >= AUTO_SAVE_LINE_THRESHOLD
                        && !rt.signature_auto_saved
                    {
                        let sig_candidate = rt.threads.get(thread_key).and_then(|t| {
                            if t.hookcode.is_empty() || t.hookcode == "OCR:dialogue" {
                                None
                            } else {
                                Some(HookSignature {
                                    hookcode: t.hookcode.clone(),
                                    ctx_low16: t.ctx_low16,
                                    ctx2_low16: t.ctx2_low16,
                                })
                            }
                        });
                        if let Some(sig) = sig_candidate {
                            rt.signature_auto_saved = true;
                            save_sig = Some(sig);
                        }
                    }
                }
                let src = if is_ocr_thread {
                    "kyaru:ocr"
                } else {
                    match rt.engine {
                        Some(HookEngineKind::Agent) => "kyaru:agent",
                        Some(HookEngineKind::Ocr) => "kyaru:ocr",
                        Some(HookEngineKind::Websocket) => "kyaru:ws",
                        _ => "kyaru:hook",
                    }
                };
                (ready, rt.work_uid.clone(), src, save_sig)
            }
        };

        if let (Some(uid), Some(sig)) = (work_uid.as_deref(), auto_save_sig) {
            let mut guard = self
                .inner
                .profiles
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(p) = guard.get_mut(uid) {
                p.saved_hook_signature = Some(sig);
                let _ = save_profiles(&self.inner.app_data_dir, &guard);
            }
        }

        let Some((emitted_key, emitted_text)) = should_emit else {
            self.broadcast_snapshot();
            return Ok(None);
        };

        let event = self
            .emit_finalized_line(work_uid, emitted_key, emitted_text, engine_source, now)
            .await;
        Ok(Some(event))
    }

    async fn flush_pending_line(&self, generation: u64) {
        let pending = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.generation != generation {
                return;
            }
            let src = match rt.engine {
                Some(HookEngineKind::Agent) => "kyaru:agent",
                Some(HookEngineKind::Ocr) => "kyaru:ocr",
                Some(HookEngineKind::Websocket) => "kyaru:ws",
                _ => "kyaru:hook",
            };
            rt.revision_window
                .flush()
                .map(|(k, text)| (rt.work_uid.clone(), k, text, src))
        };
        if let Some((work_uid, key, text, src)) = pending {
            let now = chrono::Utc::now().timestamp_millis();
            self.emit_finalized_line(work_uid, key, text, src, now)
                .await;
        }
    }

    async fn emit_finalized_line(
        &self,
        work_uid: Option<String>,
        thread_key: String,
        text: String,
        source: &str,
        timestamp_ms: i64,
    ) -> PlayLineEvent {
        let line_id = Uuid::new_v4().to_string();
        let line_event = PlayLineEvent {
            line_id: line_id.clone(),
            work_uid: work_uid.clone(),
            thread_key: thread_key.clone(),
            text: text.clone(),
            source: source.to_string(),
            timestamp_ms,
        };
        let screenshot_data_url = self.inner.capture.last_preview_png().map(|png| {
            format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(png)
            )
        });
        let has_screenshot = screenshot_data_url.is_some();
        {
            let mut rt_guard = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let rt = &mut *rt_guard;
            if rt.recent_lines.len() >= MAX_RECENT_LINES {
                rt.recent_lines.pop_front();
            }
            rt.recent_lines.push_back(line_event.clone());
            rt.line_ring.push(LineSnapshotEntry {
                line_id: line_id.clone(),
                work_uid: work_uid.clone(),
                thread_key,
                text: text.clone(),
                source: source.to_string(),
                timestamp_ms,
                has_screenshot,
                has_audio: false,
                audio_duration_ms: 0,
                screenshot_data_url,
                audio_wav_base64: None,
            });
            let live_pause_spans = rt.pause_manager.pause_spans();
            rt.line_ring.attach_audio_from_ring_with_pauses(
                &line_id,
                &rt.audio_ring,
                400,
                1200,
                &live_pause_spans,
            );
            // Clear stale glyph alignment spans until the next OCR alignment pass.
            rt.aligned_spans.clear();
        }
        let _ = self.inner.line_tx.send(line_event.clone());
        self.broadcast_snapshot();
        self.broadcast_overlay();

        if let Some(uid) = work_uid {
            let _ = self
                .inner
                .telemetry
                .ingest_reading_events(vec![ReadingEventInput {
                    event_uid: Some(line_id),
                    work_uid: Some(uid),
                    title: None,
                    variant: None,
                    category: Some(MediaCategory::Playing),
                    subcategory: None,
                    unit_uid: None,
                    unit_number_label: None,
                    raw_text: text,
                    pages_delta: 0,
                    media_position_ms: None,
                    revision: 1,
                    timestamp_ms: Some(timestamp_ms),
                    source: Some(source.to_string()),
                    external_line_id: None,
                    anki_note_id: None,
                    dedupe_consecutive: Some(true),
                }])
                .await;
        }
        line_event
    }

    fn sync_overlay_platform(
        &self,
        target_bounds: Option<CaptureRect>,
        now_ms: i64,
    ) -> OverlayStateSnapshot {
        let (visible, config, source_id, lease_until) = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            (
                rt.overlay_visible,
                rt.overlay_config.clone(),
                rt.capture_source_id.clone(),
                rt.gamescope_lease_until_ms,
            )
        };
        let status = self
            .inner
            .overlay_platform
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sync(
                visible,
                &config,
                source_id.as_deref(),
                target_bounds,
                lease_until,
                now_ms,
            );
        {
            let mut input = self
                .inner
                .overlay_input
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            input.configure(config.lookup_key, config.keep_cursor_visible);
            input.set_visible(status.native_window_active, status.bounds);
        }
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.overlay_platform_status = status;
            if !rt.overlay_platform_status.shift_gate_supported {
                rt.overlay_config.hover_lookup = true;
            }
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        snap
    }

    pub fn set_overlay_hit_regions(
        &self,
        rects: Vec<OverlayPixelRect>,
        allow_click_through: bool,
    ) -> Result<(), String> {
        let effective_allow = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            allow_click_through
                || rt.overlay_config.card_look == CardLook::Transparent
                || rt.overlay_config.ocr_look == CardLook::Transparent
        };
        let mut input = self
            .inner
            .overlay_input
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        input.set_hit_regions(rects, effective_allow)?;
        Ok(())
    }

    pub fn poll_overlay_pointer(&self) -> Option<OverlayPointerEvent> {
        self.inner
            .overlay_input
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .poll_and_emit()
    }

    pub fn get_overlay_state(&self) -> OverlayStateSnapshot {
        self.inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .overlay_snapshot()
    }

    pub fn update_overlay_config(&self, patch: UpdateOverlayConfigInput) -> OverlayStateSnapshot {
        let patch_card_rect = patch.card_rect_norm;
        let patch_auto_align = patch.auto_align;
        let patch_separate_speakers = patch.separate_speaker_names;
        let patch_show_card = patch.show_card;

        let (saved_cfg, active_app_key, work_title, text_mode) = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.overlay_config.apply_patch(patch);
            if !rt.overlay_platform_status.shift_gate_supported {
                rt.overlay_config.hover_lookup = true;
            }
            if !rt.overlay_config.auto_pause_on_lookup
                && rt.pause_manager.has_reason(PauseReason::Lookup)
            {
                rt.pause_manager.release(PauseReason::Lookup);
                rt.sync_pause_spans_to_audio_ring();
            }
            if should_skip_auto_align(rt.engine, rt.overlay_config.show_card) {
                rt.aligned_spans.clear();
            } else if (patch_separate_speakers.is_some() || patch_show_card.is_some())
                && !rt.ocr_lines.is_empty()
            {
                let hook_text = rt
                    .recent_lines
                    .back()
                    .map(|l| l.text.as_str())
                    .unwrap_or("");
                let sep = rt.overlay_config.separate_speaker_names;
                let lines = rt.ocr_lines.clone();
                rt.aligned_spans = align_hook_to_ocr_boxes_with_options(hook_text, &lines, sep);
            }
            (
                rt.overlay_config.clone(),
                rt.active_app_key.clone(),
                rt.work_title.clone(),
                rt.text_source_mode(),
            )
        };

        let updated_texthooker = {
            let mut ts = self
                .inner
                .texthooker_settings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut changed = false;
            if let Some(sep) = patch_separate_speakers {
                if ts.defaults.separate_speaker_names != sep {
                    ts.defaults.separate_speaker_names = sep;
                    changed = true;
                }
            }
            if let Some(sc) = patch_show_card {
                if ts.defaults.show_card != sc {
                    ts.defaults.show_card = sc;
                    changed = true;
                }
            }
            if let Some(app_key) = active_app_key {
                if patch_card_rect.is_some() || patch_auto_align == Some(false) {
                    let entry = ts.per_game.entry(app_key.clone()).or_insert_with(|| {
                        PerGameTexthookerSettings {
                            app_key: app_key.clone(),
                            display_name: work_title.clone().unwrap_or_else(|| app_key.clone()),
                            text_mode,
                            custom_hook_process: None,
                            remembered_thread_key: None,
                            hook_codes: Vec::new(),
                            replacements: Vec::new(),
                            overrides: BTreeMap::new(),
                            card_rect_norm: None,
                        }
                    });
                    let next_rect = Some(saved_cfg.card_rect_norm);
                    if entry.card_rect_norm != next_rect {
                        entry.card_rect_norm = next_rect;
                        changed = true;
                    }
                } else if patch_auto_align == Some(true) {
                    if let Some(entry) = ts.per_game.get_mut(&app_key) {
                        if entry.card_rect_norm.is_some() {
                            entry.card_rect_norm = None;
                            changed = true;
                        }
                    }
                }
            }
            changed.then(|| ts.clone())
        };
        if let Some(ts_snapshot) = updated_texthooker {
            let _ = save_json_atomic(
                &self
                    .inner
                    .app_data_dir
                    .join("play")
                    .join("texthooker_settings.json"),
                &ts_snapshot,
            );
        }

        let _ = save_json_atomic(
            &self
                .inner
                .app_data_dir
                .join("play")
                .join("overlay_config.json"),
            &saved_cfg,
        );
        self.inner.gamepad.update_config(saved_cfg.gamepad.clone());
        self.cancel_auto_ocr_if_disabled();
        let now = chrono::Utc::now().timestamp_millis();
        self.sync_overlay_platform(None, now)
    }

    pub fn toggle_overlay(&self, visible: Option<bool>) -> OverlayStateSnapshot {
        let now = chrono::Utc::now().timestamp_millis();
        let source_id = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let next = visible.unwrap_or(!rt.overlay_visible);
            rt.overlay_visible = next;
            if next {
                if rt.overlay_platform_status.gamescope_detected {
                    rt.gamescope_lease_until_ms = Some(now + GAMESCOPE_LEASE_MS);
                }
            } else {
                rt.gamescope_lease_until_ms = None;
                rt.release_all_active_pause_reasons();
            }
            rt.capture_source_id.clone()
        };
        let target_bounds = source_id.and_then(|sid| {
            self.inner
                .capture
                .enumerate()
                .ok()
                .and_then(|sources| sources.into_iter().find(|s| s.id == sid))
                .and_then(|s| s.bounds)
        });
        self.sync_overlay_platform(target_bounds, now)
    }

    pub fn update_overlay_source_bounds(&self, bounds: Option<CaptureRect>) -> OverlayStateSnapshot {
        let now = chrono::Utc::now().timestamp_millis();
        self.sync_overlay_platform(bounds, now)
    }

    pub fn set_overlay_game_focused(&self, focused: bool) -> OverlayStateSnapshot {
        {
            let mut mgr = self
                .inner
                .overlay_platform
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            mgr.set_game_focused(focused);
        }
        let now = chrono::Utc::now().timestamp_millis();
        self.sync_overlay_platform(None, now)
    }

    pub fn set_gamepad_mode(&self, mode: GamepadMode) -> OverlayStateSnapshot {
        self.update_overlay_config(UpdateOverlayConfigInput {
            gamepad_mode: Some(mode),
            ..Default::default()
        })
    }

    /// Computes In-Place Hook+OCR glyph alignment spans for the current line
    /// against detected OCR screen boxes.
    pub fn align_overlay_with_ocr(&self, lines: Vec<OcrLine>) -> OverlayStateSnapshot {
        let blocks = group_ocr_lines_into_blocks(&lines);
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if should_skip_auto_align(rt.engine, rt.overlay_config.show_card) {
                rt.aligned_spans.clear();
            } else {
                let hook_text = rt
                    .recent_lines
                    .back()
                    .map(|l| l.text.as_str())
                    .unwrap_or("");
                let sep = rt.overlay_config.separate_speaker_names;
                rt.aligned_spans = align_hook_to_ocr_boxes_with_options(hook_text, &lines, sep);
            }
            rt.ocr_lines = lines;
            rt.ocr_blocks = blocks;
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        snap
    }

    /// Queries Kyaru's SQLite corpus for overlay vocabulary highlights:
    /// - `lapsed_anki`: words in Anki with lapses > 0 or currently in relearning (`queue = 3`)
    /// - `lookup_leech`: words not in Anki looked up 2+ times
    /// - `glossary`: optional work-specific terms stored in `works.extra_data`
    pub async fn get_overlay_vocab_marks(
        &self,
        work_uid: Option<&str>,
    ) -> Result<Vec<OverlayVocabMark>, DbError> {
        let work_uid_owned = work_uid
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        self.inner
            .db
            .read(move |conn| {
                let (work_id, work_extra_data): (Option<i64>, Option<String>) =
                    if let Some(ref uid) = work_uid_owned {
                        conn.query_row(
                            "SELECT id, extra_data FROM works WHERE uid = ?1",
                            params![uid],
                            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                        )
                        .ok()
                        .map(|(id, extra)| (Some(id), Some(extra)))
                        .unwrap_or((None, None))
                    } else {
                        (None, None)
                    };

                let mut seen_terms = std::collections::HashSet::<String>::new();
                let mut marks = Vec::<OverlayVocabMark>::new();

                // 1. Lapsed or relearning Anki cards (`in_anki = 1`, lapses > 0 or queue = 3)
                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT w.headword,
                                NULLIF(TRIM(w.reading), '') AS reading,
                                COALESCE(SUM(ac.lapses), 0) AS total_lapses,
                                COALESCE(MAX(CASE WHEN ac.queue = 3 THEN 1 ELSE 0 END), 0) AS has_relearn
                         FROM words w
                         JOIN word_anki_links wal ON wal.word_id = w.id
                         JOIN anki_cards ac ON ac.note_id = wal.note_id
                         WHERE w.in_anki = 1 AND TRIM(w.headword) != ''
                         GROUP BY w.id
                         HAVING total_lapses > 0 OR has_relearn = 1
                         ORDER BY total_lapses DESC, w.id ASC
                         LIMIT 500",
                    )?;
                    let rows = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)? != 0,
                        ))
                    })?;
                    for row in rows {
                        let (raw_term, reading, total_lapses, has_relearn) = row?;
                        let term = raw_term.trim().to_string();
                        if !term.is_empty() && seen_terms.insert(term.clone()) {
                            let count = total_lapses
                                .max(if has_relearn { 1 } else { 0 })
                                .clamp(1, i64::from(u32::MAX)) as u32;
                            marks.push(OverlayVocabMark {
                                term,
                                reading,
                                kind: OverlayVocabMarkKind::LapsedAnki,
                                count: Some(count),
                            });
                        }
                    }
                }

                // 2a. Work-scoped lookup leeches (not in Anki, >= 2 lookups in this work)
                if let Some(wid) = work_id {
                    let mut stmt = conn.prepare_cached(
                        "SELECT w.headword,
                                NULLIF(TRIM(w.reading), '') AS reading,
                                COUNT(*) AS cnt
                         FROM lookup_events le
                         JOIN words w ON w.id = le.word_id
                         WHERE le.work_id = ?1 AND w.in_anki = 0 AND TRIM(w.headword) != ''
                         GROUP BY w.id
                         HAVING cnt >= 2
                         ORDER BY cnt DESC, w.id ASC
                         LIMIT 300",
                    )?;
                    let rows = stmt.query_map(params![wid], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })?;
                    for row in rows {
                        let (raw_term, reading, cnt) = row?;
                        let term = raw_term.trim().to_string();
                        if !term.is_empty() && seen_terms.insert(term.clone()) {
                            marks.push(OverlayVocabMark {
                                term,
                                reading,
                                kind: OverlayVocabMarkKind::LookupLeech,
                                count: Some(cnt.clamp(1, i64::from(u32::MAX)) as u32),
                            });
                        }
                    }
                }

                // 2b. Global lookup leeches from word_stats_cache (not in Anki, >= 2 lookups)
                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT w.headword,
                                NULLIF(TRIM(w.reading), '') AS reading,
                                wsc.lookup_count
                         FROM word_stats_cache wsc
                         JOIN words w ON w.id = wsc.word_id
                         WHERE w.in_anki = 0 AND wsc.lookup_count >= 2 AND TRIM(w.headword) != ''
                         ORDER BY wsc.lookup_count DESC, wsc.occurrence_count DESC, w.id ASC
                         LIMIT 500",
                    )?;
                    let rows = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })?;
                    for row in rows {
                        let (raw_term, reading, cnt) = row?;
                        let term = raw_term.trim().to_string();
                        if !term.is_empty() && seen_terms.insert(term.clone()) {
                            marks.push(OverlayVocabMark {
                                term,
                                reading,
                                kind: OverlayVocabMarkKind::LookupLeech,
                                count: Some(cnt.clamp(1, i64::from(u32::MAX)) as u32),
                            });
                        }
                    }
                }

                // 2c. Unlinked lookup_events (word_id IS NULL before NLP backfill) with >= 2 lookups
                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT TRIM(le.headword) AS hw,
                                NULLIF(TRIM(MAX(le.reading)), '') AS reading,
                                COUNT(*) AS cnt
                         FROM lookup_events le
                         WHERE le.word_id IS NULL
                           AND TRIM(le.headword) != ''
                           AND (?1 IS NULL OR le.work_id = ?1)
                         GROUP BY hw
                         HAVING cnt >= 2
                         ORDER BY cnt DESC, hw ASC
                         LIMIT 200",
                    )?;
                    let rows = stmt.query_map(params![work_id], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })?;
                    for row in rows {
                        let (term, reading, cnt) = row?;
                        if !term.is_empty() && seen_terms.insert(term.clone()) {
                            marks.push(OverlayVocabMark {
                                term,
                                reading,
                                kind: OverlayVocabMarkKind::LookupLeech,
                                count: Some(cnt.clamp(1, i64::from(u32::MAX)) as u32),
                            });
                        }
                    }
                }

                // 3. Optional work-specific glossary entries stored in `works.extra_data`
                if let Some(ref extra_json) = work_extra_data {
                    for (term, reading) in parse_glossary_extra_data(extra_json) {
                        if !term.is_empty() && seen_terms.insert(term.clone()) {
                            marks.push(OverlayVocabMark {
                                term,
                                reading,
                                kind: OverlayVocabMarkKind::Glossary,
                                count: None,
                            });
                        }
                    }
                }

                Ok(marks)
            })
            .await
    }

    /// Appends interleaved PCM-16 game audio samples into the rolling audio ring buffer.
    pub fn push_audio_pcm(&self, interleaved: &[i16], timestamp_ms: i64) {
        self.inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .audio_ring
            .push_interleaved(interleaved, timestamp_ms);
    }

    /// Lists up to `limit` most-recent entries from the 50-entry Line Snapshot Ring.
    pub fn list_line_snapshots(&self, limit: usize) -> Vec<LineSnapshotEntry> {
        self.inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .line_ring
            .list_summaries(limit)
    }

    /// Mines a recent dialogue line (defaulting to the latest line in the 50-entry
    /// snapshot ring) for `Shift+M` / remote mobile mining, returning attached audio
    /// & screenshot payloads and recording a `MiningEvent` in telemetry.
    pub async fn mine_play_line(
        &self,
        input: MinePlayLineInput,
    ) -> Result<MinePlayLineResult, DbError> {
        let include_audio = input.include_audio.unwrap_or(true);
        let include_screenshot = input.include_screenshot.unwrap_or(true);
        let requested_id = input
            .line_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (entry, is_latest, active_work_uid) = {
            let mut rt_guard = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let rt = &mut *rt_guard;
            let latest_id = rt.line_ring.latest().map(|e| e.line_id.clone());
            let target_id = if let Some(id) = requested_id {
                rt.line_ring.get(id).map(|e| e.line_id.clone())
            } else {
                latest_id.clone()
            };
            let Some(target_id) = target_id else {
                return Err(DbError::NotFound(
                    "No dialogue line available in snapshot ring to mine".into(),
                ));
            };
            if include_audio {
                let live_pause_spans = rt.pause_manager.pause_spans();
                rt.line_ring.attach_audio_from_ring_with_pauses(
                    &target_id,
                    &rt.audio_ring,
                    400,
                    1200,
                    &live_pause_spans,
                );
            }
            let entry = rt.line_ring.get(&target_id).cloned().ok_or_else(|| {
                DbError::NotFound("No dialogue line available in snapshot ring to mine".into())
            })?;
            let is_latest = latest_id.as_deref() == Some(entry.line_id.as_str());
            let active_work_uid = rt.work_uid.clone();
            (entry, is_latest, active_work_uid)
        };

        let now = chrono::Utc::now().timestamp_millis();
        let audio_wav_base64 = if include_audio {
            entry.audio_wav_base64.clone()
        } else {
            None
        };
        let screenshot_data_url = if include_screenshot {
            entry.screenshot_data_url.clone().or_else(|| {
                if !is_latest {
                    return None;
                }
                self.inner.capture.last_preview_png().map(|png| {
                    format!(
                        "data:image/png;base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(png)
                    )
                })
            })
        } else {
            None
        };
        let has_audio = include_audio && (audio_wav_base64.is_some() || entry.has_audio);
        let audio_duration_ms = if has_audio {
            entry.audio_duration_ms
        } else {
            0
        };
        let has_screenshot =
            include_screenshot && (screenshot_data_url.is_some() || entry.has_screenshot);

        let expression = input
            .expression
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let reading = input
            .reading
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let effective_work_uid = entry.work_uid.clone().or(active_work_uid);
        let mut telemetry_recorded = false;
        if let Some(work_uid) = effective_work_uid.clone() {
            let headword = expression
                .clone()
                .unwrap_or_else(|| entry.text.chars().take(24).collect());
            if self
                .inner
                .telemetry
                .ingest_mining(MiningEventInput {
                    event_uid: None,
                    work_uid: Some(work_uid),
                    title: None,
                    variant: None,
                    category: Some(MediaCategory::Playing),
                    unit_uid: None,
                    unit_number_label: None,
                    reading_event_uid: Some(entry.line_id.clone()),
                    lookup_event_uid: None,
                    anki_note_id: input.anki_note_id,
                    headword,
                    reading: reading.clone(),
                    has_audio,
                    has_screenshot,
                    timestamp_ms: Some(now),
                })
                .await
                .is_ok()
            {
                telemetry_recorded = true;
            }
        }

        Ok(MinePlayLineResult {
            line_id: entry.line_id,
            work_uid: effective_work_uid,
            sentence: entry.text,
            expression,
            reading,
            has_audio,
            audio_duration_ms,
            has_screenshot,
            audio_wav_base64,
            screenshot_data_url,
            telemetry_recorded,
            mined_at_ms: now,
        })
    }

    fn resolve_pause_target_pid(&self) -> Option<u32> {
        let (rt_pid, existing_pause_pid, capture_source_id) = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            (
                rt.pid.filter(|&p| p > 0),
                rt.pause_manager.target_pid().filter(|&p| p > 0),
                rt.capture_source_id.clone(),
            )
        };
        if let Some(pid) = rt_pid {
            return Some(pid);
        }
        if let Some(sid) = capture_source_id {
            if let Ok(sources) = self.inner.capture.enumerate() {
                if let Some(pid) = sources
                    .into_iter()
                    .find(|s| s.id == sid)
                    .and_then(|s| s.pid)
                    .filter(|&p| p > 0)
                {
                    return Some(pid);
                }
            }
        }
        existing_pause_pid
    }

    /// Returns the current crash-safe game pause status snapshot (active reasons,
    /// suspended PIDs, startup crash-recovery PIDs, and any non-fatal notice).
    pub fn get_pause_status(&self) -> PauseStatusSnapshot {
        self.inner
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pause_manager
            .status_snapshot()
    }

    /// Pauses or resumes the `Lookup` hold reason during dictionary lookup when
    /// `auto_pause_on_lookup` is enabled. Always releases `Lookup` when `paused == false`
    /// while preserving any other active hold reasons (`Manual`, `RadialMenu`, `CropEditor`).
    pub fn set_lookup_pause(&self, paused: bool) -> Result<OverlayStateSnapshot, DbError> {
        let target_pid = if paused {
            self.resolve_pause_target_pid()
        } else {
            None
        };
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !paused {
                rt.pause_manager.release(PauseReason::Lookup);
                rt.sync_pause_spans_to_audio_ring();
            } else if rt.overlay_config.auto_pause_on_lookup && target_pid.is_some() {
                rt.pause_manager.acquire(PauseReason::Lookup, target_pid);
                rt.sync_pause_spans_to_audio_ring();
            }
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        Ok(snap)
    }

    /// Acquires or releases a specific [`PauseReason`] hold on the active game process.
    pub fn set_pause_reason(
        &self,
        reason: PauseReason,
        active: bool,
    ) -> Result<OverlayStateSnapshot, DbError> {
        let target_pid = if active {
            self.resolve_pause_target_pid()
        } else {
            None
        };
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.pause_manager.set_reason(reason, active, target_pid);
            rt.sync_pause_spans_to_audio_ring();
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        Ok(snap)
    }

    /// Toggles a specific [`PauseReason`] hold on or off for the active game process.
    pub fn toggle_pause(&self, reason: PauseReason) -> Result<OverlayStateSnapshot, DbError> {
        let will_activate = {
            let rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            !rt.pause_manager.has_reason(reason)
        };
        let target_pid = if will_activate {
            self.resolve_pause_target_pid()
        } else {
            None
        };
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.pause_manager.toggle_reason(reason, target_pid);
            rt.sync_pause_spans_to_audio_ring();
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        Ok(snap)
    }

    /// Manual escape hatch: clears every active pause reason, resumes all suspended
    /// or recovered game processes, uncorks audio, and clears pause notices.
    pub fn resume_paused_game(&self) -> Result<OverlayStateSnapshot, DbError> {
        let snap = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.pause_manager.force_resume_all();
            rt.sync_pause_spans_to_audio_ring();
            rt.overlay_snapshot()
        };
        let _ = self.inner.overlay_tx.send(snap.clone());
        Ok(snap)
    }

    pub async fn stop_hook_session(&self) -> Result<PlaySessionSnapshot, DbError> {
        let (child_to_kill, stdin_tx, pid) = {
            let mut rt = self.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.release_all_active_pause_reasons();
            let tx = rt.helper_stdin_tx.take();
            let pid = rt.pid.take();
            let child = rt.child.take();
            rt.phase = PlaySessionPhase::Idle;
            rt.active_app_key = None;
            rt.status_message = None;
            rt.last_error = None;
            rt.aligned_spans.clear();
            rt.ocr_lines.clear();
            rt.ocr_blocks.clear();
            rt.ocr_scanning = false;
            rt.ocr_frame_width = None;
            rt.ocr_frame_height = None;
            rt.ocr_crop_norm = None;
            (child, tx, pid)
        };
        if let (Some(tx), Some(p)) = (stdin_tx, pid) {
            let _ = tx.send(serde_json::json!({ "cmd": "detach", "pid": p }).to_string());
            let _ = tx.send(serde_json::json!({ "cmd": "shutdown" }).to_string());
        }
        if let Some(mut child) = child_to_kill {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(600),
                child.wait(),
            )
            .await;
            let _ = child.start_kill();
        }
        self.broadcast_snapshot();
        self.broadcast_overlay();
        Ok(self.session_snapshot())
    }

    pub async fn shutdown(&self) {
        self.inner.ocr_hover_paused.store(false, Ordering::SeqCst);
        self.inner.ocr_hover_notify.notify_waiters();
        if let Ok(mut cancel_guard) = self.inner.ocr_auto_cancel.lock() {
            if let Some(flag) = cancel_guard.take() {
                flag.store(true, Ordering::SeqCst);
            }
        }
        if let Ok(mut obs) = self.inner.ocr_observers.lock() {
            for eng in OcrModelEngine::ALL {
                obs.close_engine(eng.key());
            }
        }
        self.inner
            .ocr_ctx
            .model_store
            .shutdown(std::time::Duration::from_secs(2));
        self.inner
            .overlay_platform
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .shutdown();
        let _ = self.stop_hook_session().await;
    }
}

fn is_pure_ocr_mode(engine: Option<HookEngineKind>) -> bool {
    matches!(engine, None | Some(HookEngineKind::Ocr))
}

fn should_skip_auto_align(engine: Option<HookEngineKind>, show_card: ShowCardMode) -> bool {
    !is_pure_ocr_mode(engine) && show_card == ShowCardMode::Never
}

/// Returns `true` when background Auto-OCR has no active consumer and should be
/// stopped/skipped to save battery:
/// - Pure OCR mode (`Ocr` or idle): OCR is the primary text source -> keep running.
/// - Hook / Clipboard / WebSocket mode: when `show_card == Never` (so Auto-Align is
///   off) AND `!(ocr_other_text && auto_ocr_other_text)` (so background OCR of other
///   screen text is off), stop/skip the background Auto-OCR loop.
fn should_disable_background_auto_ocr(
    engine: Option<HookEngineKind>,
    show_card: ShowCardMode,
    ocr_other_text: bool,
    auto_ocr_other_text: bool,
) -> bool {
    if is_pure_ocr_mode(engine) {
        return false;
    }
    show_card == ShowCardMode::Never && !(ocr_other_text && auto_ocr_other_text)
}

fn parse_glossary_entry_str(raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    for (open, close) in [('（', '）'), ('(', ')')] {
        if let Some(open_idx) = trimmed.find(open) {
            if let Some(rest) = trimmed[open_idx + open.len_utf8()..].strip_suffix(close) {
                let term = trimmed[..open_idx].trim();
                let reading = rest.trim();
                if !term.is_empty() {
                    return Some((
                        term.to_string(),
                        (!reading.is_empty()).then(|| reading.to_string()),
                    ));
                }
            }
        }
    }
    for sep in ['：', ':', '='] {
        if let Some((left, right)) = trimmed.split_once(sep) {
            let term = left.trim();
            let reading = right.trim();
            if !term.is_empty() {
                return Some((
                    term.to_string(),
                    (!reading.is_empty()).then(|| reading.to_string()),
                ));
            }
        }
    }
    Some((trimmed.to_string(), None))
}

fn parse_glossary_extra_data(extra_data_json: &str) -> Vec<(String, Option<String>)> {
    let Ok(map) = serde_json::from_str::<BTreeMap<String, String>>(extra_data_json) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (k, raw_val) in map {
        let key_lower = k.trim().to_ascii_lowercase();
        if !matches!(
            key_lower.as_str(),
            "glossary" | "vocab_glossary" | "custom_glossary"
        ) {
            continue;
        }
        let val = raw_val.trim();
        if val.is_empty() {
            continue;
        }
        if val.starts_with('[') {
            if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(val) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        if let Some(parsed) = parse_glossary_entry_str(s) {
                            out.push(parsed);
                        }
                    } else if let Some(obj) = item.as_object() {
                        let term = obj
                            .get("term")
                            .or_else(|| obj.get("word"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let reading = obj
                            .get("reading")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        if let Some(t) = term {
                            out.push((t.to_string(), reading));
                        }
                    }
                }
                continue;
            }
        }
        if val.starts_with('{') {
            if let Ok(obj) = serde_json::from_str::<BTreeMap<String, serde_json::Value>>(val) {
                for (term, v) in obj {
                    let t = term.trim();
                    if t.is_empty() {
                        continue;
                    }
                    let reading = v
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    out.push((t.to_string(), reading));
                }
                continue;
            }
        }
        for part in val.split([',', '、', ';', '\n']) {
            if let Some(parsed) = parse_glossary_entry_str(part) {
                out.push(parsed);
            }
        }
    }
    out
}

/// Resolves the saved per-source OCR crop for `source_id`, checking the exact
/// capture `source_id` first and falling back to the window's `app_name`
/// (which `HookWorkbench` uses as the persistent `sourceKey` across restarts).
fn lookup_source_crop(
    crops: &BTreeMap<String, NormalizedRect>,
    source_id: &str,
    app_name: Option<&str>,
) -> Option<NormalizedRect> {
    if let Some(rect) = crops.get(source_id) {
        return Some(*rect);
    }
    let app = app_name?.trim();
    if app.is_empty() {
        return None;
    }
    crops.get(app).copied()
}

/// Compact snapshot of a captured frame used by Auto OCR to detect subtle text
/// changes reliably without relying solely on coarse 9×8 `dHash` bits.
struct FrameSignature {
    pixel_hash: u64,
    dhash: u64,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

impl FrameSignature {
    fn from_frame(frame: &CaptureFrame) -> Self {
        Self {
            pixel_hash: frame.pixel_hash,
            dhash: frame.dhash,
            width: frame.info.width,
            height: frame.info.height,
            rgba: frame.rgba.clone(),
        }
    }
}

/// Returns `true` when `curr` differs meaningfully from `prev`.
///
/// Uses exact `pixel_hash` for fast idle detection, `dHash` for broad visual
/// changes, and a bounded strided luma-diff check (>= 0.15% of sampled pixels
/// changing luminance by >= 16) so short dialogue updates inside a static box
/// are never missed when the 9×8 `dHash` happens to stay unchanged.
fn frames_meaningfully_differ(prev: &FrameSignature, curr: &CaptureFrame) -> bool {
    if prev.width != curr.info.width || prev.height != curr.info.height {
        return true;
    }
    if prev.pixel_hash == curr.pixel_hash {
        return false;
    }
    if (prev.dhash ^ curr.dhash).count_ones() >= 1 {
        return true;
    }
    let pixel_count = (curr.info.width as usize).saturating_mul(curr.info.height as usize);
    let byte_len = pixel_count.saturating_mul(4);
    if pixel_count == 0 || prev.rgba.len() < byte_len || curr.rgba.len() < byte_len {
        return true;
    }
    // Sample up to ~16,384 pixels evenly across the crop to keep polling sub-millisecond.
    let step = (pixel_count / 16_384).max(1);
    let mut sampled: usize = 0;
    let mut changed: usize = 0;
    let mut idx = 0usize;
    while idx < pixel_count {
        let off = idx * 4;
        let p_luma = (u32::from(prev.rgba[off]) * 77
            + u32::from(prev.rgba[off + 1]) * 150
            + u32::from(prev.rgba[off + 2]) * 29)
            >> 8;
        let c_luma = (u32::from(curr.rgba[off]) * 77
            + u32::from(curr.rgba[off + 1]) * 150
            + u32::from(curr.rgba[off + 2]) * 29)
            >> 8;
        if p_luma.abs_diff(c_luma) >= 16 {
            changed += 1;
        }
        sampled += 1;
        idx += step;
    }
    sampled > 0 && changed.saturating_mul(10_000) >= sampled.saturating_mul(15)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::library::create_work;
    use crate::db::models::CreateWorkInput;

    #[tokio::test]
    async fn session_tracks_threads_auto_saves_signature_and_ingests_telemetry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "SubaHibi",
            "category": "Playing",
            "subcategory": "Visual Novel",
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();

        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );
        ctrl.save_game_profile(SaveGameProfileInput {
            work_uid: work.work.uid.clone(),
            exe_path: Some("/games/SubaHibi.exe".into()),
            working_dir: None,
            launcher_kind: Some(super::super::profiles::GameLauncherKind::Wine),
            wine_prefix: None,
            proton_path: None,
            steam_app_id: None,
            launch_args: None,
            preferred_engine: Some(HookEngineKind::Websocket),
            saved_hook_signature: None,
            manual_hcode: None,
            agent_script_path: None,
            websocket_url: Some(Some("ws://127.0.0.1:6677".into())),
            revision_window_ms: Some(100),
            codepage: None,
            auto_attach: None,
            gamescope_upscale: None,
            locale_emulator: None,
            ocr_region_norm: None,
            ocr_binarize: None,
            ..Default::default()
        })
        .await
        .unwrap();

        let shelf = ctrl.list_play_shelf(false).await.unwrap();
        assert_eq!(shelf.len(), 1);
        assert!(shelf[0].bound);

        // LAN redaction strips host exe_path
        let lan_shelf = ctrl.list_play_shelf(true).await.unwrap();
        assert!(lan_shelf[0]
            .profile
            .as_ref()
            .unwrap()
            .exe_path
            .is_empty());

        let snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: Some(work.work.uid.clone()),
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();
        assert_eq!(snap.phase, PlaySessionPhase::Attached);

        for line in ["「おはよう」", "「今日はいい天気だね」", "「学校へ行こう」"] {
            let ev = ctrl
                .ingest_hook_thread_text(
                    snap.generation,
                    "100:abc:1234:5678",
                    100,
                    "BGI",
                    "HB0@1234",
                    0x1234,
                    0x5678,
                    line,
                )
                .await
                .unwrap();
            assert!(ev.is_some());
        }

        // After 3 distinct lines, HookSignature is auto-saved to profiles.json
        let reloaded = load_profiles(dir.path());
        let saved_sig = reloaded
            .get(&work.work.uid)
            .and_then(|p| p.saved_hook_signature.as_ref())
            .expect("auto-saved signature");
        assert_eq!(saved_sig.hookcode, "HB0@1234");
        assert_eq!(saved_sig.ctx_low16, 0x1234);
    }

    #[tokio::test]
    async fn auto_pick_selects_dialogue_thread_and_ocr_mode_emits_lines() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );

        // Register two candidate threads (nameplate + dialogue) under a manual session.
        ctrl.register_thread(0, "100:name:1:1", 100, "TextOutA", "HA0@1", 1, 1);
        ctrl.register_thread(0, "100:dlg:2:2", 100, "BGI", "HB0@2", 2, 2);
        let _ = ctrl
            .ingest_hook_thread_text(0, "100:name:1:1", 100, "TextOutA", "HA0@1", 1, 1, "水上由岐")
            .await;
        let _ = ctrl
            .ingest_hook_thread_text(
                0,
                "100:dlg:2:2",
                100,
                "BGI",
                "HB0@2",
                2,
                2,
                "「今日は本当にいい天気だね、一緒に帰ろう。」",
            )
            .await;

        let pick = ctrl
            .auto_pick_thread_from_ocr(vec![
                OcrLine {
                    text: "水上由岐".into(),
                    x: 80.0,
                    y: 560.0,
                    width: 120.0,
                    height: 32.0,
                    confidence: 0.95,
                    surface: None,
                },
                OcrLine {
                    text: "「今日は本当にいい天気だね、一緒に帰ろう。」".into(),
                    x: 80.0,
                    y: 620.0,
                    width: 720.0,
                    height: 40.0,
                    confidence: 0.99,
                    surface: None,
                },
            ])
            .unwrap()
            .expect("should pick dialogue thread");

        assert_eq!(pick.key, "100:dlg:2:2");
        assert!(pick.in_largest_block);
        let snap = ctrl.session_snapshot();
        assert_eq!(snap.selected_thread_key.as_deref(), Some("100:dlg:2:2"));
        assert!(snap.witness_vouched_at_ms.is_some());

        // Now start OCR Mode and emit an OCR observation.
        let ocr_snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: None,
                engine: Some(HookEngineKind::Ocr),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: None,
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: Some("hypr:0xabc".into()),
                ocr_region_norm: None,
                ocr_binarize: Some(true),
            })
            .await
            .unwrap();
        assert_eq!(ocr_snap.phase, PlaySessionPhase::Attached);
        assert!(ocr_snap.ocr_region_norm.is_some());
        assert!(ocr_snap.ocr_binarize);

        let ev = ctrl
            .ingest_ocr_observation(vec![OcrLine {
                text: "「夕焼けがきれいだね」".into(),
                x: 100.0,
                y: 640.0,
                width: 480.0,
                height: 36.0,
                confidence: 0.98,
                surface: None,
            }])
            .await
            .unwrap()
            .expect("should emit OCR line");
        assert_eq!(ev.source, "kyaru:ocr");
        assert_eq!(ev.text, "「夕焼けがきれいだね」");
    }

    #[tokio::test]
    async fn overlay_alignment_snapshot_ring_and_mining_flow() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "White Album 2",
            "category": "Playing",
            "subcategory": "Visual Novel",
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();

        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );

        let snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: Some(work.work.uid.clone()),
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();

        let line = ctrl
            .ingest_hook_thread_text(
                snap.generation,
                "ws:main",
                0,
                "WS",
                "",
                0,
                0,
                "届かない恋をしていても、映しだす日が来るかな。",
            )
            .await
            .unwrap()
            .expect("line emitted");

        // Toggle overlay on, switch to InPlaceAligned & Lookup gamepad mode, align with OCR
        let ov = ctrl.toggle_overlay(Some(true));
        assert!(ov.visible);
        assert_eq!(ov.current_line_id.as_deref(), Some(line.line_id.as_str()));

        let ov = ctrl.update_overlay_config(UpdateOverlayConfigInput {
            mode: Some(super::super::overlay::OverlayMode::InPlaceAligned),
            gamepad_mode: Some(GamepadMode::Lookup),
            ..Default::default()
        });
        assert_eq!(ov.config.mode, super::super::overlay::OverlayMode::InPlaceAligned);
        assert_eq!(ov.config.gamepad_mode, GamepadMode::Lookup);

        let ov = ctrl.align_overlay_with_ocr(vec![
            OcrLine {
                text: "届かない恋をしていても、".into(),
                x: 100.0,
                y: 600.0,
                width: 540.0,
                height: 36.0,
                confidence: 0.97,
                surface: None,
            },
            OcrLine {
                text: "映しだす日が来るかな。".into(),
                x: 100.0,
                y: 644.0,
                width: 500.0,
                height: 36.0,
                confidence: 0.96,
                surface: None,
            },
        ]);
        assert_eq!(ov.aligned_spans.len(), 2);
        assert_eq!(ov.ocr_lines.len(), 2);
        assert_eq!(ov.ocr_blocks.len(), 1);

        // Snapshot ring contains the line and mining succeeds + records telemetry
        let snapshots = ctrl.list_line_snapshots(10);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].line_id, line.line_id);

        let mined = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(line.line_id.clone()),
                expression: Some("届く".into()),
                reading: Some("とどく".into()),
                anki_note_id: None,
                include_audio: Some(true),
                include_screenshot: Some(true),
            })
            .await
            .unwrap();
        assert_eq!(mined.line_id, line.line_id);
        assert_eq!(mined.expression.as_deref(), Some("届く"));
        assert!(mined.telemetry_recorded);
    }

    #[tokio::test]
    async fn phase4_dual_ingestion_records_sqlite_telemetry_and_mineable_snapshots() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "Muv-Luv Alternative",
            "category": "Playing",
            "subcategory": "Visual Novel",
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();
        let work_uid = work.work.uid.clone();

        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );

        // Save device-local launch profile and verify target->profile resolution
        ctrl.save_game_profile(SaveGameProfileInput {
            work_uid: work_uid.clone(),
            exe_path: Some("/games/MuvLuv/MuvLuv.exe".into()),
            working_dir: None,
            launcher_kind: Some(super::super::profiles::GameLauncherKind::Wine),
            wine_prefix: Some(Some("/prefixes/muvluv".into())),
            preferred_engine: Some(HookEngineKind::Websocket),
            ..Default::default()
        })
        .await
        .unwrap();
        assert_eq!(
            ctrl.resolve_profile_for_target(None, Some("MuvLuv.exe"), None)
                .as_deref(),
            Some(work_uid.as_str())
        );
        assert_eq!(
            ctrl.resolve_profile_for_target(None, None, Some("/prefixes/muvluv"))
                .as_deref(),
            Some(work_uid.as_str())
        );

        // Unified OCR model store + texthook engine overview expose all expected engines
        let models = ctrl.list_ocr_models();
        let model_keys: Vec<&str> = models.iter().map(|m| m.engine).collect();
        for expected in [
            "onnxruntime",
            "meikiocr",
            "ppocr",
            "mangaocr",
            "vocr",
            "screenai",
        ] {
            assert!(
                model_keys.contains(&expected),
                "missing OCR model engine '{expected}' in list_ocr_models"
            );
        }
        let overview = ctrl.get_engines_overview(false);
        assert!(overview
            .packages
            .iter()
            .any(|p| p.id == EnginePackageId::Textractor));
        assert!(overview
            .packages
            .iter()
            .any(|p| p.id == EnginePackageId::LunaHook));

        // 1) Start texthook session and feed hooked lines
        let hook_snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: Some(work_uid.clone()),
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();

        let hook_line_1 = "今日はいい天気だね";
        let hook_line_2 = "屋上でお弁当を食べよう";
        for text in [hook_line_1, hook_line_2] {
            let ev = ctrl
                .ingest_hook_thread_text(
                    hook_snap.generation,
                    "ws:dialogue",
                    0,
                    "WS",
                    "",
                    0,
                    0,
                    text,
                )
                .await
                .unwrap();
            assert!(ev.is_some());
        }

        // 2) Switch to OCR mode under the same work_uid, push PCM audio, and feed an OCR observation
        let _ocr_snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: Some(work_uid.clone()),
                engine: Some(HookEngineKind::Ocr),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: None,
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: Some("test:window:1".into()),
                ocr_region_norm: None,
                ocr_binarize: Some(false),
            })
            .await
            .unwrap();

        let now_ms = chrono::Utc::now().timestamp_millis();
        // 1 second of stereo 48kHz PCM-16 ending slightly after now_ms
        let pcm = vec![1200i16; 48_000 * 2];
        ctrl.push_audio_pcm(&pcm, now_ms + 500);

        let ocr_line_text = "放課後に部室で待ってるよ";
        let ocr_ev = ctrl
            .ingest_ocr_observation(vec![OcrLine {
                text: ocr_line_text.into(),
                x: 80.0,
                y: 620.0,
                width: 600.0,
                height: 36.0,
                confidence: 0.98,
                surface: None,
            }])
            .await
            .unwrap()
            .expect("OCR line emitted");
        assert_eq!(ocr_ev.source, "kyaru:ocr");

        // Verify SQLite reading_events & sessions rows recorded under work_uid with expected chars
        let expected_chars =
            (hook_line_1.chars().count() + hook_line_2.chars().count() + ocr_line_text.chars().count())
                as i64;
        let check_uid = work_uid.clone();
        let (event_count, total_event_chars, texts, session_count, session_chars, session_sources) =
            db.read(move |conn| {
                let (cnt, chars): (i64, i64) = conn.query_row(
                    "SELECT COUNT(*), COALESCE(SUM(re.cleaned_char_count), 0)
                     FROM reading_events re
                     JOIN works w ON w.id = re.work_id
                     WHERE w.uid = ?1",
                    params![check_uid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let mut stmt = conn.prepare(
                    "SELECT re.raw_text
                     FROM reading_events re
                     JOIN works w ON w.id = re.work_id
                     WHERE w.uid = ?1
                     ORDER BY re.id ASC",
                )?;
                let texts: Vec<String> = stmt
                    .query_map(params![check_uid], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                let (s_cnt, s_chars): (i64, i64) = conn.query_row(
                    "SELECT COUNT(*), COALESCE(SUM(characters_read), 0)
                     FROM sessions
                     WHERE work_uid = ?1",
                    params![check_uid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let mut s_stmt = conn.prepare(
                    "SELECT DISTINCT source FROM sessions WHERE work_uid = ?1 ORDER BY source",
                )?;
                let s_srcs: Vec<String> = s_stmt
                    .query_map(params![check_uid], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((cnt, chars, texts, s_cnt, s_chars, s_srcs))
            })
            .await
            .unwrap();

        assert_eq!(event_count, 3);
        assert_eq!(total_event_chars, expected_chars);
        assert_eq!(
            texts,
            vec![
                hook_line_1.to_string(),
                hook_line_2.to_string(),
                ocr_line_text.to_string(),
            ]
        );
        assert!(session_count >= 1);
        // Deferred next-event attribution credits spans closed by a subsequent line
        // (hook_line_1 + hook_line_2 = 20 chars) while the latest OCR line remains open.
        let closed_span_chars =
            (hook_line_1.chars().count() + hook_line_2.chars().count()) as i64;
        assert_eq!(session_chars, closed_span_chars);
        assert!(!session_sources.is_empty());

        // Verify LineSnapshotRing recorded mineable snapshots and audio mining succeeds
        let snapshots = ctrl.list_line_snapshots(10);
        assert_eq!(snapshots.len(), 3);
        assert_eq!(snapshots[0].line_id, ocr_ev.line_id);
        assert!(snapshots[0].has_audio);

        let mined = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(ocr_ev.line_id.clone()),
                expression: Some("部室".into()),
                reading: Some("ぶしつ".into()),
                anki_note_id: None,
                include_audio: Some(true),
                include_screenshot: Some(true),
            })
            .await
            .unwrap();
        assert!(mined.has_audio);
        assert!(mined.audio_wav_base64.as_deref().is_some_and(|b| !b.is_empty()));
        assert!(mined.telemetry_recorded);

        ctrl.shutdown().await;
    }

    #[test]
    fn lookup_source_crop_resolves_source_id_and_app_name_fallback() {
        let mut crops = BTreeMap::new();
        let app_crop = NormalizedRect {
            x: 0.1,
            y: 0.7,
            width: 0.8,
            height: 0.25,
        };
        let id_crop = NormalizedRect {
            x: 0.2,
            y: 0.6,
            width: 0.5,
            height: 0.3,
        };
        crops.insert("steam_app_12345".into(), app_crop);

        // Matches HookWorkbench's appName-keyed crop even when queried by capture source_id.
        assert_eq!(
            lookup_source_crop(&crops, "wayland:window:0xabc:999", Some("steam_app_12345")),
            Some(app_crop)
        );
        // Exact source_id match takes precedence over app_name fallback.
        crops.insert("wayland:window:0xabc:999".into(), id_crop);
        assert_eq!(
            lookup_source_crop(&crops, "wayland:window:0xabc:999", Some("steam_app_12345")),
            Some(id_crop)
        );
        // Unknown source returns None.
        assert_eq!(
            lookup_source_crop(&crops, "wayland:window:0xdef:111", Some("other_app")),
            None
        );
    }

    #[test]
    fn frames_meaningfully_differ_catches_small_text_changes_and_ignores_noise() {
        use super::super::capture_bridge::CaptureFrameInfo;

        let make_frame = |rgba: Vec<u8>, pixel_hash: u64, dhash: u64| CaptureFrame {
            info: CaptureFrameInfo {
                frame_id: 1,
                source_id: "wayland:window:1".into(),
                width: 100,
                height: 100,
                full_width: 100,
                full_height: 100,
                crop_pixels: [0, 0, 100, 100],
                scale_factor: 1.0,
                source_bounds: None,
                captured_at_ms: 0,
                acquire_ms: 0.5,
                total_ms: 1.0,
            },
            rgba,
            dhash,
            pixel_hash,
        };

        let base_rgba = vec![20u8; 100 * 100 * 4];
        let base_frame = make_frame(base_rgba.clone(), 111, 0x1234_5678);
        let sig = FrameSignature::from_frame(&base_frame);

        // Identical pixel_hash is immediately unchanged.
        assert!(!frames_meaningfully_differ(&sig, &base_frame));

        // 1-LSB noise across pixels with same dHash is ignored.
        let mut noisy = base_rgba.clone();
        for p in noisy.as_chunks_mut::<4>().0.iter_mut().take(500) {
            p[0] = 21;
            p[1] = 21;
            p[2] = 21;
        }
        let noisy_frame = make_frame(noisy, 222, 0x1234_5678);
        assert!(!frames_meaningfully_differ(&sig, &noisy_frame));

        // A small bright text change (~0.4% of pixels) is detected even when dHash is unchanged.
        let mut text_changed = base_rgba;
        for p in text_changed.as_chunks_mut::<4>().0.iter_mut().take(40) {
            p[0] = 240;
            p[1] = 240;
            p[2] = 240;
        }
        let text_frame = make_frame(text_changed, 333, 0x1234_5678);
        assert!(frames_meaningfully_differ(&sig, &text_frame));
    }

    #[tokio::test]
    async fn auto_ocr_hover_pause_suspends_polling_without_errors_and_resumes_immediately() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db,
            telemetry,
        );

        // Seed overlay OCR lines before enabling Auto-OCR in hover-paused state.
        ctrl.align_overlay_with_ocr(vec![OcrLine {
            text: "ホバー中も消えない行".into(),
            x: 40.0,
            y: 500.0,
            width: 360.0,
            height: 34.0,
            confidence: 0.99,
            surface: None,
        }]);

        ctrl.set_auto_ocr_hover_paused(true);
        assert!(ctrl.is_auto_ocr_hover_paused());
        let status = ctrl.set_auto_ocr_enabled(true, Some("wayland:window:nonexistent:999".into()));
        assert!(status.enabled);

        tokio::time::sleep(std::time::Duration::from_millis(220)).await;
        let while_paused = ctrl.get_ocr_overview().auto_status;
        assert_eq!(
            while_paused.consecutive_errors, 0,
            "Auto-OCR must not capture or increment errors while hover-paused"
        );
        let ov = ctrl.get_overlay_state();
        assert_eq!(ov.ocr_lines.len(), 1);
        assert_eq!(ov.ocr_lines[0].text, "ホバー中も消えない行");

        // Resuming wakes the loop immediately so capture runs on the bogus source.
        ctrl.set_auto_ocr_hover_paused(false);
        assert!(!ctrl.is_auto_ocr_hover_paused());
        let mut saw_attempt = false;
        for _ in 0..25 {
            if ctrl.get_ocr_overview().auto_status.consecutive_errors >= 1 {
                saw_attempt = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(saw_attempt, "Auto-OCR loop should resume promptly when unpaused");

        ctrl.set_auto_ocr_enabled(false, None);
        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn cropped_capture_frame_samples_crop_local_surfaces_and_projects_full_frame_overlay_boxes() {
        use super::super::capture_bridge::build_frame;
        use super::super::ocr::TextTone;

        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db,
            telemetry,
        );

        // Full 640x360 game frame: bright sky (#e2e8f0) outside the dialogue crop,
        // dark dialogue box (#1a2436) inside the bottom crop [64..576, 252..342],
        // and pure white glyphs (#ffffff) strictly inside the crop-local line box.
        let (full_w, full_h) = (640u32, 360u32);
        let mut full_rgba = vec![0u8; (full_w * full_h * 4) as usize];
        for px in full_rgba.as_chunks_mut::<4>().0 {
            *px = [0xe2, 0xe8, 0xf0, 255];
        }
        let crop_norm = NormalizedRect {
            x: 0.10,
            y: 0.70,
            width: 0.80,
            height: 0.25,
        };
        for y in 252..342u32 {
            for x in 64..576u32 {
                let off = ((y * full_w + x) as usize) * 4;
                full_rgba[off..off + 4].copy_from_slice(&[0x1a, 0x24, 0x36, 255]);
            }
        }
        // White glyph strokes inside crop-local box [20..320, 18..54] => full-frame [84..384, 270..306]
        for y in (252 + 18)..(252 + 54) {
            for x in (64 + 20)..(64 + 320) {
                let off = ((y * full_w + x) as usize) * 4;
                full_rgba[off..off + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }

        let now = std::time::Instant::now();
        let captured = build_frame(
            "wayland:window:1",
            full_w,
            full_h,
            full_rgba,
            Some(crop_norm),
            1.0,
            None,
            now,
            now,
        );
        assert_eq!(captured.info.crop_pixels, [64, 252, 512, 90]);
        assert_eq!((captured.info.width, captured.info.height), (512, 90));

        let crop_local_line = OcrLine {
            text: "「星空がとても綺麗だね」".into(),
            x: 20.0,
            y: 18.0,
            width: 300.0,
            height: 36.0,
            confidence: 0.99,
            surface: None,
        };
        let frame = captured.to_ocr_frame();
        let settings = OcrSettings::default();
        let (lines, blocks, emitted) = ctrl
            .finalize_captured_ocr_lines(
                &captured,
                &frame,
                OcrEngineId::MeikiOcr,
                Some(crop_norm),
                &settings,
                vec![crop_local_line],
            )
            .await
            .unwrap();
        assert!(emitted.is_some());
        assert_eq!(lines.len(), 1);
        assert_eq!(blocks.len(), 1);

        // Verify surface sampled crop-local dark box (#1a2436), ignoring white glyphs & bright sky
        let line_surf = lines[0].surface.as_ref().expect("line surface");
        assert_eq!(line_surf.top_hex, "#1a2436");
        assert_eq!(line_surf.bottom_hex, "#1a2436");
        assert_eq!(line_surf.text_tone, TextTone::Light);
        let block_surf = blocks[0].surface.as_ref().expect("block surface");
        assert_eq!(block_surf.top_hex, "#1a2436");
        assert_eq!(block_surf.text_tone, TextTone::Light);

        // Verify OverlayStateSnapshot reports full-frame 640x360 dimensions + full-frame coordinates
        let ov = ctrl.get_overlay_state();
        assert_eq!(ov.ocr_frame_width, Some(640));
        assert_eq!(ov.ocr_frame_height, Some(360));
        assert_eq!(ov.ocr_crop_norm, Some(crop_norm));
        assert_eq!((ov.ocr_lines[0].x, ov.ocr_lines[0].y), (84.0, 270.0));
        assert_eq!(ov.ocr_blocks[0].bbox, [84.0, 270.0, 384.0, 306.0]);
        assert_eq!(
            (ov.ocr_blocks[0].lines[0].x, ov.ocr_blocks[0].lines[0].y),
            (84.0, 270.0)
        );
        assert_eq!((ov.aligned_spans[0].x, ov.aligned_spans[0].y), (84.0, 270.0));
        assert_eq!(ov.aligned_spans[0].surface.as_ref(), Some(line_surf));

        // Subsequent run_ocr_on_captured_frame cache hit preserves full-frame dimensions & coords
        let cached_res = ctrl
            .run_ocr_on_captured_frame("wayland:window:1", captured, Some(crop_norm), false)
            .await
            .unwrap();
        assert!(cached_res.cached);
        assert_eq!((cached_res.lines[0].x, cached_res.lines[0].y), (84.0, 270.0));
        let ov_cached = ctrl.get_overlay_state();
        assert_eq!(ov_cached.ocr_frame_width, Some(640));
        assert_eq!(ov_cached.ocr_frame_height, Some(360));
        assert_eq!((ov_cached.ocr_lines[0].x, ov_cached.ocr_lines[0].y), (84.0, 270.0));

        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn separate_speaker_names_splits_overlay_text_syncs_defaults_and_excludes_nameplate_from_alignment() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(dir.path().to_path_buf(), Vec::new(), db, telemetry);

        let snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: None,
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();

        ctrl.ingest_hook_thread_text(
            snap.generation,
            "ws:main",
            0,
            "WS",
            "",
            0,
            0,
            "由岐「今日は本当にいい天気だね」",
        )
        .await
        .unwrap()
        .expect("line emitted");

        // Enabled by default: speaker separated from main dialogue text & excluded from OCR alignment.
        let ov = ctrl.align_overlay_with_ocr(vec![
            OcrLine {
                text: "由岐".into(),
                x: 80.0,
                y: 540.0,
                width: 90.0,
                height: 30.0,
                confidence: 0.96,
                surface: None,
            },
            OcrLine {
                text: "「今日は本当にいい天気だね」".into(),
                x: 80.0,
                y: 610.0,
                width: 600.0,
                height: 38.0,
                confidence: 0.95,
                surface: None,
            },
        ]);
        assert_eq!(ov.current_speaker.as_deref(), Some("由岐"));
        assert_eq!(ov.current_text, "「今日は本当にいい天気だね」");
        assert_eq!(ov.text_source_mode, TextSourceMode::Websocket);
        assert_eq!(ov.aligned_spans.len(), 1);
        assert_eq!(ov.aligned_spans[0].text, "「今日は本当にいい天気だね」");

        // Turning separate_speaker_names off via update_overlay_config syncs TexthookerDefaults and re-merges live state.
        let ov_off = ctrl.update_overlay_config(UpdateOverlayConfigInput {
            separate_speaker_names: Some(false),
            ..Default::default()
        });
        assert!(!ov_off.config.separate_speaker_names);
        assert!(!ctrl.get_texthooker_settings().defaults.separate_speaker_names);
        assert_eq!(ov_off.current_speaker, None);
        assert_eq!(ov_off.current_text, "由岐「今日は本当にいい天気だね」");

        // Turning it back on via save_texthooker_settings syncs OverlayConfig and restores split.
        let mut ts = ctrl.get_texthooker_settings();
        ts.defaults.separate_speaker_names = true;
        ctrl.save_texthooker_settings(ts).unwrap();
        let ov_on = ctrl.get_overlay_state();
        assert!(ov_on.config.separate_speaker_names);
        assert_eq!(ov_on.current_speaker.as_deref(), Some("由岐"));
        assert_eq!(ov_on.current_text, "「今日は本当にいい天気だね」");

        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn show_card_never_stops_auto_align_and_cancels_background_ocr_without_affecting_pure_ocr() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(dir.path().to_path_buf(), Vec::new(), db, telemetry);

        // Start a Hook/Websocket session (OCR is NOT primary text source).
        let snap = ctrl
            .start_hook_session(StartPlayHookInput {
                work_uid: None,
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();

        ctrl.ingest_hook_thread_text(
            snap.generation,
            "ws:main",
            0,
            "WS",
            "",
            0,
            0,
            "テスト台詞です。",
        )
        .await
        .unwrap();

        // Disable OCR-other-text auto-scanning so Auto-OCR only exists for Auto-Align.
        let mut ts = ctrl.get_texthooker_settings();
        ts.defaults.ocr_other_text = false;
        ts.defaults.auto_ocr_other_text = false;
        ctrl.save_texthooker_settings(ts).unwrap();
        assert!(!ctrl.get_overlay_state().ocr_other_text);

        // Start background Auto-OCR while show_card == Always (hover-paused so bogus source won't error).
        ctrl.set_auto_ocr_hover_paused(true);
        let started = ctrl.set_auto_ocr_enabled(true, Some("wayland:window:fake:1".into()));
        assert!(started.enabled);

        // Transitioning show_card -> Never cancels the running Auto-Align OCR loop and clears aligned_spans.
        let ov_never = ctrl.update_overlay_config(UpdateOverlayConfigInput {
            show_card: Some(ShowCardMode::Never),
            ..Default::default()
        });
        assert_eq!(ov_never.config.show_card, ShowCardMode::Never);
        assert!(ov_never.aligned_spans.is_empty());
        assert!(
            !ctrl.get_ocr_overview().auto_status.enabled,
            "background Auto-OCR loop must be cancelled when show_card transitions to Never"
        );

        // Trying to re-enable Auto-OCR while show_card == Never and ocr_other_text == false is skipped.
        let skipped = ctrl.set_auto_ocr_enabled(true, Some("wayland:window:fake:1".into()));
        assert!(!skipped.enabled);
        assert_eq!(skipped.state, "idle");

        // Manual OCR alignment call while show_card == Never still skips aligned_spans.
        let ov_aligned = ctrl.align_overlay_with_ocr(vec![OcrLine {
            text: "テスト台詞です。".into(),
            x: 20.0,
            y: 500.0,
            width: 300.0,
            height: 32.0,
            confidence: 0.99,
            surface: None,
        }]);
        assert!(ov_aligned.aligned_spans.is_empty());

        // When ocr_other_text && auto_ocr_other_text are both true, Auto-OCR for other text is allowed
        // while Auto-Align spans remain skipped under show_card == Never.
        let mut ts2 = ctrl.get_texthooker_settings();
        ts2.defaults.ocr_other_text = true;
        ts2.defaults.auto_ocr_other_text = true;
        ctrl.save_texthooker_settings(ts2).unwrap();
        ctrl.set_auto_ocr_hover_paused(true);
        let other_text_status = ctrl.set_auto_ocr_enabled(true, Some("wayland:window:fake:1".into()));
        assert!(other_text_status.enabled);

        // Pure OCR mode keeps Auto-OCR running even when show_card == Never and ocr_other_text == false.
        let mut ts3 = ctrl.get_texthooker_settings();
        ts3.defaults.ocr_other_text = false;
        ctrl.save_texthooker_settings(ts3).unwrap();
        ctrl.start_hook_session(StartPlayHookInput {
            work_uid: None,
            engine: Some(HookEngineKind::Ocr),
            pid: None,
            bits: None,
            agent_script_path: None,
            manual_hcode: None,
            websocket_url: None,
            revision_window_ms: Some(100),
            codepage: None,
            capture_source_id: Some("wayland:window:fake:1".into()),
            ocr_region_norm: None,
            ocr_binarize: None,
        })
        .await
        .unwrap();
        ctrl.set_auto_ocr_hover_paused(true);
        let pure_ocr_status = ctrl.set_auto_ocr_enabled(true, Some("wayland:window:fake:1".into()));
        assert!(
            pure_ocr_status.enabled,
            "pure OCR mode must allow Auto-OCR even when show_card == Never"
        );

        ctrl.set_auto_ocr_enabled(false, None);
        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn per_game_card_rect_norm_persists_reloads_and_resets_to_default_auto_align() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "SubaHibi",
            "category": "Playing",
            "subcategory": "Visual Novel",
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();
        let work_uid = work.work.uid.clone();

        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry.clone(),
        );
        ctrl.save_game_profile(SaveGameProfileInput {
            work_uid: work_uid.clone(),
            exe_path: Some("/games/SubaHibi/BGI.exe".into()),
            preferred_engine: Some(HookEngineKind::Websocket),
            ..Default::default()
        })
        .await
        .unwrap();

        ctrl.start_hook_session(StartPlayHookInput {
            work_uid: Some(work_uid.clone()),
            engine: Some(HookEngineKind::Websocket),
            pid: None,
            bits: None,
            agent_script_path: None,
            manual_hcode: None,
            websocket_url: Some("ws://127.0.0.1:6677".into()),
            revision_window_ms: Some(100),
            codepage: None,
            capture_source_id: None,
            ocr_region_norm: None,
            ocr_binarize: None,
        })
        .await
        .unwrap();

        let initial_ov = ctrl.get_overlay_state();
        assert_eq!(initial_ov.active_app_key.as_deref(), Some("bgi.exe"));
        assert_eq!(initial_ov.active_work_uid.as_deref(), Some(work_uid.as_str()));
        assert!(initial_ov.config.auto_align);

        // User drags card to a custom rect -> persists to per_game["bgi.exe"].card_rect_norm on disk.
        let custom_rect = NormalizedRect {
            x: 0.15,
            y: 0.62,
            width: 0.70,
            height: 0.24,
        };
        let dragged = ctrl.update_overlay_config(UpdateOverlayConfigInput {
            card_rect_norm: Some(custom_rect),
            auto_align: Some(false),
            ..Default::default()
        });
        assert_eq!(dragged.config.card_rect_norm, custom_rect);
        assert!(!dragged.config.auto_align);
        let saved_ts = ctrl.get_texthooker_settings();
        assert_eq!(
            saved_ts.per_game.get("bgi.exe").and_then(|g| g.card_rect_norm),
            Some(custom_rect)
        );

        // New controller instance reloads texthooker_settings.json and restores custom_rect when starting the same game.
        ctrl.shutdown().await;
        let ctrl2 = PlayController::new(dir.path().to_path_buf(), Vec::new(), db, telemetry);
        ctrl2
            .start_hook_session(StartPlayHookInput {
                work_uid: Some(work_uid.clone()),
                engine: Some(HookEngineKind::Websocket),
                pid: None,
                bits: None,
                agent_script_path: None,
                manual_hcode: None,
                websocket_url: Some("ws://127.0.0.1:6677".into()),
                revision_window_ms: Some(100),
                codepage: None,
                capture_source_id: None,
                ocr_region_norm: None,
                ocr_binarize: None,
            })
            .await
            .unwrap();
        let reloaded_ov = ctrl2.get_overlay_state();
        assert_eq!(reloaded_ov.config.card_rect_norm, custom_rect);
        assert!(!reloaded_ov.config.auto_align);

        // Resetting per-game card_rect_norm to None restores default rect + auto_align = true.
        let mut ts_reset = ctrl2.get_texthooker_settings();
        ts_reset.per_game.get_mut("bgi.exe").unwrap().card_rect_norm = None;
        ctrl2.save_texthooker_settings(ts_reset).unwrap();

        let reset_ov = ctrl2.get_overlay_state();
        assert_eq!(
            reset_ov.config.card_rect_norm,
            OverlayConfig::default().card_rect_norm
        );
        assert!(reset_ov.config.auto_align);

        ctrl2.shutdown().await;
    }

    #[tokio::test]
    async fn get_overlay_vocab_marks_queries_lapsed_anki_lookup_leeches_and_work_glossary() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(dir.path().to_path_buf(), Vec::new(), db.clone(), telemetry);

        // Empty DB returns empty list gracefully.
        let empty_marks = ctrl.get_overlay_vocab_marks(None).await.unwrap();
        assert!(empty_marks.is_empty());

        // Create work with custom glossary in extra_data.
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "Fate/stay night",
            "category": "Playing",
            "subcategory": "Visual Novel",
            "extraData": {
                "glossary": "魔術回路（まじゅつかいろ）, 固有結界"
            }
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();
        let work_uid = work.work.uid.clone();

        // Seed lapsed Anki word (`猫`), lookup leech (`寿命`), and single-lookup word (`犬` - not a leech).
        let uid_for_seed = work_uid.clone();
        db.write(crate::db::DbPriority::High, move |conn| {
            let work_id: i64 = conn.query_row(
                "SELECT id FROM works WHERE uid = ?1",
                params![uid_for_seed],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT INTO words (headword, reading, pos, in_anki) VALUES ('猫', 'ねこ', '名詞', 1)",
                [],
            )?;
            let neko_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO anki_notes (note_id, model_name, fields_json, tags_json, mod_time, synced_at)
                 VALUES (1001, 'Basic', '{}', '[]', 1000, 1000)",
                [],
            )?;
            conn.execute(
                "INSERT INTO word_anki_links (word_id, note_id) VALUES (?1, 1001)",
                params![neko_id],
            )?;
            conn.execute(
                "INSERT INTO anki_cards (card_id, note_id, deck_name, queue, card_type, interval_days, factor, reps, lapses, synced_at)
                 VALUES (2001, 1001, 'JP', 2, 2, 5, 2500, 10, 3, 1000)",
                [],
            )?;

            conn.execute(
                "INSERT INTO words (headword, reading, pos, in_anki) VALUES ('寿命', 'じゅみょう', '名詞', 0)",
                [],
            )?;
            let jumyou_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO word_stats_cache (word_id, occurrence_count, lookup_count, mined_count)
                 VALUES (?1, 4, 3, 0)",
                params![jumyou_id],
            )?;

            conn.execute(
                "INSERT INTO words (headword, reading, pos, in_anki) VALUES ('犬', 'いぬ', '名詞', 0)",
                [],
            )?;
            let inu_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO word_stats_cache (word_id, occurrence_count, lookup_count, mined_count)
                 VALUES (?1, 2, 1, 0)",
                params![inu_id],
            )?;

            // Also seed an unlinked lookup_event pair for `聖杯` (word_id IS NULL, 2 lookups).
            conn.execute(
                "INSERT INTO sessions (uid, work_id, work_uid, source, category, anchor_date, date_precision, updated_at, updated_by_device_id)
                 VALUES ('sess-1', ?1, ?2, 'kyaru:hook', 'Playing', '2027-01-02', 'day', 1000, 'dev')",
                params![work_id, uid_for_seed],
            )?;
            for i in 0..2 {
                conn.execute(
                    "INSERT INTO lookup_events (uid, session_uid, work_id, headword, reading, timestamp_ms, logical_date)
                     VALUES (?1, 'sess-1', ?2, '聖杯', 'せいはい', ?3, '2027-01-02')",
                    params![format!("lkp-{i}"), work_id, 1000 + i],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();

        let marks = ctrl
            .get_overlay_vocab_marks(Some(&work_uid))
            .await
            .unwrap();

        let find = |term: &str| marks.iter().find(|m| m.term == term);
        assert_eq!(
            find("猫"),
            Some(&OverlayVocabMark {
                term: "猫".into(),
                reading: Some("ねこ".into()),
                kind: OverlayVocabMarkKind::LapsedAnki,
                count: Some(3),
            })
        );
        assert_eq!(
            find("寿命"),
            Some(&OverlayVocabMark {
                term: "寿命".into(),
                reading: Some("じゅみょう".into()),
                kind: OverlayVocabMarkKind::LookupLeech,
                count: Some(3),
            })
        );
        assert_eq!(
            find("聖杯"),
            Some(&OverlayVocabMark {
                term: "聖杯".into(),
                reading: Some("せいはい".into()),
                kind: OverlayVocabMarkKind::LookupLeech,
                count: Some(2),
            })
        );
        assert_eq!(
            find("魔術回路"),
            Some(&OverlayVocabMark {
                term: "魔術回路".into(),
                reading: Some("まじゅつかいろ".into()),
                kind: OverlayVocabMarkKind::Glossary,
                count: None,
            })
        );
        assert_eq!(
            find("固有結界"),
            Some(&OverlayVocabMark {
                term: "固有結界".into(),
                reading: None,
                kind: OverlayVocabMarkKind::Glossary,
                count: None,
            })
        );
        assert!(
            find("犬").is_none(),
            "single-lookup word should not be marked as lookup_leech"
        );

        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn mine_play_line_refreshes_post_line_audio_and_respects_include_flags() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let input: CreateWorkInput = serde_json::from_value(serde_json::json!({
            "title": "Tsukihime",
            "category": "Playing",
            "subcategory": "Visual Novel",
        }))
        .unwrap();
        let work = db
            .write(crate::db::DbPriority::High, move |conn| {
                create_work(conn, "test-dev", input)
            })
            .await
            .unwrap();
        let work_uid = work.work.uid.clone();

        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );

        // Emit a dialogue line BEFORE voice audio finishes arriving in the PCM ring.
        let line_ts = 50_000i64;
        let line = ctrl
            .emit_finalized_line(
                Some(work_uid.clone()),
                "t-main".into(),
                "魔眼が見える。".into(),
                "kyaru:hook",
                line_ts,
            )
            .await;

        // Voice audio arrives after the line appeared (covering 49_500..51_500ms at 48kHz stereo).
        let samples = vec![600i16; 48_000 * 2 * 2];
        ctrl.push_audio_pcm(&samples, 51_500);

        let mined = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(line.line_id.clone()),
                expression: Some("魔眼".into()),
                reading: Some("まがん".into()),
                anki_note_id: None,
                include_audio: Some(true),
                include_screenshot: Some(true),
            })
            .await
            .unwrap();

        assert_eq!(mined.line_id, line.line_id);
        assert_eq!(mined.work_uid.as_deref(), Some(work_uid.as_str()));
        assert_eq!(mined.sentence, "魔眼が見える。");
        assert_eq!(mined.expression.as_deref(), Some("魔眼"));
        assert_eq!(mined.reading.as_deref(), Some("まがん"));
        assert!(mined.has_audio);
        assert!(mined.audio_duration_ms >= 1500);
        assert!(mined.audio_wav_base64.as_deref().is_some_and(|b| !b.is_empty()));
        assert!(mined.telemetry_recorded);

        // Verify mining_events row recorded headword and has_audio = 1.
        let (headword, has_audio): (String, i64) = db
            .read(|conn| {
                Ok(conn.query_row(
                    "SELECT headword, has_audio FROM mining_events ORDER BY id DESC LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(headword, "魔眼");
        assert_eq!(has_audio, 1);

        // Respect include_audio = false and include_screenshot = false.
        let muted = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(line.line_id.clone()),
                expression: Some("魔眼".into()),
                reading: Some("まがん".into()),
                anki_note_id: None,
                include_audio: Some(false),
                include_screenshot: Some(false),
            })
            .await
            .unwrap();
        assert!(!muted.has_audio);
        assert_eq!(muted.audio_duration_ms, 0);
        assert!(muted.audio_wav_base64.is_none());
        assert!(!muted.has_screenshot);
        assert!(muted.screenshot_data_url.is_none());

        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn mine_play_line_excises_paused_audio_spans_from_exported_wav() {
        use super::super::audio_ring::PauseSpan;

        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(
            dir.path().to_path_buf(),
            Vec::new(),
            db.clone(),
            telemetry,
        );

        let line_ts = 50_000i64;
        // Audio covers 49_500..51_500ms (2s at 48kHz stereo); mining window is 49_600..51_200ms (1600ms).
        let samples = vec![900i16; 48_000 * 2 * 2];
        ctrl.push_audio_pcm(&samples, 51_500);

        let line = ctrl
            .emit_finalized_line(
                None,
                "t-main".into(),
                "一時停止中の音声を切り抜く。".into(),
                "kyaru:hook",
                line_ts,
            )
            .await;

        // Before pause span: full 1600ms window was attached.
        let unpaused_mined = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(line.line_id.clone()),
                expression: None,
                reading: None,
                anki_note_id: None,
                include_audio: Some(true),
                include_screenshot: Some(false),
            })
            .await
            .unwrap();
        assert_eq!(unpaused_mined.audio_duration_ms, 1600);

        // Record a 600ms pause span inside the sentence audio window [50_000, 50_600].
        {
            let mut rt = ctrl.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.audio_ring.record_pause_span(PauseSpan::new(50_000, 50_600));
        }

        let excised = ctrl
            .mine_play_line(MinePlayLineInput {
                line_id: Some(line.line_id.clone()),
                expression: None,
                reading: None,
                anki_note_id: None,
                include_audio: Some(true),
                include_screenshot: Some(false),
            })
            .await
            .unwrap();
        assert!(excised.has_audio);
        assert_eq!(excised.audio_duration_ms, 1000);
        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(excised.audio_wav_base64.expect("excised wav base64"))
            .expect("valid base64 wav");
        assert_eq!(&wav_bytes[0..4], b"RIFF");
        assert_eq!(&wav_bytes[8..12], b"WAVE");
        // 1.0s * 48_000 frames/s * 2 channels * 2 bytes/sample = 192_000 PCM bytes + 44 header bytes.
        assert_eq!(wav_bytes.len(), 44 + 48_000 * 2 * 2);

        ctrl.shutdown().await;
    }

    #[tokio::test]
    async fn set_pause_reason_without_attached_pid_returns_non_fatal_notice() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());
        let ctrl = PlayController::new(dir.path().to_path_buf(), Vec::new(), db, telemetry);

        let snap = ctrl.set_pause_reason(PauseReason::Manual, true).unwrap();
        assert!(!snap.lookup_paused);
        assert!(!snap.pause_status.paused);
        assert!(snap.pause_status.notice.is_some());

        let resumed = ctrl.resume_paused_game().unwrap();
        assert!(!resumed.lookup_paused);
        assert!(resumed.pause_status.notice.is_none());

        ctrl.shutdown().await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn play_controller_multi_reason_pause_and_startup_journal_recovery() {
        use super::super::game_pause::{
            journal_path, write_journal, PauseBackend, PauseJournal, SuspendedTarget,
            SystemPauseBackend,
        };

        let dir = tempfile::tempdir().expect("tempdir");
        let db = DbHandle::open(dir.path().join("kyaru.db")).expect("open db");
        let telemetry = TelemetryRuntime::new(db.clone());

        // Spawn a harmless child process to serve as a real target PID.
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let child_pid = child.id();
        let child_start = SystemPauseBackend
            .process_start_time(child_pid)
            .expect("sleep start time");

        // 1. Verify startup crash-recovery journal resumes a stopped process and records recovered_pids.
        let _ = SystemPauseBackend.suspend_targets(&[SuspendedTarget {
            pid: child_pid,
            start_time: child_start,
            name: Some("sleep".into()),
        }]);
        let jpath = journal_path(dir.path());
        write_journal(
            &jpath,
            &PauseJournal {
                version: 1,
                owner_pid: 999_999,
                target_pid: Some(child_pid),
                targets: vec![SuspendedTarget {
                    pid: child_pid,
                    start_time: child_start,
                    name: Some("sleep".into()),
                }],
                corked_audio: Vec::new(),
                updated_at_ms: chrono::Utc::now().timestamp_millis(),
            },
        )
        .expect("write stale journal");

        let ctrl = PlayController::new(dir.path().to_path_buf(), Vec::new(), db, telemetry);
        let initial_status = ctrl.get_pause_status();
        assert_eq!(initial_status.recovered_pids, vec![child_pid]);
        assert!(initial_status.notice.is_some());

        // Force-resume escape hatch clears startup recovery banner/pids.
        let cleared = ctrl.resume_paused_game().unwrap();
        assert!(cleared.pause_status.recovered_pids.is_empty());
        assert!(cleared.pause_status.notice.is_none());

        // 2. Multi-reason hold refcounting: Lookup + RadialMenu + Manual.
        {
            let mut rt = ctrl.inner.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.pid = Some(child_pid);
            rt.overlay_config.auto_pause_on_lookup = true;
        }
        let s1 = ctrl.set_lookup_pause(true).unwrap();
        assert!(s1.lookup_paused);
        assert!(s1.pause_status.paused);
        assert_eq!(s1.pause_status.active_reasons, vec![PauseReason::Lookup]);

        let s2 = ctrl
            .set_pause_reason(PauseReason::RadialMenu, true)
            .unwrap();
        assert_eq!(
            s2.pause_status.active_reasons,
            vec![PauseReason::Lookup, PauseReason::RadialMenu]
        );

        let s3 = ctrl.toggle_pause(PauseReason::Manual).unwrap();
        assert_eq!(
            s3.pause_status.active_reasons,
            vec![
                PauseReason::Lookup,
                PauseReason::RadialMenu,
                PauseReason::Manual
            ]
        );

        // Disabling auto_pause_on_lookup releases ONLY Lookup while keeping RadialMenu & Manual active.
        let s4 = ctrl.update_overlay_config(UpdateOverlayConfigInput {
            auto_pause_on_lookup: Some(false),
            ..Default::default()
        });
        assert!(s4.lookup_paused);
        assert_eq!(
            s4.pause_status.active_reasons,
            vec![PauseReason::RadialMenu, PauseReason::Manual]
        );

        // Releasing RadialMenu keeps game paused because Manual is still held.
        let s5 = ctrl
            .set_pause_reason(PauseReason::RadialMenu, false)
            .unwrap();
        assert!(s5.lookup_paused);
        assert_eq!(s5.pause_status.active_reasons, vec![PauseReason::Manual]);

        // Toggling Manual off clears the final reason and resumes immediately.
        let s6 = ctrl.toggle_pause(PauseReason::Manual).unwrap();
        assert!(!s6.lookup_paused);
        assert!(!s6.pause_status.paused);
        assert!(s6.pause_status.active_reasons.is_empty());

        ctrl.shutdown().await;
        let _ = child.kill();
        let _ = child.wait();
    }
}
