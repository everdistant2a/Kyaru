//! MeikiOCR engine driver wrapping `crates/meikiocr`.
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/meiki_ocr.rs`), decoupled from `AppHandle`
//! and wired to Kyaru's on-demand `libonnxruntime` store (`model_store`).

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use meikiocr::{Backend, BackendInfo, Config, MeikiOcr, ModelPaths, OcrOptions, TextLine};
use serde_json::{json, Value};

use super::model_store::{self, Engine};
use super::ocr_result::{guarded_panic, OcrImage};
use super::OcrContext;

#[derive(Default)]
pub struct MeikiState(pub(crate) Mutex<Option<MeikiOcr>>);

impl MeikiState {
    pub fn unload(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

/// One DirectML inference at a time across every engine in the process.
pub(crate) static DIRECTML_RUN: Mutex<()> = Mutex::new(());

/// Set once an adapter accepts DirectML sessions but fails the first-inference probe.
static DIRECTML_REFUSED: AtomicBool = AtomicBool::new(false);

fn refused_directml(info: &BackendInfo) -> bool {
    info.selected == Backend::Cpu
        && info
            .fallback_reasons
            .iter()
            .any(|r| r.starts_with("DirectMl"))
}

/// CPU threads for an ONNX Runtime session; `None` keeps ONNX Runtime's default.
pub(crate) fn cpu_threads() -> Option<usize> {
    for var in ["KYARU_OCR_THREADS", "KIMOCHI_OCR_THREADS"] {
        if let Some(n) = std::env::var(var)
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
        {
            return (n > 0).then_some(n);
        }
    }
    if !cfg!(any(target_os = "linux", target_os = "windows")) {
        return None;
    }
    let logical = std::thread::available_parallelism().map_or(2, |n| n.get());
    Some((logical / 2).clamp(1, 6))
}

/// `KYARU_OCR_CPU=1` / `KIMOCHI_OCR_CPU=1` forces CPU execution on all local engines.
pub(crate) fn force_cpu() -> bool {
    std::env::var_os("KYARU_OCR_CPU").is_some() || std::env::var_os("KIMOCHI_OCR_CPU").is_some()
}

pub(crate) fn models_ready(ctx: &OcrContext) -> Result<PathBuf, String> {
    ctx.model_store.models_dir(Engine::Meiki, &ctx.resource_dirs)
}

pub(crate) fn runtime_available(ctx: &OcrContext) -> Result<PathBuf, String> {
    model_store::resolve_onnx_runtime_library(ctx.model_store.root(), &ctx.resource_dirs)
        .ok_or_else(|| "ONNX Runtime not downloaded yet".to_string())
}

/// Ensure ONNX Runtime is present (downloading on demand if needed) and initialized once.
pub(crate) fn ensure_onnx_runtime(ctx: &OcrContext) -> Result<(), String> {
    let library = ctx
        .model_store
        .ensure_onnx_runtime_blocking(&ctx.resource_dirs)?;
    model_store::initialize_onnx_runtime_from(&library)
}

/// Build a fresh `MeikiOcr` instance (used both by `MeikiState` and by the dedicated
/// `TextObserver` worker thread so manual scans never starve observer ticks).
pub(crate) fn load_engine(ctx: &OcrContext, models_dir: &Path) -> Result<MeikiOcr, String> {
    ensure_onnx_runtime(ctx)?;
    let models = ModelPaths::from_dir(models_dir);
    let config = Config {
        backend: if DIRECTML_REFUSED.load(Ordering::Relaxed) || force_cpu() {
            Backend::Cpu
        } else {
            Backend::Auto
        },
        intra_threads: cpu_threads(),
        ..Config::default()
    };
    let engine = guarded_panic(|| {
        MeikiOcr::with_config(models, config).map_err(|e| format!("MeikiOCR models: {e}"))
    })?;
    if refused_directml(engine.backend_info()) {
        DIRECTML_REFUSED.store(true, Ordering::Relaxed);
    }
    Ok(engine)
}

/// Detection plus recognition on one RGB image, serialized on DirectML.
pub(crate) fn infer(engine: &mut MeikiOcr, image: &image::RgbImage) -> Result<Vec<TextLine>, String> {
    let _serial = (engine.backend_info().selected == Backend::DirectMl)
        .then(|| DIRECTML_RUN.lock().unwrap_or_else(|p| p.into_inner()));
    guarded_panic(|| {
        engine
            .ocr(image, OcrOptions::default())
            .map_err(|e| format!("MeikiOCR inference: {e}"))
    })
}

/// Manual scan entry point sharing `ctx.meiki_state`.
pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
    let rgb = image.rgb().map_err(|e| format!("MeikiOCR {e}"))?;
    let models_dir = models_ready(ctx).map_err(|reason| format!("MeikiOCR is not ready: {reason}"))?;
    let mut slot = ctx
        .meiki_state
        .0
        .lock()
        .map_err(|_| "MeikiOCR worker unavailable".to_string())?;
    if slot.is_none() {
        *slot = Some(load_engine(ctx, &models_dir)?);
    }
    let engine = slot.as_mut().ok_or("MeikiOCR initialization failed")?;
    let lines = infer(engine, &rgb)?;
    Ok(scan_result(&lines, engine))
}

pub(crate) fn scan_result(lines: &[TextLine], engine: &MeikiOcr) -> Value {
    let mut result = annotations(lines, "meikiocr");
    result["backend"] = serde_json::to_value(engine.backend_info()).unwrap_or(Value::Null);
    result
}

/// Kimochi's cloud-compatible annotation contract in capture pixel coordinates.
pub(crate) fn annotations(lines: &[TextLine], engine: &str) -> Value {
    let nonempty: Vec<_> = lines.iter().filter(|l| !l.text.is_empty()).collect();
    let text = nonempty
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let mut annotations: Vec<_> = nonempty
        .iter()
        .map(|line| {
            let [x1, y1, x2, y2] = line.bbox;
            json!({
                "description": line.text,
                "boundingPoly": {"vertices": [
                    {"x": x1, "y": y1}, {"x": x2, "y": y1},
                    {"x": x2, "y": y2}, {"x": x1, "y": y2}
                ]},
                "isVertical": line.is_vertical,
                "characters": line.characters,
                "confidence": line.detection_confidence,
            })
        })
        .collect();
    if !nonempty.is_empty() {
        let left = nonempty.iter().map(|l| l.bbox[0]).min().unwrap_or(0);
        let top = nonempty.iter().map(|l| l.bbox[1]).min().unwrap_or(0);
        let right = nonempty.iter().map(|l| l.bbox[2]).max().unwrap_or(0);
        let bottom = nonempty.iter().map(|l| l.bbox[3]).max().unwrap_or(0);
        annotations.insert(
            0,
            json!({
                "description": text,
                "granularity": "aggregate",
                "boundingPoly": {"vertices": [
                    {"x": left, "y": top}, {"x": right, "y": top},
                    {"x": right, "y": bottom}, {"x": left, "y": bottom}
                ]}
            }),
        );
    }
    json!({"fullText": text, "textAnnotations": annotations, "engine": engine})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_failed_directml_probe_pins_later_engines_to_cpu() {
        let info = |selected, reasons: &[&str]| BackendInfo {
            requested: Backend::Auto,
            selected,
            fallback_reasons: reasons.iter().map(|r| r.to_string()).collect(),
        };
        let probe = "DirectMl: model contract: DirectML detection inference probe failed";
        assert!(refused_directml(&info(Backend::Cpu, &[probe])));
        assert!(!refused_directml(&info(Backend::Cpu, &[])));
        assert!(!refused_directml(&info(Backend::DirectMl, &[])));
        assert!(!refused_directml(&info(
            Backend::Cpu,
            &["Cuda: provider unavailable"]
        )));
    }
}
