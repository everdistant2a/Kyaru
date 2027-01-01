//! Chrome Screen AI engine driver wrapping `crates/kimochi-screenai` and spawning
//! `kimochi-screenai-worker`. Ported from `KimochiApp/kimochi` (`src-tauri/src/screen_ai.rs`).

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use kimochi_screenai::{
    client::Worker,
    locate::{self, Arch, Component, Env},
    proto::{self, Direction, Line},
    wire::{self, Request},
};
use serde_json::{json, Value};

use super::model_store::{self, Engine};
use super::ocr_resize::{self, Filter};
use super::ocr_result::OcrImage;
use super::OcrContext;

const STARTUP: Duration = Duration::from_secs(60);
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub component: Component,
    pub source: String,
    pub arch: Arch,
}

impl Found {
    fn label(&self) -> String {
        match self.source.as_str() {
            "downloaded" => "Kyaru's download".into(),
            "shared" => "the copy in ~/.config/screen_ai".into(),
            browser => format!("{browser}'s copy"),
        }
    }
}

struct Running {
    dir: PathBuf,
    worker: Worker,
}

static FAILED: Mutex<Option<(PathBuf, String)>> = Mutex::new(None);
static COMPONENT: Mutex<Option<Found>> = Mutex::new(None);
static WORKER: Mutex<Option<Running>> = Mutex::new(None);

fn failed_reason(dir: &Path) -> Option<String> {
    FAILED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .filter(|(failed, _)| failed == dir)
        .map(|(_, reason)| reason.clone())
}

fn runnable(arch: Arch) -> bool {
    arch == Arch::current() || (cfg!(windows) && matches!(arch, Arch::X64 | Arch::Arm64))
}

fn library_arch(component: &Component) -> Option<Arch> {
    let library = component.dir.join(locate::library_name(std::env::consts::OS));
    let archs = locate::library_architectures(&library);
    if archs.contains(&Arch::current()) {
        return Some(Arch::current());
    }
    archs.into_iter().find(|a| runnable(*a))
}

fn found(component: Component, source: &str) -> Option<Found> {
    let arch = library_arch(&component)?;
    failed_reason(&component.dir)
        .is_none()
        .then(|| Found {
            component,
            source: source.into(),
            arch,
        })
}

/// A Screen AI copy installed by owocr (`~/.config/screen_ai`) or a Chromium browser.
pub fn browser_copy() -> Option<Found> {
    let env = Env::current();
    let os = env.os.clone();
    let shared = locate::shared_config_root(&env)
        .and_then(|root| locate::package_in(&root, &os))
        .and_then(|c| found(c, "shared"));
    shared.or_else(|| {
        locate::browser_roots(&env)
            .into_iter()
            .filter_map(|root| locate::newest_in(&root.dir, &os).and_then(|c| found(c, root.browser)))
            .next()
    })
}

fn downloaded(ctx: &OcrContext) -> Option<Found> {
    let dir = ctx
        .model_store
        .models_dir(Engine::ScreenAi, &ctx.resource_dirs)
        .ok()?;
    let file = model_store::manifest().engine(Engine::ScreenAi).files.first()?;
    let package = locate::package_in(&file.installed(&dir), std::env::consts::OS)?;
    found(package, "downloaded")
}

fn lookup(ctx: &OcrContext, refresh: bool) -> Result<Found, String> {
    let mut cached = COMPONENT.lock().unwrap_or_else(|p| p.into_inner());
    if refresh || cached.is_none() {
        *cached = downloaded(ctx).or_else(browser_copy);
    }
    cached.clone().ok_or_else(|| missing_reason(ctx))
}

pub fn component(ctx: &OcrContext) -> Result<Found, String> {
    lookup(ctx, false)
}

pub fn is_available(ctx: &OcrContext) -> bool {
    let Ok(found) = lookup(ctx, false) else {
        return false;
    };
    worker_program(ctx, found.arch).is_ok()
}

fn missing_reason(ctx: &OcrContext) -> String {
    if let Some(reason) = FAILED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(|(_, r)| r.clone())
    {
        return reason;
    }
    if !model_store::manifest().engine(Engine::ScreenAi).offered() {
        return format!(
            "Google does not publish Screen AI for {} on {}.",
            os_name(),
            Arch::current().name()
        );
    }
    ctx.model_store
        .models_dir(Engine::ScreenAi, &ctx.resource_dirs)
        .err()
        .filter(|reason| reason != "Model not downloaded")
        .unwrap_or_else(|| {
            "Screen AI is not on this computer yet. Download it from Google, or let Chrome fetch it (chrome://components).".into()
        })
}

fn os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        _ => "Linux",
    }
}

fn worker_program(ctx: &OcrContext, arch: Arch) -> Result<PathBuf, String> {
    let name = if cfg!(windows) {
        format!(
            "kimochi-screenai-{}.exe",
            if arch == Arch::Arm64 { "arm64" } else { "x64" }
        )
    } else {
        "kimochi-screenai-worker".to_string()
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(&name));
        }
    }
    for res in &ctx.resource_dirs {
        candidates.push(res.join("screenai").join(&name));
        candidates.push(res.join(&name));
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("screenai")
            .join(&name),
    );
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| format!("The Screen AI helper ({name}) is missing."))
}

pub fn unload() {
    *WORKER.lock().unwrap_or_else(|p| p.into_inner()) = None;
    *COMPONENT.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

fn start(ctx: &OcrContext, found: &Found) -> Result<Worker, String> {
    let program = worker_program(ctx, found.arch)?;
    Worker::start(&program, &found.component.dir, STARTUP, |command| {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(not(windows))]
        let _ = command;
    })
    .map_err(|e| {
        let reason = format!("Screen AI from {} could not start: {e}", found.label());
        *FAILED.lock().unwrap_or_else(|p| p.into_inner()) =
            Some((found.component.dir.clone(), reason.clone()));
        *COMPONENT.lock().unwrap_or_else(|p| p.into_inner()) = None;
        reason
    })
}

fn worker<'a>(
    ctx: &OcrContext,
    slot: &'a mut Option<Running>,
    found: &Found,
) -> Result<&'a mut Worker, String> {
    if slot.as_ref().is_some_and(|r| r.dir != found.component.dir) {
        *slot = None;
    }
    if slot.is_none() {
        *slot = Some(Running {
            dir: found.component.dir.clone(),
            worker: start(ctx, found)?,
        });
    }
    Ok(&mut slot.as_mut().expect("just started").worker)
}

fn fit(width: u32, height: u32, max: u32) -> f64 {
    let longest = width.max(height);
    if longest <= max || max == 0 {
        1.0
    } else {
        f64::from(max) / f64::from(longest)
    }
}

struct Grey {
    pixels: Vec<u8>,
    width: u32,
    height: u32,
}

impl Grey {
    fn of(data: &[u8], width: u32, height: u32, stride: usize, channels: usize, scale: f64) -> Self {
        if scale == 1.0 {
            let mut pixels = Vec::with_capacity(width as usize * height as usize);
            for row in data.chunks(stride).take(height as usize) {
                let row = &row[..width as usize * channels];
                match channels {
                    3 => pixels.extend(
                        row.as_chunks::<3>()
                            .0
                            .iter()
                            .map(|&[r, g, b]| wire::grey(r, g, b)),
                    ),
                    4 => pixels.extend(
                        row.as_chunks::<4>()
                            .0
                            .iter()
                            .map(|&[r, g, b, _]| wire::grey(r, g, b)),
                    ),
                    _ => unreachable!("RGB or RGBA"),
                }
            }
            return Self {
                pixels,
                width,
                height,
            };
        }
        let size = |n| ((f64::from(n) * scale).floor() as u32).max(1);
        let target = (size(width), size(height));
        let pixels = match channels {
            3 => ocr_resize::resize(data, (width, height), stride, target, Filter::Triangle, |[r, g, b]| {
                [wire::grey(r, g, b)]
            }),
            4 => ocr_resize::resize(
                data,
                (width, height),
                stride,
                target,
                Filter::Triangle,
                |[r, g, b, _]| [wire::grey(r, g, b)],
            ),
            _ => unreachable!("RGB or RGBA"),
        };
        Self {
            pixels,
            width: target.0,
            height: target.1,
        }
    }

    fn request(&self) -> Request {
        Request {
            width: self.width,
            height: self.height,
            flags: wire::FLAG_GREY,
        }
    }

    fn rows(&self) -> std::slice::ChunksExact<'_, u8> {
        self.pixels.chunks_exact(self.width as usize)
    }
}

pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
    let found = component(ctx)?;
    let frame = image.frame();
    let info = &frame.info;
    let stride = info.stride.max(info.width as usize * 4);
    if frame.pixels.len() >= stride.saturating_mul(info.height as usize) {
        recognize_rows(ctx, &found, &frame.pixels, info.width, info.height, stride, 4)
    } else {
        let rgb = image.rgb()?;
        recognize_rgb(ctx, rgb)
    }
}

pub(crate) fn recognize_rgb(ctx: &OcrContext, image: image::RgbImage) -> Result<Value, String> {
    let found = component(ctx)?;
    let (width, height) = image.dimensions();
    recognize_rows(ctx, &found, image.as_raw(), width, height, width as usize * 3, 3)
}

fn recognize_rows(
    ctx: &OcrContext,
    found: &Found,
    data: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    channels: usize,
) -> Result<Value, String> {
    if width == 0 || height == 0 {
        return Ok(value_from_lines(&[], 1.0, width, height));
    }
    let mut slot = WORKER.lock().unwrap_or_else(|p| p.into_inner());
    let running = worker(ctx, &mut slot, found)?;
    let scale = fit(width, height, running.ready.max_dimension);
    let grey = Grey::of(data, width, height, stride, channels, scale);
    let request = grey.request();
    let back = f64::from(width) / f64::from(request.width);
    match running.recognize(request, grey.rows(), TIMEOUT) {
        Ok(bytes) => {
            drop(slot);
            let lines = proto::decode(&bytes)?;
            Ok(value_from_lines(&lines, back, width, height))
        }
        Err(e) => {
            *slot = None;
            *COMPONENT.lock().unwrap_or_else(|p| p.into_inner()) = None;
            Err(format!("Screen AI: {e}"))
        }
    }
}

fn is_text(line: &Line) -> bool {
    matches!(line.content_type, 0 | 1) && !line.text.trim().is_empty()
}

fn frame_corners(rect: &proto::Rect, back: f64, width: u32, height: u32) -> [[f64; 2]; 4] {
    let (w, h) = (f64::from(width), f64::from(height));
    rect.corners()
        .map(|[x, y]| [(x * back).clamp(0.0, w), (y * back).clamp(0.0, h)])
}

fn bounds(corners: &[[f64; 2]]) -> Option<[f64; 4]> {
    let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for [x, y] in corners {
        b = [b[0].min(*x), b[1].min(*y), b[2].max(*x), b[3].max(*y)];
    }
    (b[2] > b[0] && b[3] > b[1]).then_some(b)
}

fn line_segments(line: &Line, back: f64, width: u32, height: u32) -> Vec<Value> {
    line.words
        .iter()
        .flat_map(|word| {
            let parts: Vec<(&str, &proto::Rect)> = if word.symbols.is_empty() {
                vec![(word.text.as_str(), &word.bounding_box)]
            } else {
                word.symbols
                    .iter()
                    .map(|s| (s.text.as_str(), &s.bounding_box))
                    .collect()
            };
            parts
                .into_iter()
                .filter_map(|(text, rect)| {
                    let text = text.trim();
                    let bbox = bounds(&frame_corners(rect, back, width, height))?;
                    (!text.is_empty()).then(|| json!({"text": text, "bbox": bbox}))
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn value_from_lines(lines: &[Line], back: f64, width: u32, height: u32) -> Value {
    let mut groups = Vec::new();
    let mut annotations = Vec::new();
    let mut texts = Vec::new();
    let mut paragraphs: Vec<Vec<&Line>> = Vec::new();
    for line in lines.iter().filter(|l| is_text(l)) {
        match paragraphs.last_mut() {
            Some(last)
                if last[0].block_id == line.block_id
                    && last[0].paragraph_id == line.paragraph_id =>
            {
                last.push(line)
            }
            _ => paragraphs.push(vec![line]),
        }
    }
    for (index, paragraph) in paragraphs.iter().enumerate() {
        let id = format!("screenai-paragraph-{index}");
        let placed: Vec<(&Line, [[f64; 2]; 4])> = paragraph
            .iter()
            .map(|line| (*line, frame_corners(&line.bounding_box, back, width, height)))
            .filter(|(_, corners)| bounds(corners).is_some())
            .collect();
        let text = paragraph
            .iter()
            .map(|l| l.text.trim())
            .collect::<Vec<_>>()
            .join("\n");
        texts.push(text.clone());
        if placed.is_empty() {
            continue;
        }
        let vertical = placed.iter().all(|(line, corners)| {
            line.direction == Direction::TopToBottom
                || (line.direction == Direction::Unspecified
                    && bounds(corners).is_some_and(|b| {
                        line.text.trim().chars().count() > 1 && b[3] - b[1] > (b[2] - b[0]) * 1.5
                    }))
        });
        let orientation = if vertical { "vertical" } else { "horizontal" };
        let polygons: Vec<[[f64; 2]; 4]> = placed.iter().map(|(_, c)| *c).collect();
        let segments: Vec<Vec<Value>> = placed
            .iter()
            .map(|(line, _)| line_segments(line, back, width, height))
            .collect();
        let bbox = bounds(&polygons.concat());
        let confidence = placed
            .iter()
            .map(|(l, _)| f64::from(l.confidence))
            .fold(f64::INFINITY, f64::min);
        groups.push(json!({
            "id": id,
            "text": text,
            "bbox": bbox,
            "orientation": orientation,
            "confidence": confidence,
            "linePolygons": polygons,
            "lineSegments": segments,
        }));
        for (line, polygon) in &placed {
            annotations.push(json!({
                "description": line.text.trim(),
                "boundingPoly": {"vertices": polygon.iter().map(|[x, y]| json!({"x": x, "y": y})).collect::<Vec<_>>()},
                "orientation": orientation,
                "isVertical": vertical,
                "granularity": "line",
                "groupId": id,
                "confidence": line.confidence,
            }));
        }
    }
    let text = texts.join("\n");
    if !annotations.is_empty() {
        annotations.insert(
            0,
            json!({
                "description": text,
                "granularity": "aggregate",
                "boundingPoly": {"vertices": [
                    {"x": 0, "y": 0}, {"x": width, "y": 0},
                    {"x": width, "y": height}, {"x": 0, "y": height}
                ]}
            }),
        );
    }
    json!({
        "fullText": text,
        "textAnnotations": annotations,
        "groups": groups,
        "engine": "screenai",
        "geometry": !annotations.is_empty(),
    })
}
