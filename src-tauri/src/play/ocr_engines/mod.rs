//! Unified Kimochi-style OCR engine registry, settings, and execution dispatch.
//!
//! Supported engines:
//! - **Google Lens** (default, online, zero download, horizontal & vertical Japanese)
//! - **PaddleOCR** (local ONNX via pure-Rust `tract-onnx`, ~30 MB, also preferred Auto OCR watcher)
//! - **MeikiOCR** (local ONNX, ~46 MB, fast Japanese game dialogue/menus)
//! - **VOCR6** (local ONNX, 3.6 MB, ultra-fast horizontal VN dialogue)
//! - **OneOCR** (Windows Snipping Tool local engine)

pub mod google_lens;
pub mod local;
pub mod onnx_common;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::capture::{CapturedFrame, NormalizedRect};
use super::engine_store::{inspect_package_status, EnginePackageId};
use super::ocr::{OcrBlock, OcrLine};
use super::session::PlayLineEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OcrEngineId {
    #[default]
    GoogleLens,
    PaddleOcr,
    MeikiOcr,
    Vocr6,
    OneOcr,
}

impl OcrEngineId {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::GoogleLens => "Google Lens",
            Self::PaddleOcr => "PaddleOCR",
            Self::MeikiOcr => "MeikiOCR",
            Self::Vocr6 => "VOCR6",
            Self::OneOcr => "OneOCR",
        }
    }

    pub fn package_id(self) -> Option<EnginePackageId> {
        match self {
            Self::GoogleLens | Self::OneOcr => None,
            Self::PaddleOcr => Some(EnginePackageId::OcrPaddle),
            Self::MeikiOcr => Some(EnginePackageId::OcrMeiki),
            Self::Vocr6 => Some(EnginePackageId::OcrVocr6),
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

/// Lists all OCR engines in Kimochi's canonical order with live installation status.
pub fn list_ocr_engines(app_data_dir: &Path, resource_dirs: &[PathBuf]) -> Vec<OcrEngineInfo> {
    let paddle = inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrPaddle);
    let meiki = inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrMeiki);
    let vocr6 = inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrVocr6);
    let oneocr_ok = local::is_oneocr_available(app_data_dir);
    let desktop = !cfg!(target_os = "android");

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
            description: "Local PP-OCR Japanese detector & recognizer; also the preferred Auto OCR watcher.".into(),
            best_for: "Fast, accurate offline reading of game dialogue, menus, and vertical text.".into(),
            runs_locally: true,
            installed: paddle.installed,
            download_size_label: "~30 MB".into(),
            package_id: Some(EnginePackageId::OcrPaddle),
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::MeikiOcr,
            name: "MeikiOCR".into(),
            description: "Small, fast Japanese video game text detector & recognizer.".into(),
            best_for: "Fast offline reading of dialogue boxes, menus, and subtitles.".into(),
            runs_locally: true,
            installed: meiki.installed,
            download_size_label: "~46 MB".into(),
            package_id: Some(EnginePackageId::OcrMeiki),
            platform_supported: desktop,
        },
        OcrEngineInfo {
            id: OcrEngineId::Vocr6,
            name: "VOCR6".into(),
            description: "Tiny CPU model trained on visual-novel dialogue boxes and speaker names.".into(),
            best_for: "Ultra-fast horizontal visual novel dialogue boxes.".into(),
            runs_locally: true,
            installed: vocr6.installed,
            download_size_label: "3.6 MB".into(),
            package_id: Some(EnginePackageId::OcrVocr6),
            platform_supported: desktop,
        },
    ];

    if cfg!(target_os = "windows") {
        engines.push(OcrEngineInfo {
            id: OcrEngineId::OneOcr,
            name: "OneOCR".into(),
            description: "Microsoft Snipping Tool's built-in offline OCR engine.".into(),
            best_for: "Offline Windows reading with word & line positions.".into(),
            runs_locally: true,
            installed: oneocr_ok,
            download_size_label: "Built-in (Win11)".into(),
            package_id: None,
            platform_supported: true,
        });
    }

    engines
}

/// Resolves which watcher Auto OCR uses to detect text changes before invoking
/// the active OCR engine (mirroring Kimochi's priority order).
pub fn resolve_auto_ocr_watcher_label(
    settings: &OcrSettings,
    engines: &[OcrEngineInfo],
) -> String {
    if settings.active_engine.is_local() {
        return settings.active_engine.display_name().to_string();
    }
    match settings.auto_ocr_watcher.as_str() {
        "image_diff" => "Image comparison".into(),
        "paddle_ocr" => "PaddleOCR".into(),
        "meiki_ocr" => "MeikiOCR".into(),
        "vocr6" => "VOCR6".into(),
        "one_ocr" => "OneOCR".into(),
        _ => {
            // Automatic: prefer installed PaddleOCR -> OneOCR -> MeikiOCR -> Image comparison
            for pref in [
                OcrEngineId::PaddleOcr,
                OcrEngineId::OneOcr,
                OcrEngineId::MeikiOcr,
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

/// Executes the chosen [`OcrEngineId`] on `frame`.
pub async fn run_ocr_engine(
    engine: OcrEngineId,
    frame: CapturedFrame,
    app_data_dir: PathBuf,
    resource_dirs: Vec<PathBuf>,
) -> Result<Vec<OcrLine>, String> {
    match engine {
        OcrEngineId::GoogleLens => google_lens::recognize_google_lens(&frame).await,
        OcrEngineId::PaddleOcr => tokio::task::spawn_blocking(move || {
            local::run_paddle_ocr(&frame, &app_data_dir, &resource_dirs)
        })
        .await
        .map_err(|e| format!("PaddleOCR task failed: {e}"))?,
        OcrEngineId::MeikiOcr => tokio::task::spawn_blocking(move || {
            local::run_meiki_ocr(&frame, &app_data_dir, &resource_dirs)
        })
        .await
        .map_err(|e| format!("MeikiOCR task failed: {e}"))?,
        OcrEngineId::Vocr6 => tokio::task::spawn_blocking(move || {
            local::run_vocr6_ocr(&frame, &app_data_dir, &resource_dirs)
        })
        .await
        .map_err(|e| format!("VOCR6 task failed: {e}"))?,
        OcrEngineId::OneOcr => {
            tokio::task::spawn_blocking(move || local::run_oneocr(&frame, &app_data_dir))
                .await
                .map_err(|e| format!("OneOCR task failed: {e}"))?
        }
    }
}
