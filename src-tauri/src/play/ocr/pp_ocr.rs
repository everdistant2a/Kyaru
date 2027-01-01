//! PP-OCRv6 (PaddleOCR) engine driver wrapping `crates/ppocr`.
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/pp_ocr.rs`).

use std::path::PathBuf;
use std::sync::Mutex;

use ppocr::{Backend, Config, ModelPaths, OcrOptions, PpOcr, Tier};
use serde_json::Value;

use super::meiki_ocr;
use super::model_store::Engine;
use super::ocr_result::{guarded_panic, OcrImage};
use super::OcrContext;

pub(crate) const TIER: Tier = Tier::Small;

#[derive(Default)]
pub struct PpState(pub(crate) Mutex<Option<PpOcr>>);

impl PpState {
    pub fn unload(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

pub(crate) enum ReadError {
    Unavailable(String),
    Inference(String),
}

fn compiled_cache(ctx: &OcrContext) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    Some(ctx.app_data_dir.join("cache").join("ppocr-coreml"))
}

fn config(cache_dir: Option<PathBuf>) -> Config {
    Config {
        backend: if meiki_ocr::force_cpu() {
            Backend::Cpu
        } else {
            Backend::Auto
        },
        intra_threads: meiki_ocr::cpu_threads(),
        cache_dir,
        ..Config::default()
    }
}

fn load_engine(ctx: &OcrContext) -> Result<PpOcr, String> {
    let models = ctx.model_store.models_dir(Engine::PpOcr, &ctx.resource_dirs)?;
    meiki_ocr::ensure_onnx_runtime(ctx)?;
    let cfg = config(compiled_cache(ctx));
    guarded_panic(|| {
        PpOcr::with_config(ModelPaths::from_dir(models, TIER), cfg)
            .map_err(|e| format!("PaddleOCR models: {e}"))
    })
}

pub(crate) fn models_ready(ctx: &OcrContext) -> Result<(), String> {
    ctx.model_store
        .models_dir(Engine::PpOcr, &ctx.resource_dirs)
        .map(|_| ())
}

fn as_meiki(lines: Vec<ppocr::TextLine>) -> Vec<meikiocr::TextLine> {
    lines
        .into_iter()
        .map(|line| meikiocr::TextLine {
            text: line.text,
            bbox: line.bbox,
            detection_confidence: line.detection_confidence,
            characters: line
                .characters
                .into_iter()
                .map(|c| meikiocr::Character {
                    character: c.character,
                    bbox: c.bbox,
                    confidence: c.confidence,
                })
                .collect(),
            is_vertical: line.is_vertical,
        })
        .collect()
}

fn read(ctx: &OcrContext, image: &image::RgbImage) -> Result<(Vec<ppocr::TextLine>, Value), ReadError> {
    let mut engine = ctx
        .pp_state
        .0
        .lock()
        .map_err(|_| ReadError::Inference("PaddleOCR worker unavailable".into()))?;
    if engine.is_none() {
        *engine = Some(load_engine(ctx).map_err(|reason| {
            ReadError::Unavailable(format!("PaddleOCR is not ready: {reason}"))
        })?);
    }
    let engine = engine
        .as_mut()
        .ok_or_else(|| ReadError::Inference("PaddleOCR initialization failed".into()))?;
    let _serial = (engine.backend_info().selected == Backend::DirectMl)
        .then(|| meiki_ocr::DIRECTML_RUN.lock().unwrap_or_else(|p| p.into_inner()));
    let mut lines = guarded_panic(|| {
        engine
            .ocr(image, OcrOptions::default())
            .map_err(|e| format!("PaddleOCR inference: {e}"))
    })
    .map_err(ReadError::Inference)?;
    ppocr::japanese::fix_lines(&mut lines);
    let backend = serde_json::to_value(engine.backend_info()).unwrap_or(Value::Null);
    Ok((lines, backend))
}

pub(crate) fn read_lines(
    ctx: &OcrContext,
    image: &image::RgbImage,
) -> Result<(Vec<meikiocr::TextLine>, Value), ReadError> {
    read(ctx, image).map(|(lines, backend)| (as_meiki(lines), backend))
}

pub(crate) fn runs_on_cpu(backend: &Value) -> bool {
    serde_json::to_value(Backend::Cpu).is_ok_and(|cpu| backend["selected"] == cpu)
}

pub(crate) fn scan_result(lines: &[meikiocr::TextLine], backend: Value) -> Value {
    let mut result = meiki_ocr::annotations(lines, "ppocr");
    result["backend"] = backend;
    result
}

pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
    let rgb = image.rgb().map_err(|e| format!("PaddleOCR {e}"))?;
    let (lines, backend) = read(ctx, &rgb).map_err(|e| match e {
        ReadError::Unavailable(reason) | ReadError::Inference(reason) => reason,
    })?;
    Ok(scan_result(&as_meiki(lines), backend))
}
