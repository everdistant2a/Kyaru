//! Game Hooking, Window Capture, Local OCR Observer, Overlay & Play Workbench backend (`M9a`–`M9c`).

pub mod audio_ring;
pub mod capture_bridge;
pub mod config_io;
pub mod emulator;
pub mod env_presets;
pub mod game_pause;
pub mod gamepad;
pub mod launcher;
pub mod ocr;
pub mod overlay;
pub mod overlay_input;
pub mod overlay_platform;
pub mod pause_guard;
pub mod profiles;
pub mod regedit;
pub mod runtime;
pub mod savedata;
pub mod session;
pub mod text_hook;
pub mod wine;

pub use audio_ring::{
    LineSnapshotEntry, LineSnapshotRing, MinePlayLineInput, MinePlayLineResult, PauseSpan,
    PcmAudioRing,
};
pub use capture_bridge::{
    CaptureCapabilities, CaptureError, CaptureFrame, CaptureManager, CapturePermission,
    CapturePlatform, CapturePreviewSnapshot, CaptureRect, CaptureRequest, CaptureSource,
    CaptureSourceInfo, CaptureSourceKind, CaptureStatusOverview, CapturedFrame,
    LocalTextObserverStatus, NormalizedRect, PixelRect,
};
pub use game_pause::{
    CorkedAudioStream, GuardSpawnConfig, PauseBackend, PauseManager, PauseReason,
    PauseStatusSnapshot, RecoveryReport, SuspendedTarget, SystemPauseBackend,
};
pub use gamepad::{
    detect_gamepad_family, parse_dualsense_hid_report, parse_steam_deck_hid_report,
    GameModeStyle, GamepadButton, GamepadFamily, GamepadGlyphSet, GamepadManager,
    PlayGamepadConfig, PlayGamepadDevice, PlayGamepadEvent, PlayGamepadEventKind,
    PlayGamepadStatus, RadialMenuConfig, RadialSlotId, StickAxis, MAX_RADIAL_SLOTS,
    PLAY_GAMEPAD_EVENT_NAME,
};
pub use ocr::{
    attach_surfaces_to_blocks, attach_surfaces_to_lines, filter_furigana_lines, sample_box_surface,
    BoxSurface, Engine as OcrModelEngine, ModelStatus as OcrModelStatus,
    ModelStore as OcrModelStore, Observers as OcrObservers, OcrAutoStatus, OcrBlock, OcrContext,
    OcrEngineId, OcrEngineInfo, OcrLine, OcrObservation, OcrOverviewSnapshot, OcrScanResult,
    OcrSettings, TextTone,
};
pub use overlay::{
    align_hook_to_ocr_boxes, align_hook_to_ocr_boxes_with_options, detect_overlay_platform,
    resolve_input_gate_capabilities, split_speaker_name, CardLook, GamepadMode, GlyphAlignmentSpan,
    LookupKey, OverlayConfig, OverlayMode, OverlayPixelRect, OverlayPlatformStatus,
    OverlayPointerEvent, OverlayStateSnapshot, OverlayVocabMark, OverlayVocabMarkKind,
    ShowCardMode, TextSourceMode, UpdateOverlayConfigInput, OVERLAY_WINDOW_TITLE,
};
pub use overlay_input::OverlayInputManager;
pub use overlay_platform::{OverlayPlatformManager, OVERLAY_PAGE_PATH, OVERLAY_WINDOW_LABEL};
pub use pause_guard::PauseGuard;
pub use profiles::{
    GameLaunchProfile, GameLauncherKind, HookEngineKind, HookSignature, PlayShelfGame,
    SaveGameProfileInput,
};
pub use session::{
    HookTargetInfo, PerGameTexthookerSettings, PlayController, PlayHookThread, PlayLineEvent,
    PlaySessionPhase, PlaySessionSnapshot, StartPlayHookInput, TexthookerDefaults,
    TexthookerSettingsSnapshot,
};
pub use text_hook::bridge::{
    default_system_resource_dirs, AgentScriptEntry, EngineDownloadProgressEvent, EnginePackageId,
    EnginePackageStatus, HookEnginesOverview, HookProcessChoice, HookProcessesResponse, HookVia,
    MatchedAgentScript, PackageInstallSource, RepeatHandling, TextCleaningOptions,
    TextReplacementRule, ThreadPickResult, WitnessVerdict,
};
pub use wine::RunningGameProcess;
