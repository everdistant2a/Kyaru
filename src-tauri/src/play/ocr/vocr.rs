//! VOCR6 (`textspot8` + `VOCR6.2_L_fast` + character LM beam decoder) engine driver
//! wrapping `crates/kimochi-vocr`. Ported from `KimochiApp/kimochi` (`src-tauri/src/vocr.rs`).

use std::sync::Mutex;

use kimochi_vocr::{Config, ModelPaths, Vocr};
use serde_json::{json, Value};

use super::meiki_ocr;
use super::model_store::Engine;
use super::ocr_result::{guarded_panic, OcrImage};
use super::pp_ocr::ReadError;
use super::OcrContext;

pub(crate) const TIER: &str = "L";
pub(crate) const MODE: &str = "fast";

#[derive(Default)]
pub struct VocrState(Mutex<Option<Vocr>>);

impl VocrState {
    pub fn unload(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

fn load_engine(ctx: &OcrContext) -> Result<Vocr, String> {
    let models = ctx.model_store.models_dir(Engine::Vocr, &ctx.resource_dirs)?;
    meiki_ocr::ensure_onnx_runtime(ctx)?;
    guarded_panic(|| {
        let config = Config {
            japanese_only: false,
            ..Config::default()
        };
        Vocr::load(&ModelPaths::from_dir(models, TIER, MODE, true), config)
            .map_err(|e| format!("VOCR6 models: {e}"))
    })
}

pub(crate) fn models_ready(ctx: &OcrContext) -> Result<(), String> {
    ctx.model_store
        .models_dir(Engine::Vocr, &ctx.resource_dirs)
        .map(|_| ())
}

fn as_meiki(lines: &[kimochi_vocr::Line]) -> Vec<meikiocr::TextLine> {
    let px = |v: f32| v.round().max(0.0) as u32;
    lines
        .iter()
        .map(|line| {
            let (x, y, w, h) = line.bbox;
            let (x, y, w, h) = (
                x.max(0) as u32,
                y.max(0) as u32,
                w.max(0) as u32,
                h.max(0) as u32,
            );
            meikiocr::TextLine {
                text: line.text.clone(),
                bbox: [x, y, x + w, y + h],
                detection_confidence: Some(line.conf as f32 / 127.0),
                characters: line
                    .text_chars
                    .iter()
                    .filter_map(|c| {
                        let mut it = c.text.chars();
                        let (Some(character), None) = (it.next(), it.next()) else {
                            return None;
                        };
                        Some(meikiocr::Character {
                            character,
                            bbox: [px(c.x0), y, px(c.x1).max(px(c.x0)), y + h],
                            confidence: c.conf,
                        })
                    })
                    .collect(),
                is_vertical: false,
            }
        })
        .collect()
}

pub(crate) fn read_lines(
    ctx: &OcrContext,
    grey: &kimochi_vocr::Grey,
) -> Result<Vec<meikiocr::TextLine>, ReadError> {
    let mut engine = ctx
        .vocr_state
        .0
        .lock()
        .map_err(|_| ReadError::Inference("VOCR6 worker unavailable".into()))?;
    if engine.is_none() {
        *engine = Some(load_engine(ctx).map_err(|reason| {
            ReadError::Unavailable(format!("VOCR6 is not ready: {reason}"))
        })?);
    }
    let engine = engine
        .as_mut()
        .ok_or_else(|| ReadError::Inference("VOCR6 initialization failed".into()))?;
    let lines = guarded_panic(|| {
        engine
            .read_capture(grey)
            .map_err(|e| format!("VOCR6 inference: {e}"))
    })
    .map_err(ReadError::Inference)?;
    Ok(as_meiki(&lines))
}

pub(crate) fn scan_result(lines: &[meikiocr::TextLine]) -> Value {
    let mut result = meiki_ocr::annotations(lines, "vocr");
    result["backend"] = json!({"requested": "Cpu", "selected": "Cpu", "fallback_reasons": []});
    result
}

pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
    let grey = image.grey().map_err(|e| format!("VOCR6 {e}"))?;
    let lines = read_lines(ctx, &grey).map_err(|e| match e {
        ReadError::Unavailable(reason) | ReadError::Inference(reason) => reason,
    })?;
    Ok(scan_result(&lines))
}
