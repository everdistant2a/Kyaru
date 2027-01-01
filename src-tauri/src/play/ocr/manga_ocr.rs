//! Manga OCR (Comic Text Detector + Manga OCR) engine driver wrapping `crates/mangaocr`.
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/manga_ocr.rs`).

use std::path::Path;
use std::sync::Mutex;

#[cfg(not(target_os = "macos"))]
use std::sync::atomic::{AtomicBool, Ordering};

use mangaocr::{
    Backend, ComicTextDetector, DetectedGroup, DetectionOptions, MangaOcr, ModelPaths, OcrOptions,
    Orientation, PageDetector, PageResult, TextMask,
};
use serde_json::{json, Value};

use super::model_store::Engine;
use super::ocr_result::OcrImage;
use super::OcrContext;

#[cfg(not(target_os = "macos"))]
use super::meiki_ocr;
#[cfg(not(target_os = "macos"))]
use super::ocr_result::guarded_panic;

#[allow(clippy::large_enum_variant)]
enum PageEngine {
    Candle {
        recognizer: MangaOcr,
        detector: ComicTextDetector,
    },
    #[cfg(not(target_os = "macos"))]
    Onnx {
        page: mangaocr::onnx::OnnxPage,
        fallback: Vec<String>,
    },
}

#[derive(Default)]
pub struct MangaState(Mutex<Option<PageEngine>>);

impl MangaState {
    pub fn unload(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
        #[cfg(target_os = "linux")]
        // SAFETY: malloc_trim only returns free heap pages to the OS.
        unsafe {
            libc::malloc_trim(0);
        }
    }
}

#[cfg(not(target_os = "macos"))]
static DIRECTML_REFUSED: AtomicBool = AtomicBool::new(false);

#[cfg(not(target_os = "macos"))]
fn load_onnx(ctx: &OcrContext, root: &Path) -> Result<PageEngine, String> {
    use mangaocr::onnx::{OnnxPage, Provider};
    meiki_ocr::ensure_onnx_runtime(ctx)?;
    let paths = ModelPaths::from_dir(root);
    let detector = root.join("comic-text-detector.onnx");
    let beams = OcrOptions::default().beam_width;
    let mut fallback = Vec::new();
    if cfg!(target_os = "windows") && !DIRECTML_REFUSED.load(Ordering::Relaxed) {
        match guarded_panic(|| {
            OnnxPage::new(&paths, &detector, Provider::DirectMl, beams).map_err(|e| e.to_string())
        }) {
            Ok(page) => return Ok(PageEngine::Onnx { page, fallback }),
            Err(e) => {
                DIRECTML_REFUSED.store(true, Ordering::Relaxed);
                fallback.push(format!("DirectML: {e}"));
            }
        }
    }
    let page = guarded_panic(|| {
        OnnxPage::new(&paths, &detector, Provider::Cpu, beams).map_err(|e| e.to_string())
    })?;
    Ok(PageEngine::Onnx { page, fallback })
}

fn load_candle(root: &Path) -> Result<PageEngine, String> {
    Ok(PageEngine::Candle {
        recognizer: MangaOcr::new(ModelPaths::from_dir(root))
            .map_err(|e| format!("Manga OCR models: {e}"))?,
        detector: ComicTextDetector::new(root.join("comic-text-detector.onnx"), Backend::Auto)
            .map_err(|e| format!("Comic detector model: {e}"))?,
    })
}

fn load(ctx: &OcrContext, root: &Path) -> Result<PageEngine, String> {
    #[cfg(not(target_os = "macos"))]
    match load_onnx(ctx, root) {
        Ok(engine) => return Ok(engine),
        Err(e) => eprintln!("Manga OCR: ONNX Runtime unavailable, using Candle: {e}"),
    }
    #[cfg(target_os = "macos")]
    let _ = ctx;
    load_candle(root)
}

pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
    let rgb = image.rgb().map_err(|e| format!("Manga OCR {e}"))?;
    let root = ctx
        .model_store
        .models_dir(Engine::Manga, &ctx.resource_dirs)
        .map_err(|reason| format!("Manga OCR is not ready: {reason}"))?;
    let mut engine = ctx
        .manga_state
        .0
        .lock()
        .map_err(|_| "Manga OCR worker unavailable".to_string())?;
    if engine.is_none() {
        *engine = Some(load(ctx, &root)?);
    }
    let (page, backend) = read(ctx, &root, &mut engine, &rgb)?;
    let mut value = response(page);
    value["backend"] = backend;
    Ok(value)
}

#[cfg_attr(target_os = "macos", allow(unused_variables))]
fn read(
    ctx: &OcrContext,
    root: &Path,
    engine: &mut Option<PageEngine>,
    image: &image::RgbImage,
) -> Result<(PageResult, Value), String> {
    let (options, detection) = (OcrOptions::default(), DetectionOptions::default());
    #[allow(clippy::let_unit_value)]
    let directml_error = match engine.as_mut().ok_or("Manga OCR initialization failed")? {
        PageEngine::Candle {
            recognizer,
            detector,
        } => {
            let page = recognizer
                .recognize_region(image, &mut Rows(detector), &options, &detection)
                .map_err(|e| format!("Manga page inference: {e}"))?;
            let backend =
                serde_json::to_value(recognizer.backend_info()).map_err(|e| e.to_string())?;
            return Ok((page, backend));
        }
        #[cfg(not(target_os = "macos"))]
        PageEngine::Onnx { page, fallback } => {
            use mangaocr::onnx::Provider;
            let provider = page.provider();
            let result = {
                let _serial = (provider == Provider::DirectMl)
                    .then(|| meiki_ocr::DIRECTML_RUN.lock().unwrap_or_else(|p| p.into_inner()));
                guarded_panic(|| {
                    let mangaocr::onnx::OnnxPage {
                        detector, reader, ..
                    } = page;
                    mangaocr::read_region(reader, image, &mut Rows(detector), &options, &detection)
                        .map_err(|e| e.to_string())
                })
            };
            let backend = json!({
                "runtime": "onnxruntime",
                "requested": "Auto",
                "selected": provider,
                "fallback_reasons": fallback,
            });
            match result {
                Ok(result) => return Ok((result, backend)),
                Err(e) if provider != Provider::DirectMl => {
                    return Err(format!("Manga page inference: {e}"))
                }
                Err(e) => e,
            }
        }
    };
    #[cfg(not(target_os = "macos"))]
    {
        DIRECTML_REFUSED.store(true, Ordering::Relaxed);
        *engine = Some(load(ctx, root)?);
        if let Some(PageEngine::Onnx { fallback, .. }) = engine.as_mut() {
            fallback.push(format!("DirectML inference: {directml_error}"));
        }
        read(ctx, root, engine, image)
    }
}

struct Rows<'a, D: PageDetector + ?Sized>(&'a mut D);

impl<D: PageDetector + ?Sized> PageDetector for Rows<'_, D> {
    fn detect_page(
        &mut self,
        image: &image::RgbImage,
        options: &DetectionOptions,
    ) -> mangaocr::Result<Vec<DetectedGroup>> {
        Ok(self.detect_page_with_mask(image, options)?.0)
    }
    fn detect_page_with_mask(
        &mut self,
        image: &image::RgbImage,
        options: &DetectionOptions,
    ) -> mangaocr::Result<(Vec<DetectedGroup>, Option<TextMask>)> {
        let (groups, mask) = self.0.detect_page_with_mask(image, options)?;
        Ok((join_rows(groups), mask))
    }
}

fn join_rows(groups: Vec<DetectedGroup>) -> Vec<DetectedGroup> {
    let horizontal = |g: &DetectedGroup| matches!(g.orientation, Orientation::Horizontal);
    let shares_row = |a: &DetectedGroup, b: &DetectedGroup| {
        a.line_polygons
            .iter()
            .any(|p| b.line_polygons.iter().any(|q| same_row(quad_rect(p), quad_rect(q))))
    };
    let mut out: Vec<DetectedGroup> = Vec::with_capacity(groups.len());
    for group in groups {
        match out
            .iter_mut()
            .find(|o| horizontal(o) && horizontal(&group) && shares_row(o, &group))
        {
            Some(o) => {
                let lines = (o.line_polygons.len() + group.line_polygons.len()) as f32;
                o.font_size = (o.font_size * o.line_polygons.len() as f32
                    + group.font_size * group.line_polygons.len() as f32)
                    / lines.max(1.0);
                o.bbox = [
                    o.bbox[0].min(group.bbox[0]),
                    o.bbox[1].min(group.bbox[1]),
                    o.bbox[2].max(group.bbox[2]),
                    o.bbox[3].max(group.bbox[3]),
                ];
                o.confidence = o.confidence.max(group.confidence);
                o.line_polygons.extend(group.line_polygons);
            }
            None => out.push(group),
        }
    }
    for group in out
        .iter_mut()
        .filter(|g| matches!(g.orientation, Orientation::Horizontal))
    {
        group.line_polygons = rows(&group.line_polygons);
    }
    out
}

fn quad_rect(q: &[[u32; 2]; 4]) -> [u32; 4] {
    let xs = q.map(|p| p[0]);
    let ys = q.map(|p| p[1]);
    [
        *xs.iter().min().unwrap(),
        *ys.iter().min().unwrap(),
        *xs.iter().max().unwrap(),
        *ys.iter().max().unwrap(),
    ]
}

fn same_row(a: [u32; 4], b: [u32; 4]) -> bool {
    let (ha, hb) = ((a[3] - a[1]) as f64, (b[3] - b[1]) as f64);
    let overlap = a[3].min(b[3]) as f64 - a[1].max(b[1]) as f64;
    let gap = a[0].max(b[0]) as f64 - a[2].min(b[2]) as f64;
    overlap >= 0.6 * ha.min(hb) && gap <= 0.5 * ha.max(hb)
}

fn rows(lines: &[[[u32; 2]; 4]]) -> Vec<[[u32; 2]; 4]> {
    let mut rects: Vec<[u32; 4]> = lines.iter().map(quad_rect).collect();
    let mut joined = false;
    'again: loop {
        for i in 0..rects.len() {
            for j in i + 1..rects.len() {
                if same_row(rects[i], rects[j]) {
                    let (a, b) = (rects[i], rects.remove(j));
                    rects[i] = [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])];
                    joined = true;
                    continue 'again;
                }
            }
        }
        break;
    }
    if !joined {
        return lines.to_vec();
    }
    rects.sort_by_key(|r| (r[1], r[0]));
    rects
        .into_iter()
        .map(|[l, t, r, b]| [[l, t], [r, t], [r, b], [l, b]])
        .collect()
}

fn ellipses(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut dots = 0usize;
    let flush = |out: &mut String, dots: usize| match dots {
        0 => {}
        1 => out.push('．'),
        2 => out.push('‥'),
        n => out.extend(std::iter::repeat_n('…', (n + 1).div_ceil(3).max(1))),
    };
    for c in text.chars() {
        if c == '．' {
            dots += 1;
        } else {
            flush(&mut out, dots);
            dots = 0;
            out.push(c);
        }
    }
    flush(&mut out, dots);
    out
}

fn response(mut page: PageResult) -> Value {
    for group in &mut page.groups {
        group.recognition.text = ellipses(&group.recognition.text);
        for line in &mut group.lines {
            *line = ellipses(line);
        }
    }
    page.full_text = ellipses(&page.full_text);
    let groups: Vec<_> = page
        .groups
        .iter()
        .map(|g| {
            json!({
                "id": g.id,
                "text": g.recognition.text,
                "bbox": g.bbox,
                "orientation": g.orientation,
                "confidence": g.detection_confidence,
                "linePolygons": g.line_polygons,
                "lines": g.lines,
                "fontSize": g.font_size,
                "recognition": g.recognition,
            })
        })
        .collect();
    let mut annotations = Vec::new();
    for g in &page.groups {
        let [x1, y1, x2, y2] = g.bbox;
        annotations.push(json!({
            "description": g.recognition.text,
            "groupId": g.id,
            "granularity": "block",
            "orientation": g.orientation,
            "isVertical": matches!(g.orientation, mangaocr::Orientation::Vertical),
            "boundingPoly": {"vertices": [
                {"x": x1, "y": y1}, {"x": x2, "y": y1},
                {"x": x2, "y": y2}, {"x": x1, "y": y2}
            ]},
        }));
    }
    if let Some(first) = annotations.first() {
        annotations.insert(
            0,
            json!({
                "description": page.full_text,
                "granularity": "aggregate",
                "boundingPoly": first["boundingPoly"],
            }),
        );
    }
    json!({
        "schemaVersion": 1,
        "engine": "mangaocr",
        "groups": groups,
        "fullText": page.full_text,
        "textAnnotations": annotations,
        "geometry": !page.groups.is_empty(),
    })
}
