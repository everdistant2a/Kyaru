//! Game Hooking, Window Capture, Local OCR Observer, Overlay & Play Workbench backend (`M9a`–`M9c`).

pub mod agent;
pub mod audio_ring;
pub mod capture_bridge;
pub mod clean;
pub mod config_io;
pub mod emulator;
pub mod engine_store;
pub mod env_presets;
pub mod launcher;
pub mod ocr;
pub mod overlay;
pub mod pause_guard;
pub mod pick;
pub mod profiles;
pub mod regedit;
pub mod runtime;
pub mod savedata;
pub mod session;
pub mod through;
pub mod wine;
pub mod witness;

pub use agent::{AgentScriptEntry, MatchedAgentScript};
pub use audio_ring::{
    LineSnapshotEntry, LineSnapshotRing, MinePlayLineInput, MinePlayLineResult, PcmAudioRing,
};
pub use capture_bridge::{
    CaptureCapabilities, CaptureError, CaptureFrame, CaptureManager, CapturePermission,
    CapturePlatform, CapturePreviewSnapshot, CaptureRect, CaptureRequest, CaptureSource,
    CaptureSourceInfo, CaptureSourceKind, CaptureStatusOverview, CapturedFrame,
    LocalTextObserverStatus, NormalizedRect, PixelRect,
};
pub use clean::{RepeatHandling, TextCleaningOptions, TextReplacementRule};
pub use engine_store::{
    default_system_resource_dirs, EngineDownloadProgressEvent, EnginePackageId,
    EnginePackageStatus, HookEnginesOverview, PackageInstallSource,
};
pub use ocr::{
    filter_furigana_lines, Engine as OcrModelEngine, ModelStatus as OcrModelStatus,
    ModelStore as OcrModelStore, Observers as OcrObservers, OcrAutoStatus, OcrBlock, OcrContext,
    OcrEngineId, OcrEngineInfo, OcrLine, OcrObservation, OcrOverviewSnapshot, OcrScanResult,
    OcrSettings,
};
pub use overlay::{
    align_hook_to_ocr_boxes, detect_overlay_platform, CardLook, GamepadMode, GlyphAlignmentSpan,
    OverlayConfig, OverlayMode, OverlayPlatformStatus, OverlayStateSnapshot, ShowCardMode,
    UpdateOverlayConfigInput, OVERLAY_WINDOW_TITLE,
};
pub use pause_guard::PauseGuard;
pub use pick::ThreadPickResult;
pub use profiles::{
    GameLaunchProfile, GameLauncherKind, HookEngineKind, HookSignature, PlayShelfGame,
    SaveGameProfileInput,
};
pub use session::{
    HookTargetInfo, PerGameTexthookerSettings, PlayController, PlayHookThread, PlayLineEvent,
    PlaySessionPhase, PlaySessionSnapshot, StartPlayHookInput, TextSourceMode, TexthookerDefaults,
    TexthookerSettingsSnapshot,
};
pub use through::{HookProcessChoice, HookProcessesResponse, HookVia};
pub use wine::RunningGameProcess;
pub use witness::WitnessVerdict;
