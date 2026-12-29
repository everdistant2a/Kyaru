//! Game Hooking, Window Capture, Local OCR Observer, Overlay & Play Workbench backend (`M9a`–`M9c`).

pub mod agent;
pub mod audio_ring;
pub mod capture;
pub mod clean;
pub mod engine_store;
pub mod ocr;
pub mod overlay;
pub mod pause_guard;
pub mod pick;
pub mod profiles;
pub mod session;
pub mod wine;

pub use agent::AgentScriptEntry;
pub use audio_ring::{
    LineSnapshotEntry, LineSnapshotRing, MinePlayLineInput, MinePlayLineResult, PcmAudioRing,
};
pub use capture::{CaptureSourceInfo, NormalizedRect, PixelRect};
pub use engine_store::{
    default_system_resource_dirs, EngineDownloadProgressEvent, EnginePackageId,
    EnginePackageStatus, HookEnginesOverview, PackageInstallSource,
};
pub use ocr::{OcrBlock, OcrLine, OcrObservation};
pub use overlay::{
    align_hook_to_ocr_boxes, detect_overlay_platform, GamepadMode, GlyphAlignmentSpan,
    OverlayConfig, OverlayMode, OverlayPlatformStatus, OverlayStateSnapshot,
    UpdateOverlayConfigInput, OVERLAY_WINDOW_TITLE,
};
pub use pause_guard::PauseGuard;
pub use pick::ThreadPickResult;
pub use profiles::{
    GameLaunchProfile, GameLauncherKind, HookEngineKind, HookSignature, PlayShelfGame,
    SaveGameProfileInput,
};
pub use session::{
    PlayController, PlayHookThread, PlayLineEvent, PlaySessionPhase, PlaySessionSnapshot,
    StartPlayHookInput,
};
pub use wine::RunningGameProcess;
