//! Cross-platform game/window capture engine modeled on Kimochi's `capture-core`.
//!
//! Platform dispatch (`platform_backend()`):
//! - **Linux Wayland:** tries native `ext-image-copy-capture-v1` + Hyprland/Sway IPC
//!   (`ExtWaylandCapture`, zero system picker) first, falling back to
//!   `xdg-desktop-portal` ScreenCast + PipeWire (`PortalCapture`).
//! - **Linux X11 / XWayland:** pure-Rust `x11rb` (`X11Capture`).
//! - **Windows 10/11:** Windows Graphics Capture (`WgcCapture`) with
//!   `DWMWA_EXTENDED_FRAME_BOUNDS` visible-frame clipping and bounded RPC timeouts.
//! - **Android / headless:** zero-dependency `UnsupportedCapture` stub.

pub mod ids;
pub mod linux_ext;
pub mod linux_portal;
pub mod linux_x11;
pub mod pixels;
pub mod slot;
pub mod windows;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub use ids::{
    decode_handle, encode_handle, format_source_id, is_wayland_session, parse_source_id,
    wayland_session_now, CapturePlatform, CaptureSourceKind, ParsedSourceId,
};
pub use pixels::{
    binarize_rgba_otsu, box_downscale_rgba, compute_dhash, compute_fnv1a_sample,
    convert_stride_to_rgba, crop_normalized_rgba, crop_pixel_rgba, encode_rgba_png, fit_within,
    hamming_distance, CaptureRect, NormalizedRect, PixelOrder, PixelRect,
};

pub const MAX_RETAINED_STREAMS: usize = 2;
pub const STREAM_IDLE_EVICT: Duration = Duration::from_secs(30);
const THUMBNAIL_CACHE_TTL: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureError {
    pub code: String,
    pub message: String,
}

impl CaptureError {
    pub fn new(code: &'static str, message: impl ToString) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
        }
    }
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CaptureError {}

pub type CaptureResult<T> = Result<T, CaptureError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CapturePermission {
    Granted,
    PromptOnSelect,
    Denied,
    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureCapabilities {
    pub backend: String,
    pub enumeration: bool,
    pub system_picker_required: bool,
    pub retained_session: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStatusOverview {
    pub capabilities: CaptureCapabilities,
    pub permission: CapturePermission,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSource {
    pub id: String,
    pub kind: CaptureSourceKind,
    pub title: String,
    pub app_name: Option<String>,
    pub pid: Option<u32>,
    pub bounds: Option<CaptureRect>,
    pub on_screen: Option<bool>,
    pub backend: String,
}

/// Legacy alias kept for external/test compatibility while exposing the richer `CaptureSource`.
pub type CaptureSourceInfo = CaptureSource;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRequest {
    pub source_id: String,
    #[serde(default)]
    pub crop: Option<NormalizedRect>,
    #[serde(default)]
    pub binarize: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameInfo {
    pub frame_id: u64,
    pub source_id: String,
    pub width: u32,
    pub height: u32,
    pub full_width: u32,
    pub full_height: u32,
    pub crop_pixels: [u32; 4],
    pub scale_factor: f64,
    pub source_bounds: Option<CaptureRect>,
    pub captured_at_ms: i64,
    pub acquire_ms: f64,
    pub total_ms: f64,
}

#[derive(Debug, Clone)]
pub struct CaptureFrame {
    pub info: CaptureFrameInfo,
    pub rgba: Vec<u8>,
    pub dhash: u64,
    pub pixel_hash: u64,
}

impl CaptureFrame {
    pub fn png(&self) -> CaptureResult<Vec<u8>> {
        encode_rgba_png(&self.rgba, self.info.width, self.info.height)
            .map_err(|e| CaptureError::new("encode", e))
    }

    pub fn to_ocr_frame(&self) -> CapturedFrame {
        CapturedFrame {
            width: self.info.width,
            height: self.info.height,
            rgba: self.rgba.clone(),
            dhash: self.dhash,
            pixel_hash: self.pixel_hash,
            captured_at_ms: self.info.captured_at_ms,
        }
    }
}

/// Lightweight RGBA frame struct consumed by `ocr.rs`.
#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub dhash: u64,
    pub pixel_hash: u64,
    pub captured_at_ms: i64,
}

impl CapturedFrame {
    pub fn from_rgba(width: u32, height: u32, rgba: Vec<u8>, captured_at_ms: i64) -> Self {
        let dhash = compute_dhash(&rgba, width, height);
        let pixel_hash = compute_fnv1a_sample(&rgba);
        Self {
            width,
            height,
            rgba,
            dhash,
            pixel_hash,
            captured_at_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePreviewSnapshot {
    pub frame_id: u64,
    pub source_id: String,
    pub width: u32,
    pub height: u32,
    pub full_width: u32,
    pub full_height: u32,
    pub crop_pixels: [u32; 4],
    pub captured_at_ms: i64,
    pub total_ms: f64,
}

static FRAME_SEQ: AtomicU64 = AtomicU64::new(1);

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_frame(
    source_id: &str,
    full_width: u32,
    full_height: u32,
    full_rgba: Vec<u8>,
    crop: Option<NormalizedRect>,
    scale_factor: f64,
    source_bounds: Option<CaptureRect>,
    started: Instant,
    acquired: Instant,
) -> CaptureFrame {
    let (width, height, crop_pixels, rgba) = match crop {
        Some(norm) => crop_normalized_rgba(&full_rgba, full_width, full_height, norm),
        None => (
            full_width,
            full_height,
            [0, 0, full_width, full_height],
            full_rgba,
        ),
    };
    let dhash = compute_dhash(&rgba, width, height);
    let pixel_hash = compute_fnv1a_sample(&rgba);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let frame_id = FRAME_SEQ.fetch_add(1, Ordering::Relaxed);
    CaptureFrame {
        info: CaptureFrameInfo {
            frame_id,
            source_id: source_id.to_string(),
            width,
            height,
            full_width,
            full_height,
            crop_pixels,
            scale_factor,
            source_bounds,
            captured_at_ms: now_ms,
            acquire_ms: acquired.saturating_duration_since(started).as_secs_f64() * 1000.0,
            total_ms: started.elapsed().as_secs_f64() * 1000.0,
        },
        rgba,
        dhash,
        pixel_hash,
    }
}

/// Platform capture backend contract (Kimochi `CaptureBackend` parity).
pub trait CaptureBackend: Send {
    fn capabilities(&self) -> CaptureCapabilities;
    fn permission(&self) -> CapturePermission;
    fn request_permission(&mut self) -> bool;
    fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>>;
    fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame>;

    fn capture_after(
        &mut self,
        request: &CaptureRequest,
        _after: Instant,
    ) -> CaptureResult<CaptureFrame> {
        self.capture(request)
    }

    fn thumbnail(&mut self, source_id: &str, max_edge: u32) -> CaptureResult<CaptureFrame> {
        let mut frame = self.capture(&CaptureRequest {
            source_id: source_id.to_string(),
            crop: None,
            binarize: false,
        })?;
        let (tw, th) = fit_within(frame.info.width, frame.info.height, max_edge.max(32));
        if tw != frame.info.width || th != frame.info.height {
            let scaled = box_downscale_rgba(&frame.rgba, frame.info.width, frame.info.height, tw, th);
            frame.info.width = tw;
            frame.info.height = th;
            frame.dhash = compute_dhash(&scaled, tw, th);
            frame.pixel_hash = compute_fnv1a_sample(&scaled);
            frame.rgba = scaled;
        }
        Ok(frame)
    }

    fn last_error(&self) -> Option<&str> {
        None
    }

    fn close(&mut self) {}
}

/// Zero-dependency fallback backend used on Android and headless environments.
#[derive(Default)]
pub struct UnsupportedCapture {
    reason: Option<String>,
}

impl UnsupportedCapture {
    pub fn with_reason(reason: impl Into<String>) -> Self {
        Self {
            reason: Some(reason.into()),
        }
    }
}

impl CaptureBackend for UnsupportedCapture {
    fn capabilities(&self) -> CaptureCapabilities {
        CaptureCapabilities {
            backend: "unsupported".to_string(),
            enumeration: false,
            system_picker_required: false,
            retained_session: false,
        }
    }

    fn permission(&self) -> CapturePermission {
        CapturePermission::Unsupported
    }

    fn request_permission(&mut self) -> bool {
        false
    }

    fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
        Ok(Vec::new())
    }

    fn capture(&mut self, _request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
        Err(CaptureError::new(
            "unsupported",
            self.reason
                .as_deref()
                .unwrap_or("Screen capture is not supported on this platform."),
        ))
    }

    fn last_error(&self) -> Option<&str> {
        self.reason.as_deref()
    }
}

/// Selects the best capture backend for the current OS & compositor session.
pub fn platform_backend() -> Box<dyn CaptureBackend> {
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WgcCapture::new())
    }
    #[cfg(target_os = "linux")]
    {
        if wayland_session_now() {
            match linux_ext::ExtWaylandCapture::probe() {
                Ok(ext) => return Box::new(ext),
                Err(_) => return Box::new(linux_portal::PortalCapture::new()),
            }
        }
        match linux_x11::X11Capture::connect() {
            Ok(x11) => Box::new(x11),
            Err(err) => Box::new(UnsupportedCapture::with_reason(err)),
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Box::new(UnsupportedCapture::with_reason(
            "Desktop window capture is unavailable on this platform.",
        ))
    }
}

struct CachedPreview {
    snapshot: CapturePreviewSnapshot,
    png_bytes: Vec<u8>,
}

struct CachedThumbnail {
    captured_at: Instant,
    png_bytes: Vec<u8>,
}

/// Thread-safe capture coordinator owned by `PlayController`.
///
/// Serializes backend calls (keeping Wayland/X11/WGC state single-owner),
/// caches the latest captured preview PNG for zero-copy `kyaru-media://` and
/// `/api/v1/play/capture/preview` serving, and caches short-lived thumbnails.
#[derive(Clone)]
pub struct CaptureManager {
    backend: Arc<Mutex<Box<dyn CaptureBackend>>>,
    last_preview: Arc<Mutex<Option<CachedPreview>>>,
    thumbnails: Arc<Mutex<HashMap<String, CachedThumbnail>>>,
}

impl Default for CaptureManager {
    fn default() -> Self {
        Self::new()
    }
}

impl CaptureManager {
    pub fn new() -> Self {
        Self::with_backend(platform_backend())
    }

    pub fn with_backend(backend: Box<dyn CaptureBackend>) -> Self {
        Self {
            backend: Arc::new(Mutex::new(backend)),
            last_preview: Arc::new(Mutex::new(None)),
            thumbnails: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn status(&self) -> CaptureStatusOverview {
        let guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        CaptureStatusOverview {
            capabilities: guard.capabilities(),
            permission: guard.permission(),
            last_error: guard.last_error().map(str::to_string),
        }
    }

    pub fn request_permission(&self) -> CaptureStatusOverview {
        let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        let _ = guard.request_permission();
        CaptureStatusOverview {
            capabilities: guard.capabilities(),
            permission: guard.permission(),
            last_error: guard.last_error().map(str::to_string),
        }
    }

    pub fn enumerate(&self) -> CaptureResult<Vec<CaptureSource>> {
        let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        guard.enumerate()
    }

    pub fn capture_frame(&self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
        let mut frame = {
            let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
            guard.capture(request)?
        };
        if request.binarize {
            let bin = binarize_rgba_otsu(&frame.rgba, frame.info.width, frame.info.height);
            frame.dhash = compute_dhash(&bin, frame.info.width, frame.info.height);
            frame.pixel_hash = compute_fnv1a_sample(&bin);
            frame.rgba = bin;
        }
        if let Ok(png_bytes) = frame.png() {
            let snap = CapturePreviewSnapshot {
                frame_id: frame.info.frame_id,
                source_id: frame.info.source_id.clone(),
                width: frame.info.width,
                height: frame.info.height,
                full_width: frame.info.full_width,
                full_height: frame.info.full_height,
                crop_pixels: frame.info.crop_pixels,
                captured_at_ms: frame.info.captured_at_ms,
                total_ms: frame.info.total_ms,
            };
            if let Ok(mut guard) = self.last_preview.lock() {
                *guard = Some(CachedPreview {
                    snapshot: snap,
                    png_bytes,
                });
            }
        }
        Ok(frame)
    }

    pub fn thumbnail_png(&self, source_id: &str, max_edge: u32) -> CaptureResult<Vec<u8>> {
        let now = Instant::now();
        if let Ok(guard) = self.thumbnails.lock() {
            if let Some(cached) = guard.get(source_id) {
                if now.saturating_duration_since(cached.captured_at) < THUMBNAIL_CACHE_TTL {
                    return Ok(cached.png_bytes.clone());
                }
            }
        }
        let frame = {
            let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
            guard.thumbnail(source_id, max_edge)?
        };
        let png = frame.png()?;
        if let Ok(mut guard) = self.thumbnails.lock() {
            if guard.len() > 24 {
                guard.retain(|_, v| now.saturating_duration_since(v.captured_at) < THUMBNAIL_CACHE_TTL);
            }
            guard.insert(
                source_id.to_string(),
                CachedThumbnail {
                    captured_at: now,
                    png_bytes: png.clone(),
                },
            );
        }
        Ok(png)
    }

    pub fn last_preview_meta(&self) -> Option<CapturePreviewSnapshot> {
        self.last_preview
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.snapshot.clone()))
    }

    pub fn last_preview_png(&self) -> Option<Vec<u8>> {
        self.last_preview
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.png_bytes.clone()))
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.backend.lock() {
            guard.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockBackend {
        sources: Vec<CaptureSource>,
    }

    impl CaptureBackend for MockBackend {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "mock".to_string(),
                enumeration: true,
                system_picker_required: false,
                retained_session: true,
            }
        }
        fn permission(&self) -> CapturePermission {
            CapturePermission::Granted
        }
        fn request_permission(&mut self) -> bool {
            true
        }
        fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
            Ok(self.sources.clone())
        }
        fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
            let t0 = Instant::now();
            let mut rgba = vec![0u8; 64 * 32 * 4];
            for px in rgba.as_chunks_mut::<4>().0.iter_mut() {
                px[0] = 40;
                px[1] = 120;
                px[2] = 200;
                px[3] = 255;
            }
            Ok(build_frame(
                &request.source_id,
                64,
                32,
                rgba,
                request.crop,
                1.0,
                None,
                t0,
                t0,
            ))
        }
    }

    #[test]
    fn capture_manager_caches_preview_and_thumbnails_as_png() {
        let mgr = CaptureManager::with_backend(Box::new(MockBackend {
            sources: vec![CaptureSource {
                id: "wayland:window:abc:100".into(),
                kind: CaptureSourceKind::Window,
                title: "SubaHibi".into(),
                app_name: Some("BGI.exe".into()),
                pid: Some(100),
                bounds: Some(CaptureRect {
                    x: 0.0,
                    y: 0.0,
                    width: 1280.0,
                    height: 720.0,
                }),
                on_screen: Some(true),
                backend: "mock".into(),
            }],
        }));

        assert_eq!(mgr.enumerate().unwrap().len(), 1);
        let frame = mgr
            .capture_frame(&CaptureRequest {
                source_id: "wayland:window:abc:100".into(),
                crop: Some(NormalizedRect {
                    x: 0.0,
                    y: 0.5,
                    width: 0.5,
                    height: 0.5,
                }),
                binarize: false,
            })
            .expect("capture");
        assert_eq!((frame.info.width, frame.info.height), (32, 16));
        let preview = mgr.last_preview_meta().expect("preview meta");
        assert_eq!(preview.frame_id, frame.info.frame_id);
        let png = mgr.last_preview_png().expect("preview png");
        assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");

        let thumb = mgr
            .thumbnail_png("wayland:window:abc:100", 32)
            .expect("thumb png");
        assert_eq!(&thumb[0..8], b"\x89PNG\r\n\x1a\n");
    }
}
