//! Desktop capture bridge wrapping the vendored `kimochi-capture` crate.
//!
//! Platform dispatch (`platform_backend()`):
//! - **Linux:** Gamescope (`GamescopeCapture`), Wayland native compositors
//!   (`ext-image-copy-capture-v1`, KWin, Mutter, Niri, Hyprland, DMA-BUF via `NativeCapture`),
//!   Wayland ScreenCast portal fallback (`PortalCapture`), or X11 (`X11Capture`).
//! - **Windows 10/11:** Windows Graphics Capture (`WgcCapture` with `wgc_guard` & `win_rules`).
//! - **macOS:** `ScreenCaptureKit` (`MacCapture`) plus `LiveTextObserver` availability hooks.
//! - **Android:** zero-dependency `UnsupportedCapture` stub (no `kimochi-capture` dependency).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const MAX_RETAINED_STREAMS: usize = 2;
pub const STREAM_IDLE_EVICT: Duration = Duration::from_secs(30);
const THUMBNAIL_CACHE_TTL: Duration = Duration::from_secs(3);

#[cfg(not(target_os = "android"))]
const NORM_CROP_REFERENCE: u32 = 10_000;

// ---------------------------------------------------------------------------
// Source ID codec & session environment helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapturePlatform {
    MacOs,
    Windows,
    X11,
    Portal,
    Gamescope,
    Wayland,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureSourceKind {
    Window,
    Display,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ParsedSourceId {
    pub platform: CapturePlatform,
    pub kind: CaptureSourceKind,
    pub handle: String,
    pub pid: Option<u32>,
}

#[cfg(not(target_os = "android"))]
impl From<CapturePlatform> for kimochi_capture::Platform {
    fn from(p: CapturePlatform) -> Self {
        match p {
            CapturePlatform::MacOs => kimochi_capture::Platform::MacOs,
            CapturePlatform::Windows => kimochi_capture::Platform::Windows,
            CapturePlatform::X11 => kimochi_capture::Platform::X11,
            CapturePlatform::Portal => kimochi_capture::Platform::Portal,
            CapturePlatform::Gamescope => kimochi_capture::Platform::Gamescope,
            CapturePlatform::Wayland => kimochi_capture::Platform::Wayland,
        }
    }
}

#[cfg(not(target_os = "android"))]
impl From<kimochi_capture::Platform> for CapturePlatform {
    fn from(p: kimochi_capture::Platform) -> Self {
        match p {
            kimochi_capture::Platform::MacOs => CapturePlatform::MacOs,
            kimochi_capture::Platform::Windows => CapturePlatform::Windows,
            kimochi_capture::Platform::X11 => CapturePlatform::X11,
            kimochi_capture::Platform::Portal => CapturePlatform::Portal,
            kimochi_capture::Platform::Gamescope => CapturePlatform::Gamescope,
            kimochi_capture::Platform::Wayland => CapturePlatform::Wayland,
        }
    }
}

pub fn format_source_id(
    platform: CapturePlatform,
    kind: CaptureSourceKind,
    handle: &str,
    pid: Option<u32>,
) -> String {
    #[cfg(not(target_os = "android"))]
    {
        let kp: kimochi_capture::Platform = platform.into();
        let sid = match kind {
            CaptureSourceKind::Display => kimochi_capture::SourceId::display(kp, handle),
            CaptureSourceKind::Window => match pid {
                Some(p) => kimochi_capture::SourceId::window(kp, handle, p),
                None => kimochi_capture::SourceId::Window {
                    platform: kp,
                    handle: handle.to_string(),
                    pid: None,
                },
            },
        };
        sid.to_string()
    }
    #[cfg(target_os = "android")]
    {
        let plat = match platform {
            CapturePlatform::MacOs => "macos",
            CapturePlatform::Windows => "windows",
            CapturePlatform::X11 => "x11",
            CapturePlatform::Portal => "portal",
            CapturePlatform::Gamescope => "gamescope",
            CapturePlatform::Wayland => "wayland",
        };
        match (kind, pid) {
            (CaptureSourceKind::Display, _) => format!("{plat}:display:{handle}"),
            (CaptureSourceKind::Window, Some(p)) => format!("{plat}:window:{handle}:{p}"),
            (CaptureSourceKind::Window, None) => format!("{plat}:window:{handle}"),
        }
    }
}

pub fn parse_source_id(id: &str) -> Option<ParsedSourceId> {
    #[cfg(not(target_os = "android"))]
    {
        let parsed = kimochi_capture::SourceId::parse(id)?;
        let platform: CapturePlatform = parsed.platform().into();
        let (kind, handle, pid) = match parsed {
            kimochi_capture::SourceId::Display { handle, .. } => {
                (CaptureSourceKind::Display, handle, None)
            }
            kimochi_capture::SourceId::Window { handle, pid, .. } => {
                (CaptureSourceKind::Window, handle, pid)
            }
        };
        Some(ParsedSourceId {
            platform,
            kind,
            handle,
            pid,
        })
    }
    #[cfg(target_os = "android")]
    {
        let mut parts = id.splitn(4, ':');
        let platform = match parts.next()? {
            "macos" => CapturePlatform::MacOs,
            "windows" => CapturePlatform::Windows,
            "x11" => CapturePlatform::X11,
            "portal" => CapturePlatform::Portal,
            "gamescope" => CapturePlatform::Gamescope,
            "wayland" => CapturePlatform::Wayland,
            _ => return None,
        };
        let kind_str = parts.next()?;
        let handle = parts.next().filter(|h| !h.is_empty())?;
        match kind_str {
            "display" => {
                if parts.next().is_some() {
                    return None;
                }
                Some(ParsedSourceId {
                    platform,
                    kind: CaptureSourceKind::Display,
                    handle: handle.to_string(),
                    pid: None,
                })
            }
            "window" => {
                let pid = match parts.next() {
                    Some(p) if !p.is_empty() => Some(p.parse::<u32>().ok()?),
                    Some(_) => return None,
                    None => None,
                };
                Some(ParsedSourceId {
                    platform,
                    kind: CaptureSourceKind::Window,
                    handle: handle.to_string(),
                    pid,
                })
            }
            _ => None,
        }
    }
}

pub fn is_wayland_session(
    session_type: Option<&str>,
    wayland_display: Option<&str>,
    gdk_backend: Option<&str>,
) -> bool {
    #[cfg(not(target_os = "android"))]
    {
        kimochi_capture::is_wayland_session(session_type, wayland_display, gdk_backend)
    }
    #[cfg(target_os = "android")]
    {
        let _ = (session_type, wayland_display, gdk_backend);
        false
    }
}

pub fn wayland_session_now() -> bool {
    #[cfg(not(target_os = "android"))]
    {
        kimochi_capture::wayland_session_now()
    }
    #[cfg(target_os = "android")]
    {
        false
    }
}

// ---------------------------------------------------------------------------
// Pixel geometry, cropping, scaling, hashing, greyscale/Otsu, PNG encoding
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelOrder {
    Rgba,
    Rgbx,
    Bgra,
    Bgrx,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl NormalizedRect {
    pub fn clamped(self) -> Self {
        let x = self.x.clamp(0.0, 0.99);
        let y = self.y.clamp(0.0, 0.99);
        let width = self.width.clamp(0.01, 1.0 - x);
        let height = self.height.clamp(0.01, 1.0 - y);
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// Default lower-third dialogue box crop for classic ADV visual novels.
    pub fn default_vn_dialogue() -> Self {
        Self {
            x: 0.08,
            y: 0.68,
            width: 0.84,
            height: 0.28,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl CaptureRect {
    pub fn to_pixel_rect(self) -> Option<PixelRect> {
        let width = self.width.round().max(0.0) as u32;
        let height = self.height.round().max(0.0) as u32;
        if width == 0 || height == 0 {
            return None;
        }
        Some(PixelRect {
            x: self.x.round().max(0.0) as u32,
            y: self.y.round().max(0.0) as u32,
            width,
            height,
        })
    }
}

#[cfg(not(target_os = "android"))]
pub fn normalized_to_kimochi_crop(region: NormalizedRect) -> kimochi_capture::Crop {
    let r = region.clamped();
    let x = (r.x * f64::from(NORM_CROP_REFERENCE))
        .floor()
        .clamp(0.0, f64::from(NORM_CROP_REFERENCE - 1)) as u32;
    let y = (r.y * f64::from(NORM_CROP_REFERENCE))
        .floor()
        .clamp(0.0, f64::from(NORM_CROP_REFERENCE - 1)) as u32;
    let max_w = NORM_CROP_REFERENCE.saturating_sub(x).max(1);
    let max_h = NORM_CROP_REFERENCE.saturating_sub(y).max(1);
    let width = ((r.width * f64::from(NORM_CROP_REFERENCE)).round() as u32).clamp(1, max_w);
    let height = ((r.height * f64::from(NORM_CROP_REFERENCE)).round() as u32).clamp(1, max_h);
    kimochi_capture::Crop {
        x,
        y,
        width,
        height,
        reference_width: NORM_CROP_REFERENCE,
        reference_height: NORM_CROP_REFERENCE,
    }
}

/// Converts a strided source buffer in `order` (optionally clipped to `sub_rect`)
/// into tightly packed RGBA8 (`out_w * out_h * 4` bytes).
pub fn convert_stride_to_rgba(
    src: &[u8],
    src_width: u32,
    src_height: u32,
    stride: usize,
    order: PixelOrder,
    sub_rect: Option<PixelRect>,
) -> Option<(u32, u32, Vec<u8>)> {
    if src_width == 0 || src_height == 0 || stride < (src_width as usize) * 4 {
        return None;
    }
    let rect = match sub_rect {
        Some(r) => {
            let x = r.x.min(src_width.saturating_sub(1));
            let y = r.y.min(src_height.saturating_sub(1));
            let w = r.width.max(1).min(src_width.saturating_sub(x));
            let h = r.height.max(1).min(src_height.saturating_sub(y));
            PixelRect {
                x,
                y,
                width: w,
                height: h,
            }
        }
        None => PixelRect {
            x: 0,
            y: 0,
            width: src_width,
            height: src_height,
        },
    };
    let dst_row_bytes = (rect.width as usize).checked_mul(4)?;
    let last_row_start = (rect.y as usize + rect.height as usize - 1).checked_mul(stride)?;
    let last_row_end = last_row_start
        .checked_add((rect.x as usize).checked_mul(4)?)?
        .checked_add(dst_row_bytes)?;
    if last_row_end > src.len() {
        return None;
    }

    #[cfg(not(target_os = "android"))]
    if matches!(order, PixelOrder::Bgra | PixelOrder::Bgrx) {
        let mut out = kimochi_capture::pixels::bgra_crop_to_rgba(
            src,
            stride,
            [rect.x, rect.y, rect.width, rect.height],
        );
        if order == PixelOrder::Bgrx {
            for px in out.as_chunks_mut::<4>().0.iter_mut() {
                px[3] = 255;
            }
        }
        return Some((rect.width, rect.height, out));
    }

    let mut out = vec![0u8; dst_row_bytes * (rect.height as usize)];
    for row in 0..(rect.height as usize) {
        let src_start = (rect.y as usize + row) * stride + (rect.x as usize) * 4;
        let s_row = &src[src_start..src_start + dst_row_bytes];
        let d_row = &mut out[row * dst_row_bytes..(row + 1) * dst_row_bytes];
        match order {
            PixelOrder::Rgba => d_row.copy_from_slice(s_row),
            PixelOrder::Rgbx => {
                for (d, s) in d_row
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(s_row.as_chunks::<4>().0.iter())
                {
                    d[0] = s[0];
                    d[1] = s[1];
                    d[2] = s[2];
                    d[3] = 255;
                }
            }
            PixelOrder::Bgra => {
                for (d, s) in d_row
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(s_row.as_chunks::<4>().0.iter())
                {
                    d[0] = s[2];
                    d[1] = s[1];
                    d[2] = s[0];
                    d[3] = s[3];
                }
            }
            PixelOrder::Bgrx => {
                for (d, s) in d_row
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(s_row.as_chunks::<4>().0.iter())
                {
                    d[0] = s[2];
                    d[1] = s[1];
                    d[2] = s[0];
                    d[3] = 255;
                }
            }
        }
    }
    Some((rect.width, rect.height, out))
}

/// Crops a tightly packed RGBA8 buffer to a normalized rectangle (`0.0..=1.0`).
pub fn crop_normalized_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    region: NormalizedRect,
) -> (u32, u32, [u32; 4], Vec<u8>) {
    if width == 0 || height == 0 {
        return (0, 0, [0, 0, 0, 0], Vec::new());
    }
    #[cfg(not(target_os = "android"))]
    {
        let kcrop = normalized_to_kimochi_crop(region);
        let rect = kimochi_capture::crop_rect(Some(kcrop), width, height)
            .unwrap_or([0, 0, width, height]);
        let [x0, y0, cw, ch] = rect;
        let out = crop_pixel_rgba(
            rgba,
            width,
            height,
            PixelRect {
                x: x0,
                y: y0,
                width: cw,
                height: ch,
            },
        );
        (cw, ch, rect, out)
    }
    #[cfg(target_os = "android")]
    {
        let r = region.clamped();
        let x0 = ((r.x * f64::from(width)).floor() as u32).min(width.saturating_sub(1));
        let y0 = ((r.y * f64::from(height)).floor() as u32).min(height.saturating_sub(1));
        let cw = ((r.width * f64::from(width)).round() as u32)
            .max(1)
            .min(width.saturating_sub(x0));
        let ch = ((r.height * f64::from(height)).round() as u32)
            .max(1)
            .min(height.saturating_sub(y0));
        let out = crop_pixel_rgba(
            rgba,
            width,
            height,
            PixelRect {
                x: x0,
                y: y0,
                width: cw,
                height: ch,
            },
        );
        (cw, ch, [x0, y0, cw, ch], out)
    }
}

/// Crops a tightly packed RGBA8 buffer to a pixel rectangle.
pub fn crop_pixel_rgba(rgba: &[u8], width: u32, height: u32, rect: PixelRect) -> Vec<u8> {
    if width == 0 || height == 0 || rect.width == 0 || rect.height == 0 {
        return Vec::new();
    }
    let expected = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    let x0 = rect.x.min(width.saturating_sub(1));
    let y0 = rect.y.min(height.saturating_sub(1));
    let cw = rect.width.min(width.saturating_sub(x0));
    let ch = rect.height.min(height.saturating_sub(y0));
    if cw == 0 || ch == 0 {
        return Vec::new();
    }

    #[cfg(not(target_os = "android"))]
    if rgba.len() >= expected {
        return kimochi_capture::pixels::crop_pixels(rgba, width, [x0, y0, cw, ch]);
    }

    let _ = expected;
    let mut out = vec![0u8; (cw as usize) * (ch as usize) * 4];
    let src_stride = (width as usize) * 4;
    let dst_stride = (cw as usize) * 4;
    for row in 0..(ch as usize) {
        let src_start = (y0 as usize + row) * src_stride + (x0 as usize) * 4;
        let dst_start = row * dst_stride;
        if src_start + dst_stride <= rgba.len() {
            out[dst_start..dst_start + dst_stride]
                .copy_from_slice(&rgba[src_start..src_start + dst_stride]);
        }
    }
    out
}

/// Computes target thumbnail dimensions keeping aspect ratio so longest edge <= `max_edge`.
pub fn fit_within(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    if width == 0 || height == 0 || max_edge == 0 {
        return (width, height);
    }
    #[cfg(not(target_os = "android"))]
    {
        kimochi_capture::pixels::fit_within(width, height, max_edge)
    }
    #[cfg(target_os = "android")]
    {
        let longest = width.max(height);
        if longest <= max_edge {
            return (width, height);
        }
        (
            (u64::from(width) * u64::from(max_edge) / u64::from(longest)).max(1) as u32,
            (u64::from(height) * u64::from(max_edge) / u64::from(longest)).max(1) as u32,
        )
    }
}

/// Fast CPU box-filter downscaler for RGBA8 thumbnails.
pub fn box_downscale_rgba(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return Vec::new();
    }
    if src_w == dst_w && src_h == dst_h {
        return rgba.to_vec();
    }
    #[cfg(not(target_os = "android"))]
    {
        let expected = (src_w as usize).saturating_mul(src_h as usize).saturating_mul(4);
        if rgba.len() >= expected {
            return kimochi_capture::pixels::box_downscale(rgba, src_w, src_h, dst_w, dst_h);
        }
    }
    let mut out = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    for dy in 0..(dst_h as usize) {
        let sy0 = (dy * src_h as usize) / dst_h as usize;
        let sy1 = (((dy + 1) * src_h as usize) / dst_h as usize)
            .max(sy0 + 1)
            .min(src_h as usize);
        for dx in 0..(dst_w as usize) {
            let sx0 = (dx * src_w as usize) / dst_w as usize;
            let sx1 = (((dx + 1) * src_w as usize) / dst_w as usize)
                .max(sx0 + 1)
                .min(src_w as usize);
            let mut sum = [0u64; 4];
            let mut count = 0u64;
            for sy in sy0..sy1 {
                let row_base = sy * (src_w as usize) * 4;
                for sx in sx0..sx1 {
                    let idx = row_base + sx * 4;
                    if idx + 3 < rgba.len() {
                        for c in 0..4 {
                            sum[c] += u64::from(rgba[idx + c]);
                        }
                        count += 1;
                    }
                }
            }
            let out_idx = (dy * (dst_w as usize) + dx) * 4;
            for (c, &s) in sum.iter().enumerate() {
                if let Some(avg) = (s + count / 2).checked_div(count) {
                    out[out_idx + c] = avg as u8;
                }
            }
        }
    }
    out
}

/// Converts tightly packed RGBA8 pixels into 8-bit Rec. 601 greyscale luminance values.
pub fn rgba_to_greyscale(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let pixel_count = (width as usize).saturating_mul(height as usize);
    if pixel_count == 0 || rgba.len() < pixel_count * 4 {
        return Vec::new();
    }
    let mut lumas = Vec::with_capacity(pixel_count);
    for px in rgba.as_chunks::<4>().0.iter().take(pixel_count) {
        let l = ((u32::from(px[0]) * 77 + u32::from(px[1]) * 150 + u32::from(px[2]) * 29) >> 8)
            as u8;
        lumas.push(l);
    }
    lumas
}

/// Applies Otsu-threshold adaptive binarization to an RGBA8 frame for outlined/translucent VN text.
pub fn binarize_rgba_otsu(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let lumas = rgba_to_greyscale(rgba, width, height);
    let pixel_count = lumas.len();
    if pixel_count == 0 {
        return rgba.to_vec();
    }
    let mut hist = [0u32; 256];
    for &l in &lumas {
        hist[l as usize] += 1;
    }

    let total = pixel_count as f64;
    let sum_all: f64 = hist
        .iter()
        .enumerate()
        .map(|(i, &c)| (i as f64) * f64::from(c))
        .sum();
    let mut sum_bg = 0.0f64;
    let mut weight_bg = 0.0f64;
    let mut max_var = -1.0f64;
    let mut threshold = 128u8;
    for (t, &count) in hist.iter().enumerate() {
        weight_bg += f64::from(count);
        if weight_bg == 0.0 {
            continue;
        }
        let weight_fg = total - weight_bg;
        if weight_fg == 0.0 {
            break;
        }
        sum_bg += (t as f64) * f64::from(count);
        let mean_bg = sum_bg / weight_bg;
        let mean_fg = (sum_all - sum_bg) / weight_fg;
        let diff = mean_bg - mean_fg;
        let between = weight_bg * weight_fg * diff * diff;
        if between > max_var {
            max_var = between;
            threshold = t as u8;
        }
    }

    let mut out = vec![255u8; pixel_count * 4];
    for (i, &l) in lumas.iter().enumerate() {
        let v = if l >= threshold { 255u8 } else { 0u8 };
        let base = i * 4;
        out[base] = v;
        out[base + 1] = v;
        out[base + 2] = v;
        out[base + 3] = 255;
    }
    out
}

/// Encodes tightly packed RGBA8 pixels into fast-compressed PNG bytes.
pub fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("Cannot encode empty frame as PNG".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        let frame = kimochi_capture::Frame {
            info: kimochi_capture::FrameInfo {
                source_id: String::new(),
                width,
                height,
                stride: (width as usize) * 4,
                full_width: width,
                full_height: height,
                crop_pixels: [0, 0, width, height],
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: 0.0,
                pixels_ms: 0.0,
                total_ms: 0.0,
            },
            pixels: rgba.to_vec(),
        };
        frame.png().map_err(|e| format!("PNG encode failed: {}", e.message))
    }
    #[cfg(target_os = "android")]
    {
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::{ExtendedColorType, ImageEncoder};
        let mut bytes = Vec::new();
        let encoder = PngEncoder::new_with_quality(
            &mut bytes,
            CompressionType::Fast,
            FilterType::NoFilter,
        );
        encoder
            .write_image(rgba, width, height, ExtendedColorType::Rgba8)
            .map_err(|e| format!("PNG encode failed: {e}"))?;
        Ok(bytes)
    }
}

/// Computes a 64-bit box-averaged perceptual `dHash` over an RGBA8 frame using
/// `kimochi-capture`'s SIMD-accelerated implementation on desktop.
pub fn compute_dhash(rgba: &[u8], width: u32, height: u32) -> u64 {
    #[cfg(not(target_os = "android"))]
    {
        kimochi_capture::dhash_rgba(rgba, width, height)
            .and_then(|hex| u64::from_str_radix(&hex, 16).ok())
            .unwrap_or(0)
    }
    #[cfg(target_os = "android")]
    {
        if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
            return 0;
        }
        let mut grid = [0u16; 9 * 8];
        for gy in 0..8usize {
            let py = ((gy * height as usize) / 8).min(height as usize - 1);
            for gx in 0..9usize {
                let px = ((gx * width as usize) / 9).min(width as usize - 1);
                let idx = (py * width as usize + px) * 4;
                let r = u16::from(rgba[idx]);
                let g = u16::from(rgba[idx + 1]);
                let b = u16::from(rgba[idx + 2]);
                grid[gy * 9 + gx] = (r * 77 + g * 150 + b * 29) >> 8;
            }
        }
        let mut hash = 0u64;
        for gy in 0..8usize {
            for gx in 0..8usize {
                hash = (hash << 1) | u64::from(grid[gy * 9 + gx] > grid[gy * 9 + gx + 1]);
            }
        }
        hash
    }
}

pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Computes a fast 64-bit content hash over RGBA pixels (`xxh3` via `kimochi-capture`
/// on desktop; FNV-1a fallback on Android).
pub fn compute_xxh3(rgba: &[u8], width: u32, height: u32) -> u64 {
    #[cfg(not(target_os = "android"))]
    {
        let frame = kimochi_capture::Frame {
            info: kimochi_capture::FrameInfo {
                source_id: String::new(),
                width,
                height,
                stride: (width as usize) * 4,
                full_width: width,
                full_height: height,
                crop_pixels: [0, 0, width, height],
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: 0.0,
                pixels_ms: 0.0,
                total_ms: 0.0,
            },
            pixels: rgba.to_vec(),
        };
        kimochi_capture::hash::content_key(&frame)
    }
    #[cfg(target_os = "android")]
    {
        let _ = (width, height);
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        for &b in rgba {
            h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
        }
        h
    }
}

// ---------------------------------------------------------------------------
// Local Text Observer (macOS LiveTextObserver availability hook)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTextObserverStatus {
    pub supported: bool,
    pub engine: String,
    pub minimum_os: String,
    pub private_api: bool,
    pub detail: String,
    pub timeouts: u32,
}

pub fn local_text_observer_status() -> LocalTextObserverStatus {
    #[cfg(not(target_os = "android"))]
    {
        let s = kimochi_capture::platform_observer().status();
        LocalTextObserverStatus {
            supported: s.supported,
            engine: s.engine.to_string(),
            minimum_os: s.minimum_os.to_string(),
            private_api: s.private_api,
            detail: s.detail,
            timeouts: s.timeouts,
        }
    }
    #[cfg(target_os = "android")]
    {
        LocalTextObserverStatus {
            supported: false,
            engine: "none".to_string(),
            minimum_os: String::new(),
            private_api: false,
            detail: "Local text observer is not available on Android.".to_string(),
            timeouts: 0,
        }
    }
}

// ---------------------------------------------------------------------------
// Core Capture Types & Trait
// ---------------------------------------------------------------------------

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

#[cfg(not(target_os = "android"))]
impl From<kimochi_capture::CaptureError> for CaptureError {
    fn from(err: kimochi_capture::CaptureError) -> Self {
        Self {
            code: err.code.to_string(),
            message: err.message,
        }
    }
}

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

/// Legacy alias kept for external/test compatibility while exposing `CaptureSource`.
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

/// Lightweight RGBA frame struct consumed by `ocr.rs` and `ocr_engines/`.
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
        let pixel_hash = compute_xxh3(&rgba, width, height);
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

#[cfg(test)]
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
    let pixel_hash = compute_xxh3(&rgba, width, height);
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

/// Platform capture backend contract implemented by `KimochiBackendAdapter` and test mocks.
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
            let scaled =
                box_downscale_rgba(&frame.rgba, frame.info.width, frame.info.height, tw, th);
            frame.info.width = tw;
            frame.info.height = th;
            frame.dhash = compute_dhash(&scaled, tw, th);
            frame.pixel_hash = compute_xxh3(&scaled, tw, th);
            frame.rgba = scaled;
        }
        Ok(frame)
    }

    fn last_error(&self) -> Option<&str> {
        None
    }

    fn close(&mut self) {}
}

// ---------------------------------------------------------------------------
// Desktop adapter over `kimochi_capture::CaptureBackend`
// ---------------------------------------------------------------------------

#[cfg(not(target_os = "android"))]
struct KimochiBackendAdapter {
    inner: Box<dyn kimochi_capture::CaptureBackend>,
    last_error: Option<String>,
}

#[cfg(not(target_os = "android"))]
impl KimochiBackendAdapter {
    fn new(inner: Box<dyn kimochi_capture::CaptureBackend>) -> Self {
        Self {
            inner,
            last_error: None,
        }
    }

    fn map_permission(raw: &str) -> CapturePermission {
        match raw {
            "granted" => CapturePermission::Granted,
            "promptOnSelect" | "prompt_on_select" => CapturePermission::PromptOnSelect,
            "denied" | "not_granted" => CapturePermission::Denied,
            _ => CapturePermission::Unsupported,
        }
    }

    fn map_frame(kframe: kimochi_capture::Frame) -> CaptureFrame {
        let dhash = compute_dhash(&kframe.pixels, kframe.info.width, kframe.info.height);
        let pixel_hash = kimochi_capture::hash::content_key(&kframe);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let frame_id = FRAME_SEQ.fetch_add(1, Ordering::Relaxed);
        let info = CaptureFrameInfo {
            frame_id,
            source_id: kframe.info.source_id,
            width: kframe.info.width,
            height: kframe.info.height,
            full_width: kframe.info.full_width,
            full_height: kframe.info.full_height,
            crop_pixels: kframe.info.crop_pixels,
            scale_factor: kframe.info.scale_factor,
            source_bounds: kframe.info.source_bounds.map(|r| CaptureRect {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
            }),
            captured_at_ms: now_ms,
            acquire_ms: kframe.info.acquisition_ms,
            total_ms: kframe.info.total_ms,
        };
        CaptureFrame {
            info,
            rgba: kframe.pixels,
            dhash,
            pixel_hash,
        }
    }

    fn to_kimochi_request(request: &CaptureRequest) -> kimochi_capture::CaptureRequest {
        kimochi_capture::CaptureRequest {
            source_id: request.source_id.clone(),
            crop: request.crop.map(normalized_to_kimochi_crop),
        }
    }
}

#[cfg(not(target_os = "android"))]
impl CaptureBackend for KimochiBackendAdapter {
    fn capabilities(&self) -> CaptureCapabilities {
        let c = self.inner.capabilities();
        CaptureCapabilities {
            backend: c.backend.to_string(),
            enumeration: c.enumeration,
            system_picker_required: c.system_picker_required,
            retained_session: c.retained_session,
        }
    }

    fn permission(&self) -> CapturePermission {
        Self::map_permission(self.inner.permission())
    }

    fn request_permission(&mut self) -> bool {
        let granted = self.inner.request_permission();
        #[cfg(target_os = "linux")]
        if !granted {
            if let Some(err) = kimochi_capture::last_portal_pick_error() {
                self.last_error = Some(err);
            }
        }
        if granted {
            self.last_error = None;
        }
        granted
    }

    fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
        let backend_name = self.inner.capabilities().backend.to_string();
        match self.inner.enumerate() {
            Ok(sources) => {
                self.last_error = None;
                Ok(sources
                    .into_iter()
                    .map(|src| {
                        let pid = kimochi_capture::SourceId::parse(&src.id).and_then(|s| s.pid());
                        let kind = if src.kind == "display" {
                            CaptureSourceKind::Display
                        } else {
                            CaptureSourceKind::Window
                        };
                        CaptureSource {
                            id: src.id,
                            kind,
                            title: src.name,
                            app_name: src.app,
                            pid,
                            bounds: src.bounds.map(|b| CaptureRect {
                                x: b.x,
                                y: b.y,
                                width: b.width,
                                height: b.height,
                            }),
                            on_screen: src.on_screen,
                            backend: backend_name.clone(),
                        }
                    })
                    .collect())
            }
            Err(err) => {
                self.last_error = Some(err.message.clone());
                Err(err.into())
            }
        }
    }

    fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
        let kreq = Self::to_kimochi_request(request);
        match self.inner.capture(&kreq) {
            Ok(frame) => {
                self.last_error = None;
                Ok(Self::map_frame(frame))
            }
            Err(err) => {
                self.last_error = Some(err.message.clone());
                Err(err.into())
            }
        }
    }

    fn capture_after(
        &mut self,
        request: &CaptureRequest,
        after: Instant,
    ) -> CaptureResult<CaptureFrame> {
        let kreq = Self::to_kimochi_request(request);
        #[cfg(target_os = "linux")]
        let res = self.inner.capture_after(&kreq, after);
        #[cfg(not(target_os = "linux"))]
        let res = {
            let _ = after;
            self.inner.capture(&kreq)
        };
        match res {
            Ok(frame) => {
                self.last_error = None;
                Ok(Self::map_frame(frame))
            }
            Err(err) => {
                self.last_error = Some(err.message.clone());
                Err(err.into())
            }
        }
    }

    fn thumbnail(&mut self, source_id: &str, max_edge: u32) -> CaptureResult<CaptureFrame> {
        let edge = max_edge.max(32);
        match self.inner.thumbnail(source_id, edge) {
            Ok(kframe) => {
                self.last_error = None;
                let mut frame = Self::map_frame(kframe);
                let (tw, th) = fit_within(frame.info.width, frame.info.height, edge);
                if tw != frame.info.width || th != frame.info.height {
                    let scaled = box_downscale_rgba(
                        &frame.rgba,
                        frame.info.width,
                        frame.info.height,
                        tw,
                        th,
                    );
                    frame.info.width = tw;
                    frame.info.height = th;
                    frame.dhash = compute_dhash(&scaled, tw, th);
                    frame.pixel_hash = compute_xxh3(&scaled, tw, th);
                    frame.rgba = scaled;
                }
                Ok(frame)
            }
            Err(err) => {
                self.last_error = Some(err.message.clone());
                Err(err.into())
            }
        }
    }

    fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    fn close(&mut self) {
        self.inner.close();
    }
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

/// Selects the best capture backend for the current OS & compositor session via `kimochi-capture`.
pub fn platform_backend() -> Box<dyn CaptureBackend> {
    #[cfg(not(target_os = "android"))]
    {
        match kimochi_capture::platform_backend() {
            Ok(backend) => Box::new(KimochiBackendAdapter::new(backend)),
            Err(err) => Box::new(UnsupportedCapture::with_reason(err.message)),
        }
    }
    #[cfg(target_os = "android")]
    {
        Box::new(UnsupportedCapture::with_reason(
            "Desktop window capture is unavailable on Android.",
        ))
    }
}

// ---------------------------------------------------------------------------
// Thread-safe CaptureManager owned by PlayController
// ---------------------------------------------------------------------------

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
/// Serializes backend calls (keeping Wayland/X11/WGC/ScreenCaptureKit state single-owner),
/// caches the latest captured preview PNG for `kyaru-media://` and `/api/v1/play/capture/preview`,
/// and caches short-lived source thumbnails.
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

    pub fn local_text_observer_status(&self) -> LocalTextObserverStatus {
        local_text_observer_status()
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
        let frame = {
            let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
            guard.capture(request)?
        };
        self.finalize_captured_frame(frame, request.binarize)
    }

    pub fn capture_frame_after(
        &self,
        request: &CaptureRequest,
        after: Instant,
    ) -> CaptureResult<CaptureFrame> {
        let frame = {
            let mut guard = self.backend.lock().unwrap_or_else(|e| e.into_inner());
            guard.capture_after(request, after)?
        };
        self.finalize_captured_frame(frame, request.binarize)
    }

    fn finalize_captured_frame(
        &self,
        mut frame: CaptureFrame,
        binarize: bool,
    ) -> CaptureResult<CaptureFrame> {
        if binarize {
            let bin = binarize_rgba_otsu(&frame.rgba, frame.info.width, frame.info.height);
            frame.dhash = compute_dhash(&bin, frame.info.width, frame.info.height);
            frame.pixel_hash = compute_xxh3(&bin, frame.info.width, frame.info.height);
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
                guard.retain(|_, v| {
                    now.saturating_duration_since(v.captured_at) < THUMBNAIL_CACHE_TTL
                });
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
    fn source_id_parsing_and_formatting_round_trip_across_platforms() {
        let cases = [
            (
                CapturePlatform::Wayland,
                CaptureSourceKind::Window,
                "0x55ab",
                Some(4242),
                "wayland:window:0x55ab:4242",
            ),
            (
                CapturePlatform::Portal,
                CaptureSourceKind::Display,
                "87",
                None,
                "portal:display:87",
            ),
            (
                CapturePlatform::X11,
                CaptureSourceKind::Window,
                "0x3a00004",
                None,
                "x11:window:0x3a00004",
            ),
            (
                CapturePlatform::Windows,
                CaptureSourceKind::Window,
                "0x000A0B2C",
                Some(9001),
                "windows:window:0x000A0B2C:9001",
            ),
            (
                CapturePlatform::MacOs,
                CaptureSourceKind::Display,
                "1",
                None,
                "macos:display:1",
            ),
            (
                CapturePlatform::Gamescope,
                CaptureSourceKind::Window,
                "730",
                Some(512),
                "gamescope:window:730:512",
            ),
        ];

        for (platform, kind, handle, pid, expected) in cases {
            let formatted = format_source_id(platform, kind, handle, pid);
            assert_eq!(formatted, expected);
            let parsed = parse_source_id(&formatted).expect("valid source id");
            assert_eq!(parsed.platform, platform);
            assert_eq!(parsed.kind, kind);
            assert_eq!(parsed.handle, handle);
            assert_eq!(parsed.pid, pid);
        }

        for bad in ["", "unknown:window:1", "wayland:display:", "x11:window:1:badpid"] {
            assert_eq!(parse_source_id(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn normalized_crop_and_strided_bgrx_conversion_via_kimochi_capture() {
        // 4x2 BGRx image with 20-byte stride (4 bytes padding per row)
        let mut src = vec![0u8; 20 * 2];
        let off = 20 + 4; // pixel (1, 1)
        src[off] = 10; // B
        src[off + 1] = 20; // G
        src[off + 2] = 30; // R
        src[off + 3] = 0; // X (should become 255)

        let (w, h, rgba) = convert_stride_to_rgba(
            &src,
            4,
            2,
            20,
            PixelOrder::Bgrx,
            Some(PixelRect {
                x: 1,
                y: 1,
                width: 2,
                height: 1,
            }),
        )
        .expect("convert stride");
        assert_eq!((w, h), (2, 1));
        assert_eq!(&rgba[0..4], &[30, 20, 10, 255]);

        let mut img = vec![0u8; 100 * 100 * 4];
        for y in 0..100u32 {
            for x in 0..100u32 {
                let i = ((y * 100 + x) as usize) * 4;
                let v = (x * 255 / 100) as u8;
                img[i] = v;
                img[i + 1] = v;
                img[i + 2] = v;
                img[i + 3] = 255;
            }
        }
        let (cw, ch, rect, cropped) = crop_normalized_rgba(
            &img,
            100,
            100,
            NormalizedRect {
                x: 0.1,
                y: 0.5,
                width: 0.5,
                height: 0.25,
            },
        );
        assert_eq!((cw, ch), (50, 25));
        assert_eq!(rect, [10, 50, 50, 25]);
        assert_eq!(cropped.len(), 50 * 25 * 4);

        let grey = rgba_to_greyscale(&cropped, cw, ch);
        assert_eq!(grey.len(), (cw * ch) as usize);

        let bin = binarize_rgba_otsu(&cropped, cw, ch);
        assert!(bin
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| (px[0] == 0 || px[0] == 255) && px[3] == 255));

        let hash_a = compute_xxh3(&cropped, cw, ch);
        let mut tweaked = cropped.clone();
        tweaked[0] = tweaked[0].wrapping_add(1);
        let hash_b = compute_xxh3(&tweaked, cw, ch);
        assert_ne!(hash_a, hash_b);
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

        let obs = mgr.local_text_observer_status();
        assert!(!obs.engine.is_empty());
    }
}
