//! 1-slot latest-wins local `TextObserver` architecture ported from `KimochiApp/kimochi`
//! (`src-tauri/src/text_observer.rs`).
//!
//! - Dedicated 1-slot latest-wins worker thread per active observer (lazy load, never on startup)
//! - Generation + pixel-content-key matching so stale frames are dropped while identical static
//!   frames reuse results
//! - `RecentReads` ring cache so blinking dialogue cursors (`▼`) don't re-trigger inference every tick
//! - Clean `unsupported | stalled | busy | observe` status semantics

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex, MutexGuard},
    thread::JoinHandle,
    time::{Duration, Instant},
};

use kimochi_capture::{
    text::{join_lines, UnsupportedObserver},
    CaptureError, Frame, Observation, ObserverStatus, TextLine, TextObserver,
};
use serde_json::Value;

use super::incremental;
use super::meiki_ocr;
use super::ocr_result::{OcrImage, PANIC_PREFIX};
use super::pp_ocr::{self, ReadError};
use super::screen_ai;
use super::vocr;
use super::OcrContext;

#[cfg(target_os = "windows")]
use super::oneocr;

pub const DEFAULT_ENGINE: &str = if cfg!(target_os = "macos") {
    "livetext"
} else {
    "meikiocr"
};

/// How long one inference may run before the observer is reported `stalled`.
pub const STALL_AFTER: Duration = Duration::from_secs(30);

/// How many recent reads an engine observer keeps, by exact frame (`frame_key`).
const RECENT_READS: usize = 4;

/// Longest time `LatestWorker::submit` waits for a slow engine's answer.
const MAX_WAIT: Duration = Duration::from_secs(6);

trait Watcher: Send {
    fn status(&self) -> ObserverStatus;
    fn read(&mut self, image: &OcrImage, key: u64, timeout: Duration) -> kimochi_capture::Result<Observation>;
    fn close(&mut self);
}

struct Native<T>(T);

impl<T: TextObserver> Watcher for Native<T> {
    fn status(&self) -> ObserverStatus {
        self.0.status()
    }
    fn read(
        &mut self,
        image: &OcrImage,
        _: u64,
        timeout: Duration,
    ) -> kimochi_capture::Result<Observation> {
        self.0.observe(&image.frame(), timeout)
    }
    fn close(&mut self) {
        self.0.close();
    }
}

struct LastLook {
    key: u64,
    frame: Arc<Frame>,
    observation: Observation,
}

impl LastLook {
    fn matches(&self, key: u64, frame: &Frame) -> bool {
        let old = self.frame.as_ref();
        self.key == key
            && (std::ptr::eq(old, frame)
                || (old.info.source_id == frame.info.source_id
                    && old.info.crop_pixels == frame.info.crop_pixels
                    && old.info.width == frame.info.width
                    && old.info.height == frame.info.height
                    && old.info.stride == frame.info.stride
                    && old.pixels == frame.pixels))
    }
}

/// Manages active local text observers lazily on first use.
pub struct Observers {
    ctx: Arc<OcrContext>,
    current: &'static str,
    built: HashMap<&'static str, Box<dyn Watcher>>,
    last: Option<LastLook>,
}

impl Observers {
    pub fn new(ctx: Arc<OcrContext>) -> Self {
        Self {
            ctx,
            current: DEFAULT_ENGINE,
            built: HashMap::new(),
            last: None,
        }
    }

    pub fn select(&mut self, engine: &str) {
        let Some(engine) = known(engine) else {
            return;
        };
        let previous = std::mem::replace(&mut self.current, engine);
        if previous == engine || !self.built.contains_key(previous) {
            return;
        }
        self.last = None;
        self.close_engine(previous);
    }

    pub fn watching(&self) -> Option<&'static str> {
        self.built.contains_key(self.current).then_some(self.current)
    }

    pub fn close_engine(&mut self, engine: &str) {
        if engine == self.current {
            self.last = None;
        }
        if let Some(mut observer) = self.built.remove(engine) {
            observer.close();
        }
    }

    fn cached(&self, frame: &Frame, key: u64) -> Option<Observation> {
        let last = self.last.as_ref().filter(|last| last.matches(key, frame))?;
        let mut cached = last.observation.clone();
        cached.duration_ms = 0.0;
        Some(cached)
    }

    pub fn observe_captured(
        &mut self,
        image: &OcrImage,
        key: u64,
        timeout: Duration,
    ) -> kimochi_capture::Result<Observation> {
        let frame = image.frame();
        if let Some(cached) = self.cached(&frame, key) {
            return Ok(cached);
        }
        self.read_changed(image, key, timeout)
    }

    fn read_changed(
        &mut self,
        image: &OcrImage,
        key: u64,
        timeout: Duration,
    ) -> kimochi_capture::Result<Observation> {
        self.last = None;
        let (ctx, engine) = (&self.ctx, self.current);
        let observer = self
            .built
            .entry(engine)
            .or_insert_with(|| build(Arc::clone(ctx), engine));
        let read = observer.read(image, key, timeout)?;
        self.last = Some(LastLook {
            key,
            frame: image.frame(),
            observation: read.clone(),
        });
        Ok(read)
    }
}

impl TextObserver for Observers {
    fn status(&self) -> ObserverStatus {
        match self.built.get(self.current) {
            Some(observer) => observer.status(),
            None => build(Arc::clone(&self.ctx), self.current).status(),
        }
    }

    fn observe(&mut self, frame: &Frame, timeout: Duration) -> kimochi_capture::Result<Observation> {
        let key = frame_key(frame);
        if let Some(cached) = self.cached(frame, key) {
            return Ok(cached);
        }
        let owned = Frame {
            info: frame.info.clone(),
            pixels: frame.pixels.clone(),
        };
        let image = OcrImage::from_capture_frame(Arc::new(owned), chrono::Utc::now().timestamp_millis());
        self.read_changed(&image, key, timeout)
    }

    fn close(&mut self) {
        for observer in self.built.values_mut() {
            observer.close();
        }
        self.last = None;
        self.built.clear();
    }
}

fn known(engine: &str) -> Option<&'static str> {
    ["livetext", "ppocr", "meikiocr", "oneocr", "vocr", "screenai"]
        .into_iter()
        .find(|known| *known == engine)
}

fn build(ctx: Arc<OcrContext>, engine: &'static str) -> Box<dyn Watcher> {
    let unsupported = |detail: String| -> Box<dyn Watcher> {
        Box::new(Native(UnsupportedObserver::new(Box::leak(
            detail.into_boxed_str(),
        ))))
    };
    match engine {
        #[cfg(target_os = "macos")]
        "livetext" => {
            let mut observer = kimochi_capture::text::LiveTextObserver::new();
            observer.set_locales(vec!["ja-JP".to_string(), "en-US".to_string()]);
            Box::new(Native(observer))
        }
        "meikiocr" => match meiki_ocr::runtime_available(&ctx) {
            Ok(_) => Box::new(EngineObserver::meiki(ctx)),
            Err(reason) => unsupported(unavailable_detail("MeikiOCR", &reason)),
        },
        "ppocr" => Box::new(EngineObserver::paddle(ctx)),
        "vocr" => match meiki_ocr::runtime_available(&ctx) {
            Ok(_) => Box::new(EngineObserver::vocr(ctx)),
            Err(reason) => unsupported(unavailable_detail("VOCR6", &reason)),
        },
        "screenai" => Box::new(EngineObserver::screenai(ctx)),
        #[cfg(target_os = "windows")]
        "oneocr" => Box::new(EngineObserver::oneocr(ctx)),
        _ => unsupported(format!("Automatic scanning can't watch with {engine}.")),
    }
}

fn unavailable_detail(engine: &str, reason: &str) -> String {
    format!("Automatic scanning can't watch with {engine}: {reason}")
}

/// Ring cache of recent exact-pixel reads so blinking dialogue cursors (`▼`) don't re-trigger
/// inference every tick.
pub(crate) struct RecentReads<T> {
    scope: Option<(String, [u32; 4])>,
    reads: VecDeque<(u64, T)>,
}

impl<T: Clone> RecentReads<T> {
    pub(crate) fn new() -> Self {
        Self {
            scope: None,
            reads: VecDeque::with_capacity(RECENT_READS),
        }
    }

    pub(crate) fn enter(&mut self, frame: &Frame) {
        let scope = (frame.info.source_id.clone(), frame.info.crop_pixels);
        if self.scope.as_ref() != Some(&scope) {
            self.reads.clear();
            self.scope = Some(scope);
        }
    }

    pub(crate) fn get(&self, key: u64) -> Option<T> {
        self.reads
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, read)| read.clone())
    }

    pub(crate) fn put(&mut self, key: u64, read: T) {
        self.reads.retain(|(k, _)| *k != key);
        if self.reads.len() == RECENT_READS {
            self.reads.pop_front();
        }
        self.reads.push_back((key, read));
    }

    pub(crate) fn clear(&mut self) {
        self.reads.clear();
        self.scope = None;
    }
}

#[derive(Clone)]
struct Read {
    lines: Vec<TextLine>,
    duration_ms: f64,
    scan: Value,
    raw: Vec<meikiocr::TextLine>,
    partial: bool,
}

struct Request {
    image: OcrImage,
    plan: Option<incremental::Plan>,
}

fn read_planned(
    frame: &Frame,
    plan: Option<incremental::Plan>,
    mut read: impl FnMut(&image::RgbImage) -> Result<Vec<meikiocr::TextLine>, Failure>,
) -> Result<(Vec<meikiocr::TextLine>, bool), Failure> {
    let whole_image = || rgb_image(frame).map_err(|e| Failure::Inference(e.message));
    let Some(plan) = plan else {
        return read(&whole_image()?).map(|lines| (lines, false));
    };
    let (width, height) = (frame.info.width, frame.info.height);
    let regions = plan.regions.clone();
    let mut found = Vec::new();
    for &rect in &regions {
        let region = rgb_region(frame, rect).map_err(|e| Failure::Inference(e.message))?;
        found.extend(incremental::place(read(&region)?, rect, width, height));
    }
    let merged = incremental::merge(plan, found);
    Ok((merged, true))
}

static LAST_SCAN: Mutex<Option<(&'static str, u64, Value)>> = Mutex::new(None);

/// Watcher's cached full scan result for a frame whose content key matches `key`.
pub fn scan_for_key(key: u64) -> Option<(&'static str, Value)> {
    let last = LAST_SCAN.lock().unwrap_or_else(|p| p.into_inner());
    let (engine, cached_key, scan) = last.as_ref()?;
    (*cached_key == key).then(|| (*engine, scan.clone()))
}

#[derive(Clone)]
enum Failure {
    Unavailable(String),
    Inference(String),
}

type Answer = Result<Read, Failure>;
type Run = Box<dyn FnMut(Request) -> Answer + Send>;

/// Local OCR engine running on a dedicated 1-slot latest-wins worker thread.
pub struct EngineObserver {
    ctx: Arc<OcrContext>,
    engine: &'static str,
    name: &'static str,
    gate: fn(&OcrContext) -> Result<(), String>,
    make_run: fn(Arc<OcrContext>) -> Run,
    worker: Option<LatestWorker<Request, Answer>>,
    unsupported: Option<String>,
    timeouts: u32,
    regions: Option<(u32, u32)>,
    previous: Option<incremental::Previous>,
    partial_looks: u32,
    recent: RecentReads<Read>,
}

impl EngineObserver {
    fn new(
        ctx: Arc<OcrContext>,
        engine: &'static str,
        name: &'static str,
        gate: fn(&OcrContext) -> Result<(), String>,
        make_run: fn(Arc<OcrContext>) -> Run,
        regions: Option<(u32, u32)>,
    ) -> Self {
        Self {
            ctx,
            engine,
            name,
            gate,
            make_run,
            worker: None,
            unsupported: None,
            timeouts: 0,
            regions,
            previous: None,
            partial_looks: 0,
            recent: RecentReads::new(),
        }
    }

    /// MeikiOCR with its own dedicated `MeikiOcr` session so manual scans never starve ticks.
    pub fn meiki(ctx: Arc<OcrContext>) -> Self {
        Self::new(
            ctx,
            "meikiocr",
            "MeikiOCR",
            |ctx| meiki_ocr::models_ready(ctx).map(|_| ()),
            |ctx| {
                let mut engine = None;
                let mut failed: Option<String> = None;
                Box::new(move |Request { image, plan }| -> Answer {
                    if let Some(reason) = &failed {
                        return Err(Failure::Unavailable(reason.clone()));
                    }
                    if engine.is_none() {
                        let loaded = meiki_ocr::models_ready(&ctx)
                            .and_then(|dir| meiki_ocr::load_engine(&ctx, &dir));
                        match loaded {
                            Ok(loaded) => engine = Some(loaded),
                            Err(reason) => {
                                failed = Some(reason.clone());
                                return Err(Failure::Unavailable(reason));
                            }
                        }
                    }
                    let Some(meiki) = engine.as_mut() else {
                        return Err(Failure::Inference("MeikiOCR engine missing".into()));
                    };
                    let started = Instant::now();
                    let frame = image.frame();
                    let read = read_planned(&frame, plan, |part| {
                        meiki_ocr::infer(meiki, part).map_err(Failure::Inference)
                    });
                    match read {
                        Ok((lines, partial)) => Ok(Read {
                            lines: text_lines(&lines, frame.info.width, frame.info.height),
                            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                            scan: meiki_ocr::scan_result(&lines, meiki),
                            raw: lines,
                            partial,
                        }),
                        Err(Failure::Inference(e)) => {
                            if e.starts_with(PANIC_PREFIX) {
                                engine = None;
                            }
                            Err(Failure::Inference(e))
                        }
                        Err(failure) => Err(failure),
                    }
                })
            },
            Some((480, 272)),
        )
    }

    pub fn paddle(ctx: Arc<OcrContext>) -> Self {
        Self::new(
            ctx,
            "ppocr",
            "PaddleOCR",
            pp_ocr::models_ready,
            |ctx| {
                let mut on_cpu = false;
                Box::new(move |Request { image, plan }| -> Answer {
                    let started = Instant::now();
                    let plan = plan.filter(|_| on_cpu);
                    let mut backend = Value::Null;
                    let frame = image.frame();
                    let read = read_planned(&frame, plan, |part| match pp_ocr::read_lines(&ctx, part) {
                        Ok((lines, used)) => {
                            backend = used;
                            Ok(lines)
                        }
                        Err(ReadError::Unavailable(reason)) => Err(Failure::Unavailable(reason)),
                        Err(ReadError::Inference(reason)) => Err(Failure::Inference(reason)),
                    });
                    let (lines, partial) = read?;
                    on_cpu = pp_ocr::runs_on_cpu(&backend);
                    Ok(Read {
                        lines: text_lines(&lines, frame.info.width, frame.info.height),
                        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                        scan: pp_ocr::scan_result(&lines, backend),
                        raw: lines,
                        partial,
                    })
                })
            },
            Some((0, 0)),
        )
    }

    pub fn vocr(ctx: Arc<OcrContext>) -> Self {
        Self::new(
            ctx,
            "vocr",
            "VOCR6",
            vocr::models_ready,
            |ctx| {
                Box::new(move |Request { image, .. }| -> Answer {
                    let started = Instant::now();
                    let frame = image.frame();
                    let (width, height) = (frame.info.width as usize, frame.info.height as usize);
                    let grey = kimochi_vocr::Grey::from_interleaved(
                        &frame.pixels,
                        width,
                        height,
                        frame.info.stride.max(width * 4),
                        4,
                    );
                    let lines = vocr::read_lines(&ctx, &grey).map_err(|e| match e {
                        ReadError::Unavailable(reason) => Failure::Unavailable(reason),
                        ReadError::Inference(reason) => Failure::Inference(reason),
                    })?;
                    Ok(Read {
                        lines: text_lines(&lines, frame.info.width, frame.info.height),
                        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                        scan: vocr::scan_result(&lines),
                        raw: lines,
                        partial: false,
                    })
                })
            },
            None,
        )
    }

    pub fn screenai(ctx: Arc<OcrContext>) -> Self {
        Self::new(
            ctx,
            "screenai",
            "Screen AI",
            |_| Ok(()),
            |ctx| {
                Box::new(move |Request { image, .. }| -> Answer {
                    let started = Instant::now();
                    let frame = image.frame();
                    let result = if frame.info.stride >= frame.info.width as usize * 4
                        && frame.pixels.len()
                            >= frame.info.stride.saturating_mul(frame.info.height as usize)
                    {
                        screen_ai::recognize(&ctx, &image)
                    } else {
                        screen_ai::recognize_rgb(&ctx, image.rgb().map_err(Failure::Inference)?)
                    }
                    .map_err(Failure::Inference)?;
                    Ok(Read {
                        lines: line_annotation_lines(&result),
                        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                        scan: result,
                        raw: Vec::new(),
                        partial: false,
                    })
                })
            },
            None,
        )
    }

    #[cfg(target_os = "windows")]
    pub fn oneocr(ctx: Arc<OcrContext>) -> Self {
        Self::new(
            ctx,
            "oneocr",
            "OneOCR",
            |_| Ok(()),
            |ctx| {
                Box::new(move |Request { image, .. }| -> Answer {
                    let rgb = image.rgb().map_err(Failure::Inference)?;
                    let started = Instant::now();
                    let result = oneocr::recognize_rgb(&ctx, &rgb).map_err(Failure::Inference)?;
                    Ok(Read {
                        lines: annotation_lines(&result),
                        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                        scan: result,
                        raw: Vec::new(),
                        partial: false,
                    })
                })
            },
            None,
        )
    }

    fn accept(&mut self, frame: &Arc<Frame>, key: u64, read: Read) -> Observation {
        *LAST_SCAN.lock().unwrap_or_else(|p| p.into_inner()) = Some((self.engine, key, read.scan));
        if self.regions.is_some() {
            self.previous = Some(incremental::Previous::new(frame, read.raw));
        }
        Observation {
            engine: self.engine,
            text: join_lines(&read.lines),
            lines: read.lines,
            duration_ms: read.duration_ms,
        }
    }

    fn worker(&mut self) -> Result<&mut LatestWorker<Request, Answer>, CaptureError> {
        if self.worker.is_none() {
            let run = (self.make_run)(Arc::clone(&self.ctx));
            let worker = LatestWorker::spawn(&format!("kyaru-{}-observer", self.engine), run)
                .map_err(|e| CaptureError::new("observe", format!("{} observer: {e}", self.name)))?;
            self.worker = Some(worker);
        }
        Ok(self.worker.as_mut().expect("worker was just created"))
    }
}

impl Watcher for EngineObserver {
    fn status(&self) -> ObserverStatus {
        let gate = (self.gate)(&self.ctx).err();
        let reason = self.unsupported.as_ref().or(gate.as_ref());
        ObserverStatus {
            supported: reason.is_none(),
            engine: self.engine,
            minimum_os: "",
            private_api: false,
            detail: match reason {
                Some(reason) => unavailable_detail(self.name, reason),
                None => format!("Automatic scanning reads each changed frame with {}.", self.name),
            },
            timeouts: self.timeouts,
        }
    }

    fn read(
        &mut self,
        image: &OcrImage,
        key: u64,
        timeout: Duration,
    ) -> kimochi_capture::Result<Observation> {
        let frame = image.frame();
        if let Some(reason) = &self.unsupported {
            return Err(CaptureError::new(
                "unsupported",
                unavailable_detail(self.name, reason),
            ));
        }
        if let Err(reason) = (self.gate)(&self.ctx) {
            return Err(CaptureError::new(
                "unsupported",
                unavailable_detail(self.name, &reason),
            ));
        }
        let clock = Instant::now();
        self.recent.enter(&frame);
        if let Some(mut read) = self.recent.get(key) {
            read.duration_ms = clock.elapsed().as_secs_f64() * 1000.0;
            return Ok(self.accept(&frame, key, read));
        }
        validate_frame(&frame)?;
        let name = self.name;
        let plan = match (self.regions, &self.previous) {
            (Some(min_size), Some(previous)) if self.partial_looks < incremental::FULL_EVERY => {
                incremental::plan(previous, &frame, min_size)
            }
            _ => None,
        };
        match self
            .worker()?
            .submit(key, Request { image: image.clone(), plan }, timeout)
        {
            Outcome::Ready(Ok(read)) => {
                if self.regions.is_some() {
                    self.partial_looks = if read.partial {
                        self.partial_looks + 1
                    } else {
                        0
                    };
                }
                self.recent.put(key, read.clone());
                Ok(self.accept(&frame, key, read))
            }
            Outcome::Ready(Err(Failure::Unavailable(reason))) => {
                let error = CaptureError::new("unsupported", unavailable_detail(name, &reason));
                self.unsupported = Some(reason);
                Err(error)
            }
            Outcome::Ready(Err(Failure::Inference(message))) => {
                Err(CaptureError::new("observe", message))
            }
            Outcome::Busy { running_for } => {
                self.timeouts += 1;
                Err(busy_error(name, running_for))
            }
        }
    }

    fn close(&mut self) {
        self.worker = None;
        self.unsupported = None;
        self.previous = None;
        self.recent.clear();
    }
}

pub(crate) fn busy_error(name: &str, running_for: Option<Duration>) -> CaptureError {
    match running_for {
        Some(running) if running >= STALL_AFTER => CaptureError::new(
            "stalled",
            format!(
                "The local {name} observer has been reading one frame for {} s and has not answered.",
                running.as_secs()
            ),
        ),
        _ => CaptureError::new(
            "busy",
            format!("The local {name} observer is still reading an earlier frame; retrying."),
        ),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn annotation_lines(result: &Value) -> Vec<TextLine> {
    if let Some(groups) = result["groups"].as_array() {
        let lines: Vec<TextLine> = groups
            .iter()
            .filter_map(|group| {
                let text = group["text"].as_str()?.trim();
                let bbox = group["bbox"].as_array()?;
                let [left, top, right, bottom] =
                    <[f64; 4]>::try_from(bbox.iter().map(|v| v.as_f64()).collect::<Option<Vec<_>>>()?)
                        .ok()?;
                (!text.is_empty() && right > left && bottom > top).then(|| TextLine {
                    text: text.to_string(),
                    x: left,
                    y: top,
                    width: right - left,
                    height: bottom - top,
                    segments: Vec::new(),
                })
            })
            .collect();
        if !lines.is_empty() {
            return lines;
        }
    }
    line_annotation_lines(result)
}

fn line_annotation_lines(result: &Value) -> Vec<TextLine> {
    let Some(annotations) = result["textAnnotations"].as_array() else {
        return Vec::new();
    };
    annotations
        .iter()
        .filter(|a| a["granularity"] == "line")
        .filter_map(|a| {
            let text = a["description"].as_str()?.trim();
            let vertices = a["boundingPoly"]["vertices"].as_array()?;
            let xs = vertices.iter().filter_map(|v| v["x"].as_f64());
            let ys = vertices.iter().filter_map(|v| v["y"].as_f64());
            let (left, right) = xs.fold((f64::MAX, f64::MIN), |(l, r), x| (l.min(x), r.max(x)));
            let (top, bottom) = ys.fold((f64::MAX, f64::MIN), |(t, b), y| (t.min(y), b.max(y)));
            (!text.is_empty() && right > left && bottom > top).then(|| TextLine {
                text: text.to_string(),
                x: left,
                y: top,
                width: right - left,
                height: bottom - top,
                segments: Vec::new(),
            })
        })
        .collect()
}

fn text_lines(lines: &[meikiocr::TextLine], width: u32, height: u32) -> Vec<TextLine> {
    lines
        .iter()
        .filter(|line| !line.text.trim().is_empty())
        .map(|line| {
            let [left, top, right, bottom] = line.bbox;
            let (left, right) = (left.min(width), right.min(width));
            let (top, bottom) = (top.min(height), bottom.min(height));
            TextLine {
                text: line.text.clone(),
                x: f64::from(left),
                y: f64::from(top),
                width: f64::from(right.saturating_sub(left)),
                height: f64::from(bottom.saturating_sub(top)),
                segments: Vec::new(),
            }
        })
        .collect()
}

pub(crate) fn rgb_image(frame: &Frame) -> kimochi_capture::Result<image::RgbImage> {
    validate_frame(frame)?;
    rgb_region(frame, [0, 0, frame.info.width, frame.info.height])
}

fn validate_frame(frame: &Frame) -> kimochi_capture::Result<()> {
    let (width, height) = (frame.info.width as usize, frame.info.height as usize);
    let stride = frame.info.stride.max(width * 4);
    if width == 0
        || height == 0
        || frame.pixels.len() < stride.saturating_mul(height - 1).saturating_add(width * 4)
    {
        return Err(CaptureError::new(
            "observe",
            "the frame is empty or shorter than its geometry",
        ));
    }
    Ok(())
}

fn rgb_region(frame: &Frame, [left, top, right, bottom]: incremental::Rect) -> kimochi_capture::Result<image::RgbImage> {
    let stride = frame.info.stride.max(frame.info.width as usize * 4);
    let (width, height) = (right - left, bottom - top);
    let start = top as usize * stride + left as usize * 4;
    let rgb = kimochi_capture::pixels::rgba_rows_to_rgb(
        &frame.pixels[start..],
        width as usize,
        height as usize,
        stride,
    );
    image::RgbImage::from_raw(width, height, rgb)
        .ok_or_else(|| CaptureError::new("observe", "the frame could not be converted"))
}

pub fn frame_key(frame: &Frame) -> u64 {
    kimochi_capture::hash::content_key(frame)
}

// --- 1-slot latest-wins worker ----------------------------------------------

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome<O> {
    Ready(O),
    Busy { running_for: Option<Duration> },
}

struct Job<I> {
    generation: u64,
    key: u64,
    input: I,
}

struct Running {
    generation: u64,
    key: u64,
    started: Instant,
}

struct Done<O> {
    generation: u64,
    key: u64,
    output: O,
}

struct Slot<I, O> {
    pending: Option<Job<I>>,
    running: Option<Running>,
    done: Option<Done<O>>,
    took: Option<Duration>,
    closed: bool,
    exited: bool,
}

struct Channel<I, O> {
    slot: Mutex<Slot<I, O>>,
    changed: Condvar,
}

impl<I, O> Channel<I, O> {
    fn lock(&self) -> MutexGuard<'_, Slot<I, O>> {
        self.slot.lock().unwrap_or_else(|p| p.into_inner())
    }
}

trait Stop: Send + Sync {
    fn close(&self);
    fn exited(&self) -> bool;
}

impl<I: Send, O: Send> Stop for Channel<I, O> {
    fn close(&self) {
        self.lock().closed = true;
        self.changed.notify_all();
    }
    fn exited(&self) -> bool {
        self.lock().exited
    }
}

static WORKERS: Mutex<Vec<std::sync::Weak<dyn Stop>>> = Mutex::new(Vec::new());

/// Stop all active observer workers and wait up to `timeout` for them to exit cleanly.
pub fn shutdown(timeout: Duration) -> usize {
    let workers: Vec<_> = {
        let mut list = WORKERS.lock().unwrap_or_else(|p| p.into_inner());
        list.retain(|w| w.strong_count() > 0);
        list.iter().filter_map(|w| w.upgrade()).collect()
    };
    for worker in &workers {
        worker.close();
    }
    let deadline = Instant::now() + timeout;
    loop {
        let running = workers.iter().filter(|w| !w.exited()).count();
        if running == 0 || Instant::now() >= deadline {
            return running;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub(crate) struct LatestWorker<I, O> {
    channel: Arc<Channel<I, O>>,
    generation: u64,
    _thread: JoinHandle<()>,
}

impl<I: Send + 'static, O: Clone + Send + 'static> LatestWorker<I, O> {
    pub(crate) fn spawn(
        name: &str,
        mut run: impl FnMut(I) -> O + Send + 'static,
    ) -> std::io::Result<Self> {
        let channel = Arc::new(Channel {
            slot: Mutex::new(Slot {
                pending: None,
                running: None,
                done: None,
                took: None,
                closed: false,
                exited: false,
            }),
            changed: Condvar::new(),
        });
        let shared = channel.clone();
        let thread = std::thread::Builder::new().name(name.into()).spawn(move || {
            'serve: loop {
                let job = {
                    let mut slot = shared.lock();
                    loop {
                        if slot.closed {
                            break 'serve;
                        }
                        if let Some(job) = slot.pending.take() {
                            slot.running = Some(Running {
                                generation: job.generation,
                                key: job.key,
                                started: Instant::now(),
                            });
                            break job;
                        }
                        slot = shared
                            .changed
                            .wait(slot)
                            .unwrap_or_else(|p| p.into_inner());
                    }
                };
                let started = Instant::now();
                let output = run(job.input);
                let mut slot = shared.lock();
                slot.took = Some(started.elapsed());
                slot.running = None;
                slot.done = Some(Done {
                    generation: job.generation,
                    key: job.key,
                    output,
                });
                shared.changed.notify_all();
            }
            drop(run);
            shared.lock().exited = true;
            shared.changed.notify_all();
        })?;
        let stop: Arc<dyn Stop> = channel.clone();
        WORKERS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(Arc::downgrade(&stop));
        Ok(Self {
            channel,
            generation: 0,
            _thread: thread,
        })
    }

    pub(crate) fn submit(&mut self, key: u64, input: I, timeout: Duration) -> Outcome<O> {
        let mut slot = self.channel.lock();
        let timeout = slot
            .took
            .map_or(timeout, |took| timeout.max((took + took / 4).min(MAX_WAIT)));
        let deadline = Instant::now() + timeout;
        if let Some(done) = slot.done.as_ref().filter(|done| done.key == key) {
            return Outcome::Ready(done.output.clone());
        }
        let generation = match slot.running.as_ref().filter(|running| running.key == key) {
            Some(running) => running.generation,
            None => {
                self.generation += 1;
                slot.pending = Some(Job {
                    generation: self.generation,
                    key,
                    input,
                });
                self.channel.changed.notify_all();
                self.generation
            }
        };
        loop {
            if let Some(done) = slot
                .done
                .as_ref()
                .filter(|done| done.generation == generation || done.key == key)
            {
                return Outcome::Ready(done.output.clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return Outcome::Busy {
                    running_for: slot.running.as_ref().map(|r| r.started.elapsed()),
                };
            }
            slot = self
                .channel
                .changed
                .wait_timeout(slot, deadline - now)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
    }
}

impl<I, O> Drop for LatestWorker<I, O> {
    fn drop(&mut self) {
        self.channel.lock().closed = true;
        self.channel.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    };

    fn test_frame(source_id: &str, fill: u8) -> Arc<Frame> {
        let (w, h) = (16u32, 16u32);
        Arc::new(Frame {
            info: kimochi_capture::FrameInfo {
                source_id: source_id.into(),
                width: w,
                height: h,
                stride: w as usize * 4,
                full_width: w,
                full_height: h,
                crop_pixels: [0, 0, w, h],
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: 0.0,
                pixels_ms: 0.0,
                total_ms: 0.0,
            },
            pixels: vec![fill; (w * h * 4) as usize],
        })
    }

    #[test]
    fn latest_worker_replaces_unstarted_stale_jobs_and_reuses_identical_pixels() {
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let seen = Arc::new(Mutex::new(Vec::<u32>::new()));
        let seen_worker = Arc::clone(&seen);

        let mut worker = LatestWorker::spawn("test-latest-wins", move |id: u32| {
            seen_worker.lock().unwrap().push(id);
            if id == 1 {
                let _ = started_tx.send(());
                let _ = release_rx.recv();
            }
            format!("read-{id}")
        })
        .unwrap();

        // Job 1 starts and blocks; caller times out -> Busy
        let out1 = worker.submit(101, 1, Duration::from_millis(30));
        assert!(matches!(out1, Outcome::Busy { running_for: Some(_) }));
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // Job 2 is queued in the 1-deep pending slot, then replaced by Job 3 before Job 1 finishes
        let out2 = worker.submit(102, 2, Duration::from_millis(10));
        assert!(matches!(out2, Outcome::Busy { .. }));
        let out3_busy = worker.submit(103, 3, Duration::from_millis(10));
        assert!(matches!(out3_busy, Outcome::Busy { .. }));

        // Release Job 1; worker should skip Job 2 and run Job 3
        release_tx.send(()).unwrap();
        let out3 = worker.submit(103, 3, Duration::from_secs(2));
        assert_eq!(out3, Outcome::Ready("read-3".to_string()));
        assert_eq!(*seen.lock().unwrap(), vec![1, 3]);

        // Re-submitting identical content key 103 reuses cached result without running worker again
        let out3_cached = worker.submit(103, 99, Duration::from_secs(1));
        assert_eq!(out3_cached, Outcome::Ready("read-3".to_string()));
        assert_eq!(*seen.lock().unwrap(), vec![1, 3]);
    }

    #[test]
    fn recent_reads_caches_blinking_cursor_alternation_and_clears_on_scope_change() {
        let mut recent: RecentReads<&'static str> = RecentReads::new();
        let f_a = test_frame("win:1", 10);
        let f_b = test_frame("win:1", 20);
        let k_a = frame_key(&f_a);
        let k_b = frame_key(&f_b);
        assert_ne!(k_a, k_b);

        recent.enter(&f_a);
        assert_eq!(recent.get(k_a), None);
        recent.put(k_a, "text-with-cursor");

        recent.enter(&f_b);
        assert_eq!(recent.get(k_b), None);
        recent.put(k_b, "text-without-cursor");

        // Alternating A -> B -> A -> B hits cache every time
        recent.enter(&f_a);
        assert_eq!(recent.get(k_a), Some("text-with-cursor"));
        recent.enter(&f_b);
        assert_eq!(recent.get(k_b), Some("text-without-cursor"));

        // Switching source window clears recent reads
        let f_other = test_frame("win:2", 10);
        recent.enter(&f_other);
        assert_eq!(recent.get(k_a), None);
    }

    #[test]
    fn busy_error_distinguishes_busy_from_stalled() {
        let busy = busy_error("MeikiOCR", Some(Duration::from_secs(2)));
        assert_eq!(busy.code, "busy");
        let stalled = busy_error("MeikiOCR", Some(STALL_AFTER));
        assert_eq!(stalled.code, "stalled");
    }

    #[test]
    fn engine_observer_caches_blinking_frames_without_reinvoking_worker() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = Arc::new(OcrContext::new(tmp.path().to_path_buf(), vec![]));
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        CALLS.store(0, Ordering::SeqCst);

        let mut observer = EngineObserver::new(
            ctx,
            "fake",
            "FakeOCR",
            |_| Ok(()),
            |_| {
                Box::new(|Request { image, .. }| {
                    let count = CALLS.fetch_add(1, Ordering::SeqCst) + 1;
                    let frame = image.frame();
                    let label = format!("frame-{}-{count}", frame.pixels[0]);
                    Ok(Read {
                        lines: vec![TextLine {
                            text: label.clone(),
                            x: 0.0,
                            y: 0.0,
                            width: 10.0,
                            height: 10.0,
                            segments: vec![],
                        }],
                        duration_ms: 1.0,
                        scan: serde_json::json!({"fullText": label}),
                        raw: vec![],
                        partial: false,
                    })
                })
            },
            None,
        );

        let f_a = test_frame("win:1", 42);
        let f_b = test_frame("win:1", 99);
        let img_a = OcrImage::from_capture_frame(Arc::clone(&f_a), 1000);
        let img_b = OcrImage::from_capture_frame(Arc::clone(&f_b), 1010);
        let k_a = frame_key(&f_a);
        let k_b = frame_key(&f_b);

        let obs_a1 = observer.read(&img_a, k_a, Duration::from_secs(2)).unwrap();
        let obs_b1 = observer.read(&img_b, k_b, Duration::from_secs(2)).unwrap();
        let obs_a2 = observer.read(&img_a, k_a, Duration::from_secs(2)).unwrap();
        let obs_b2 = observer.read(&img_b, k_b, Duration::from_secs(2)).unwrap();

        assert_eq!(obs_a1.text, obs_a2.text);
        assert_eq!(obs_b1.text, obs_b2.text);
        assert_eq!(CALLS.load(Ordering::SeqCst), 2, "blinking A/B/A/B should only run inference twice");
    }
}
