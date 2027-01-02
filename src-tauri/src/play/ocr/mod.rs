//! Unified Kimochi OCR engine suite, on-demand model + ONNX Runtime downloader,
//! and 1-slot latest-wins `TextObserver` architecture.

pub mod google_lens;
#[cfg(not(target_os = "android"))]
pub mod incremental;
pub mod letterbox;
pub mod livetext;
#[cfg(not(target_os = "android"))]
pub mod manga_ocr;
#[cfg(not(target_os = "android"))]
pub mod meiki_ocr;
pub mod model_store;
pub mod ocr_resize;
pub mod ocr_result;
pub mod oneocr;
#[cfg(not(target_os = "android"))]
pub mod pp_ocr;
#[cfg(not(target_os = "android"))]
pub mod screen_ai;
pub mod surface;
#[cfg(not(target_os = "android"))]
pub mod text_observer;
#[cfg(not(target_os = "android"))]
pub mod vocr;

#[cfg(target_os = "android")]
pub mod manga_ocr {
    use super::{OcrContext, OcrImage};
    use serde_json::Value;
    #[derive(Default)]
    pub struct MangaState;
    impl MangaState {
        pub fn unload(&self) {}
    }
    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("Manga OCR is not available on Android".into())
    }
}

#[cfg(target_os = "android")]
pub mod meiki_ocr {
    use super::{OcrContext, OcrImage};
    use serde_json::Value;
    #[derive(Default)]
    pub struct MeikiState;
    impl MeikiState {
        pub fn unload(&self) {}
    }
    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("MeikiOCR is not available on Android".into())
    }
}

#[cfg(target_os = "android")]
pub mod pp_ocr {
    use super::{OcrContext, OcrImage};
    use serde_json::Value;
    #[derive(Default)]
    pub struct PpState;
    impl PpState {
        pub fn unload(&self) {}
    }
    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("PaddleOCR is not available on Android".into())
    }
}

#[cfg(target_os = "android")]
pub mod vocr {
    use super::{OcrContext, OcrImage};
    use serde_json::Value;
    #[derive(Default)]
    pub struct VocrState;
    impl VocrState {
        pub fn unload(&self) {}
    }
    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("VOCR6 is not available on Android".into())
    }
}

#[cfg(target_os = "android")]
pub mod screen_ai {
    use super::{OcrContext, OcrImage};
    use serde_json::Value;
    pub fn is_available(_ctx: &OcrContext) -> bool {
        false
    }
    pub fn unload() {}
    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("Screen AI is not available on Android".into())
    }
}

#[cfg(target_os = "android")]
pub mod text_observer {
    use std::sync::Arc;
    use super::OcrContext;
    pub struct Observers;
    impl Observers {
        pub fn new(_ctx: Arc<OcrContext>) -> Self {
            Self
        }
        pub fn select(&mut self, _name: &str) {}
        pub fn close_engine(&mut self, _name: &str) {}
    }
}

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::capture_bridge::{CapturedFrame, NormalizedRect};
use super::text_hook::bridge::EnginePackageId;
use super::session::PlayLineEvent;

pub use model_store::{Engine, ModelStatus, ModelStore, Phase};
pub use ocr_result::{
    filter_furigana_lines, group_ocr_lines_into_blocks, value_to_ocr_lines, OcrBlock, OcrImage,
    OcrLine, OcrObservation,
};
pub use surface::{
    attach_surfaces_to_blocks, attach_surfaces_to_lines, sample_box_surface, BoxSurface, TextTone,
};
pub use text_observer::Observers;

/// Shared OCR runtime context owned by `PlayController`.
pub struct OcrContext {
    pub app_data_dir: PathBuf,
    pub resource_dirs: Vec<PathBuf>,
    pub model_store: Arc<ModelStore>,
    pub meiki_state: meiki_ocr::MeikiState,
    pub pp_state: pp_ocr::PpState,
    pub manga_state: manga_ocr::MangaState,
    pub vocr_state: vocr::VocrState,
}

impl OcrContext {
    pub fn new(app_data_dir: PathBuf, resource_dirs: Vec<PathBuf>) -> Self {
        let models_root = app_data_dir.join("models");
        let model_store = ModelStore::new(
            models_root,
            model_store::manifest().clone(),
            Arc::new(model_store::HttpFetch::default()),
        );
        Self {
            app_data_dir,
            resource_dirs,
            model_store,
            meiki_state: meiki_ocr::MeikiState::default(),
            pp_state: pp_ocr::PpState::default(),
            manga_state: manga_ocr::MangaState::default(),
            vocr_state: vocr::VocrState::default(),
        }
    }

    pub fn unload_engine(&self, engine: Engine) {
        match engine {
            Engine::Meiki => self.meiki_state.unload(),
            Engine::PpOcr => self.pp_state.unload(),
            Engine::Manga => self.manga_state.unload(),
            Engine::Vocr => self.vocr_state.unload(),
            Engine::ScreenAi => screen_ai::unload(),
            Engine::OnnxRuntime => {
                self.meiki_state.unload();
                self.pp_state.unload();
                self.manga_state.unload();
                self.vocr_state.unload();
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OcrEngineId {
    #[default]
    GoogleLens,
    PaddleOcr,
    MeikiOcr,
    MangaOcr,
    Vocr6,
    ScreenAi,
    OneOcr,
    LiveText,
}

impl OcrEngineId {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::GoogleLens => "Google Lens",
            Self::PaddleOcr => "PaddleOCR",
            Self::MeikiOcr => "MeikiOCR",
            Self::MangaOcr => "Manga OCR",
            Self::Vocr6 => "VOCR6",
            Self::ScreenAi => "Screen AI",
            Self::OneOcr => "OneOCR",
            Self::LiveText => "Apple Live Text",
        }
    }

    pub fn model_engine(self) -> Option<Engine> {
        match self {
            Self::PaddleOcr => Some(Engine::PpOcr),
            Self::MeikiOcr => Some(Engine::Meiki),
            Self::MangaOcr => Some(Engine::Manga),
            Self::Vocr6 => Some(Engine::Vocr),
            Self::ScreenAi => Some(Engine::ScreenAi),
            Self::GoogleLens | Self::OneOcr | Self::LiveText => None,
        }
    }

    pub fn watcher_key(self) -> Option<&'static str> {
        match self {
            Self::PaddleOcr => Some("ppocr"),
            Self::MeikiOcr => Some("meikiocr"),
            Self::Vocr6 => Some("vocr"),
            Self::ScreenAi => Some("screenai"),
            Self::OneOcr => Some("oneocr"),
            Self::LiveText => Some("livetext"),
            Self::GoogleLens | Self::MangaOcr => None,
        }
    }

    pub fn package_id(self) -> Option<EnginePackageId> {
        match self {
            Self::PaddleOcr => Some(EnginePackageId::OcrPaddle),
            Self::MeikiOcr => Some(EnginePackageId::OcrMeiki),
            Self::Vocr6 => Some(EnginePackageId::OcrVocr6),
            _ => None,
        }
    }

    pub fn is_local(self) -> bool {
        self != Self::GoogleLens
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrEngineInfo {
    pub id: OcrEngineId,
    pub name: String,
    pub description: String,
    pub best_for: String,
    pub runs_locally: bool,
    pub installed: bool,
    pub download_size_label: String,
    pub package_id: Option<EnginePackageId>,
    pub platform_supported: bool,
}

fn default_true() -> bool {
    true
}

fn default_watcher() -> String {
    "automatic".to_string()
}

fn default_settle_readings() -> u8 {
    2
}

fn default_max_wait_ms() -> u32 {
    4000
}

fn default_min_interval_ms() -> u32 {
    1200
}

fn default_base_poll_ms() -> u32 {
    500
}

fn default_furigana_strength() -> u8 {
    3
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrSettings {
    #[serde(default)]
    pub active_engine: OcrEngineId,
    #[serde(default = "default_watcher")]
    pub auto_ocr_watcher: String,
    #[serde(default = "default_true")]
    pub adaptive_polling: bool,
    #[serde(default = "default_settle_readings")]
    pub settle_readings: u8,
    #[serde(default = "default_max_wait_ms")]
    pub max_wait_ms: u32,
    #[serde(default = "default_min_interval_ms")]
    pub min_interval_ms: u32,
    #[serde(default = "default_base_poll_ms")]
    pub base_poll_ms: u32,
    #[serde(default = "default_true")]
    pub filter_furigana: bool,
    #[serde(default = "default_furigana_strength")]
    pub furigana_strength: u8,
    #[serde(default)]
    pub group_text_regions: bool,
    #[serde(default)]
    pub binarize: bool,
    #[serde(default)]
    pub per_source_crops: BTreeMap<String, NormalizedRect>,
}

impl Default for OcrSettings {
    fn default() -> Self {
        Self {
            active_engine: OcrEngineId::GoogleLens,
            auto_ocr_watcher: default_watcher(),
            adaptive_polling: true,
            settle_readings: 2,
            max_wait_ms: 4000,
            min_interval_ms: 1200,
            base_poll_ms: 500,
            filter_furigana: true,
            furigana_strength: 3,
            group_text_regions: false,
            binarize: false,
            per_source_crops: BTreeMap::new(),
        }
    }
}

impl OcrSettings {
    pub fn normalize(&mut self) {
        self.settle_readings = self.settle_readings.clamp(2, 4);
        self.max_wait_ms = self.max_wait_ms.clamp(2000, 8000);
        self.min_interval_ms = self.min_interval_ms.min(3000);
        self.base_poll_ms = self.base_poll_ms.clamp(250, 5000);
        self.furigana_strength = self.furigana_strength.clamp(1, 5);
        for rect in self.per_source_crops.values_mut() {
            *rect = rect.clamped();
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrAutoStatus {
    pub enabled: bool,
    /// `"idle" | "watching" | "settling" | "scanning" | "paused_error"`
    pub state: String,
    pub source_id: Option<String>,
    pub watcher_name: String,
    pub consecutive_errors: u32,
    pub last_scan_ms: Option<i64>,
    pub last_error: Option<String>,
    pub last_activity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrOverviewSnapshot {
    pub engines: Vec<OcrEngineInfo>,
    pub settings: OcrSettings,
    pub auto_status: OcrAutoStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrScanResult {
    pub engine: OcrEngineId,
    pub lines: Vec<OcrLine>,
    pub blocks: Vec<OcrBlock>,
    pub emitted_line: Option<PlayLineEvent>,
    pub cached: bool,
    pub elapsed_ms: f64,
}

/// Lists all Kimochi-backed OCR engines with live model-store & platform availability.
pub fn list_ocr_engines(ctx: &OcrContext) -> Vec<OcrEngineInfo> {
    let desktop = !cfg!(target_os = "android");
    let pp_ready = ctx.model_store.models_dir(Engine::PpOcr, &ctx.resource_dirs).is_ok();
    let meiki_ready = ctx.model_store.models_dir(Engine::Meiki, &ctx.resource_dirs).is_ok();
    let manga_ready = ctx.model_store.models_dir(Engine::Manga, &ctx.resource_dirs).is_ok();
    let vocr_ready = ctx.model_store.models_dir(Engine::Vocr, &ctx.resource_dirs).is_ok();
    let screenai_ready = screen_ai::is_available(ctx);

    let mut engines = vec![
        OcrEngineInfo {
            id: OcrEngineId::GoogleLens,
            name: "Google Lens".into(),
            description: "Online image recognition with exact line positions, horizontal or vertical.".into(),
            best_for: "Accurate on game text, manga, and busy backgrounds (default, zero download).".into(),
            runs_locally: false,
            installed: true,
            download_size_label: "None (Online)".into(),
            package_id: None,
            platform_supported: true,
        },
        OcrEngineInfo {
            id: OcrEngineId::PaddleOcr,
            name: "PaddleOCR".into(),
            description: "Local PP-OCRv6 Japanese detector & recognizer; preferred Auto OCR watcher.".into(),
            best_for: "Fast, accurate offline reading of game dialogue, menus, and vertical text.".into(),
            runs_locally: true,
            installed: pp_ready,
            download_size_label: "~31 MB".into(),
            package_id: Some(EnginePackageId::OcrPaddle),
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::MeikiOcr,
            name: "MeikiOCR".into(),
            description: "Small, fast Japanese video game text detector & recognizer.".into(),
            best_for: "Fast offline reading of dialogue boxes, menus, and subtitles.".into(),
            runs_locally: true,
            installed: meiki_ready,
            download_size_label: "~46 MB".into(),
            package_id: Some(EnginePackageId::OcrMeiki),
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::MangaOcr,
            name: "Manga OCR".into(),
            description: "Comic Text Detector + Manga OCR for stylized manga speech bubbles.".into(),
            best_for: "Vertical manga bubbles, stylized fonts, and furigana-heavy pages.".into(),
            runs_locally: true,
            installed: manga_ready,
            download_size_label: "~540 MB".into(),
            package_id: None,
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::Vocr6,
            name: "VOCR6".into(),
            description: "Tiny CPU model + character LM trained on visual-novel dialogue boxes.".into(),
            best_for: "Ultra-fast horizontal visual novel dialogue boxes (~11 ms on CPU).".into(),
            runs_locally: true,
            installed: vocr_ready,
            download_size_label: "3.6 MB".into(),
            package_id: Some(EnginePackageId::OcrVocr6),
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::ScreenAi,
            name: "Screen AI".into(),
            description: "Google Chrome's on-device OCR engine via isolated worker process.".into(),
            best_for: "High-accuracy offline horizontal & vertical reading.".into(),
            runs_locally: true,
            installed: screenai_ready,
            download_size_label: "~78 MB".into(),
            package_id: None,
            platform_supported: desktop && model_store::manifest().engine(Engine::ScreenAi).offered(),
        },
    ];

    if cfg!(target_os = "windows") {
        engines.push(OcrEngineInfo {
            id: OcrEngineId::OneOcr,
            name: "OneOCR".into(),
            description: "Microsoft Snipping Tool's built-in offline OCR engine.".into(),
            best_for: "Offline Windows reading with word & line positions.".into(),
            runs_locally: true,
            installed: oneocr::is_available(ctx),
            download_size_label: "Built-in (Win11)".into(),
            package_id: None,
            platform_supported: true,
        });
    }

    if cfg!(target_os = "macos") {
        engines.push(OcrEngineInfo {
            id: OcrEngineId::LiveText,
            name: "Apple Live Text".into(),
            description: "macOS Vision framework offline Japanese OCR.".into(),
            best_for: "Zero-download offline macOS reading and watching.".into(),
            runs_locally: true,
            installed: livetext::is_available(),
            download_size_label: "Built-in (macOS)".into(),
            package_id: None,
            platform_supported: true,
        });
    }

    engines
}

/// Resolves which watcher Auto OCR uses to detect text changes.
pub fn resolve_auto_ocr_watcher_label(
    settings: &OcrSettings,
    engines: &[OcrEngineInfo],
) -> String {
    if settings.active_engine.is_local() && settings.active_engine != OcrEngineId::MangaOcr {
        return settings.active_engine.display_name().to_string();
    }
    match settings.auto_ocr_watcher.as_str() {
        "image_diff" => "Image comparison".into(),
        "paddle_ocr" | "ppocr" => "PaddleOCR".into(),
        "meiki_ocr" | "meikiocr" => "MeikiOCR".into(),
        "vocr6" | "vocr" => "VOCR6".into(),
        "screen_ai" | "screenai" => "Screen AI".into(),
        "one_ocr" | "oneocr" => "OneOCR".into(),
        "livetext" | "live_text" => "Apple Live Text".into(),
        _ => {
            for pref in [
                OcrEngineId::LiveText,
                OcrEngineId::PaddleOcr,
                OcrEngineId::OneOcr,
                OcrEngineId::MeikiOcr,
                OcrEngineId::ScreenAi,
                OcrEngineId::Vocr6,
            ] {
                if engines.iter().any(|e| e.id == pref && e.installed) {
                    return pref.display_name().to_string();
                }
            }
            "Image comparison".into()
        }
    }
}

/// Executes the chosen [`OcrEngineId`] on `frame`, returning Kyaru's [`OcrLine`] list.
pub async fn run_ocr_engine(
    ctx: Arc<OcrContext>,
    engine: OcrEngineId,
    frame: CapturedFrame,
    source_id: String,
) -> Result<Vec<OcrLine>, String> {
    let crop = [0, 0, frame.width, frame.height];
    let image = OcrImage::from_kyaru_frame(&frame, &source_id, crop);
    tokio::task::spawn_blocking(move || {
        let value = match engine {
            OcrEngineId::GoogleLens => google_lens::recognize_image(&image, "ja")?,
            OcrEngineId::PaddleOcr => pp_ocr::recognize(&ctx, &image)?,
            OcrEngineId::MeikiOcr => meiki_ocr::recognize(&ctx, &image)?,
            OcrEngineId::MangaOcr => manga_ocr::recognize(&ctx, &image)?,
            OcrEngineId::Vocr6 => vocr::recognize(&ctx, &image)?,
            OcrEngineId::ScreenAi => screen_ai::recognize(&ctx, &image)?,
            OcrEngineId::OneOcr => oneocr::recognize(&ctx, &image)?,
            OcrEngineId::LiveText => livetext::recognize(&image)?,
        };
        let mut lines = value_to_ocr_lines(&value);
        surface::attach_surfaces_to_lines(&mut lines, &frame);
        Ok(lines)
    })
    .await
    .map_err(|e| format!("{} task failed: {e}", engine.display_name()))?
}
