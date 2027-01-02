//! Shared OCR result types, image adapters, panic guard, spatial grouping, and furigana filter.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::play::capture_bridge::{encode_rgba_png, CapturedFrame};

pub use super::surface::{
    attach_surfaces_to_blocks, attach_surfaces_to_lines, sample_box_surface, BoxSurface, TextTone,
};

pub const PANIC_PREFIX: &str = "OCR engine panicked: ";

/// Runs `f`, turning any unwinding panic from ONNX Runtime / DirectML / Candle into a clean
/// `Err(String)` prefixed with [`PANIC_PREFIX`] so callers can rebuild a poisoned session.
pub fn guarded_panic<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(res) => res,
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "unknown panic".to_string()
            };
            Err(format!("{PANIC_PREFIX}{msg}"))
        }
    }
}

/// Shared image handle passed to all OCR engines and `TextObserver`.
#[cfg(not(target_os = "android"))]
#[derive(Clone)]
pub struct OcrImage {
    frame: Arc<kimochi_capture::Frame>,
    captured_at_ms: i64,
}

#[cfg(not(target_os = "android"))]
impl OcrImage {
    pub fn from_capture_frame(frame: Arc<kimochi_capture::Frame>, captured_at_ms: i64) -> Self {
        Self {
            frame,
            captured_at_ms,
        }
    }

    pub fn from_kyaru_frame(frame: &CapturedFrame, source_id: &str, crop_pixels: [u32; 4]) -> Self {
        let stride = (frame.width as usize).saturating_mul(4);
        let kc_frame = kimochi_capture::Frame {
            info: kimochi_capture::FrameInfo {
                source_id: source_id.to_string(),
                width: frame.width,
                height: frame.height,
                stride,
                full_width: frame.width,
                full_height: frame.height,
                crop_pixels,
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: 0.0,
                pixels_ms: 0.0,
                total_ms: 0.0,
            },
            pixels: frame.rgba.clone(),
        };
        Self {
            frame: Arc::new(kc_frame),
            captured_at_ms: frame.captured_at_ms,
        }
    }

    pub fn frame(&self) -> Arc<kimochi_capture::Frame> {
        Arc::clone(&self.frame)
    }

    pub fn captured_at_ms(&self) -> i64 {
        self.captured_at_ms
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.frame.info.width, self.frame.info.height)
    }

    pub fn rgb(&self) -> Result<image::RgbImage, String> {
        let (w, h) = (self.frame.info.width as usize, self.frame.info.height as usize);
        if w == 0 || h == 0 {
            return Err("empty frame".into());
        }
        let stride = self.frame.info.stride.max(w * 4);
        if self.frame.pixels.len() < stride.saturating_mul(h - 1).saturating_add(w * 4) {
            return Err("frame pixel buffer shorter than geometry".into());
        }
        let rgb = kimochi_capture::pixels::rgba_rows_to_rgb(&self.frame.pixels, w, h, stride);
        image::RgbImage::from_raw(self.frame.info.width, self.frame.info.height, rgb)
            .ok_or_else(|| "could not construct RGB image".to_string())
    }

    pub fn grey(&self) -> Result<kimochi_vocr::Grey, String> {
        let (w, h) = (self.frame.info.width as usize, self.frame.info.height as usize);
        if w == 0 || h == 0 {
            return Err("empty frame".into());
        }
        let stride = self.frame.info.stride.max(w * 4);
        if self.frame.pixels.len() < stride.saturating_mul(h - 1).saturating_add(w * 4) {
            return Err("frame pixel buffer shorter than geometry".into());
        }
        Ok(kimochi_vocr::Grey::from_interleaved(
            &self.frame.pixels,
            w,
            h,
            stride,
            4,
        ))
    }

    pub fn png(&self) -> Result<Vec<u8>, String> {
        let (w, h) = (self.frame.info.width, self.frame.info.height);
        let row_bytes = (w as usize).saturating_mul(4);
        let stride = self.frame.info.stride.max(row_bytes);
        if stride == row_bytes {
            encode_rgba_png(&self.frame.pixels, w, h)
        } else {
            let mut tight = Vec::with_capacity(row_bytes.saturating_mul(h as usize));
            for y in 0..h as usize {
                let start = y * stride;
                tight.extend_from_slice(&self.frame.pixels[start..start + row_bytes]);
            }
            encode_rgba_png(&tight, w, h)
        }
    }
}

#[cfg(target_os = "android")]
#[derive(Clone)]
pub struct OcrImage {
    rgba: Arc<Vec<u8>>,
    width: u32,
    height: u32,
    captured_at_ms: i64,
}

#[cfg(target_os = "android")]
impl OcrImage {
    pub fn from_kyaru_frame(frame: &CapturedFrame, _source_id: &str, _crop_pixels: [u32; 4]) -> Self {
        Self {
            rgba: Arc::new(frame.rgba.clone()),
            width: frame.width,
            height: frame.height,
            captured_at_ms: frame.captured_at_ms,
        }
    }

    pub fn captured_at_ms(&self) -> i64 {
        self.captured_at_ms
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn rgb(&self) -> Result<image::RgbImage, String> {
        let (w, h) = (self.width as usize, self.height as usize);
        if w == 0 || h == 0 {
            return Err("empty frame".into());
        }
        let mut rgb = Vec::with_capacity(w.saturating_mul(h).saturating_mul(3));
        for px in self.rgba.chunks_exact(4).take(w.saturating_mul(h)) {
            rgb.push(px[0]);
            rgb.push(px[1]);
            rgb.push(px[2]);
        }
        image::RgbImage::from_raw(self.width, self.height, rgb)
            .ok_or_else(|| "could not construct RGB image".to_string())
    }

    pub fn png(&self) -> Result<Vec<u8>, String> {
        encode_rgba_png(&self.rgba, self.width, self.height)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub confidence: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<BoxSurface>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBlock {
    pub text: String,
    pub lines: Vec<OcrLine>,
    /// Bounding box `[x0, y0, x1, y1]` in frame pixels.
    pub bbox: [f64; 4],
    /// Sum of individual line areas (used to identify the dialogue box vs HUD).
    pub area: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<BoxSurface>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrObservation {
    pub engine: String,
    pub lines: Vec<OcrLine>,
    pub blocks: Vec<OcrBlock>,
    pub cached: bool,
    pub observed_at_ms: i64,
}

/// Converts a Kimochi OCR JSON response (`textAnnotations` / `groups`) into Kyaru's [`OcrLine`] list.
pub fn value_to_ocr_lines(value: &Value) -> Vec<OcrLine> {
    if let Some(annotations) = value.get("textAnnotations").and_then(Value::as_array) {
        let mut lines = Vec::new();
        for (idx, ann) in annotations.iter().enumerate() {
            // Annotation 0 is the aggregate in Kimochi's cloud/local contract.
            if idx == 0 {
                continue;
            }
            if ann.get("granularity").and_then(Value::as_str) == Some("aggregate") {
                continue;
            }
            let Some(text) = ann.get("description").and_then(Value::as_str) else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some(vertices) = ann
                .get("boundingPoly")
                .and_then(|bp| bp.get("vertices"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let (mut x0, mut y0, mut x1, mut y1) =
                (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
            for v in vertices {
                if let (Some(x), Some(y)) = (
                    v.get("x").and_then(Value::as_f64),
                    v.get("y").and_then(Value::as_f64),
                ) {
                    x0 = x0.min(x);
                    y0 = y0.min(y);
                    x1 = x1.max(x);
                    y1 = y1.max(y);
                }
            }
            if x1 > x0 && y1 > y0 {
                let confidence = ann
                    .get("confidence")
                    .and_then(Value::as_f64)
                    .map(|c| c as f32)
                    .unwrap_or(0.95);
                lines.push(OcrLine {
                    text: trimmed.to_string(),
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                    confidence,
                    surface: None,
                });
            }
        }
        if !lines.is_empty() {
            return lines;
        }
    }

    // Fallback to `groups` if `textAnnotations` had no per-line entries.
    if let Some(groups) = value.get("groups").and_then(Value::as_array) {
        let mut lines = Vec::new();
        for g in groups {
            let Some(text) = g.get("text").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            if text.is_empty() {
                continue;
            }
            let Some(bbox) = g.get("bbox").and_then(Value::as_array) else {
                continue;
            };
            if bbox.len() == 4 {
                if let (Some(x0), Some(y0), Some(x1), Some(y1)) = (
                    bbox[0].as_f64(),
                    bbox[1].as_f64(),
                    bbox[2].as_f64(),
                    bbox[3].as_f64(),
                ) {
                    if x1 > x0 && y1 > y0 {
                        let confidence = g
                            .get("confidence")
                            .and_then(Value::as_f64)
                            .map(|c| c as f32)
                            .unwrap_or(0.95);
                        lines.push(OcrLine {
                            text: text.to_string(),
                            x: x0,
                            y: y0,
                            width: x1 - x0,
                            height: y1 - y0,
                            confidence,
                            surface: None,
                        });
                    }
                }
            }
        }
        return lines;
    }

    Vec::new()
}

/// Spatial clustering of OCR lines into logical blocks (dialogue box, nameplate,
/// HUD, menu) ordered from largest area to smallest.
pub fn group_ocr_lines_into_blocks(lines: &[OcrLine]) -> Vec<OcrBlock> {
    let mut non_empty: Vec<OcrLine> = lines
        .iter()
        .filter(|l| !l.text.trim().is_empty() && l.width > 0.0 && l.height > 0.0)
        .cloned()
        .collect();
    if non_empty.is_empty() {
        return Vec::new();
    }
    non_empty.sort_by(|a, b| {
        a.y.partial_cmp(&b.y)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut groups: Vec<Vec<OcrLine>> = Vec::new();
    for line in non_empty {
        let mut placed = false;
        for group in &mut groups {
            if belongs_to_group(group, &line) {
                group.push(line.clone());
                placed = true;
                break;
            }
        }
        if !placed {
            groups.push(vec![line]);
        }
    }

    let mut blocks: Vec<OcrBlock> = groups
        .into_iter()
        .map(|mut glines| {
            glines.sort_by(|a, b| {
                a.y.partial_cmp(&b.y)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
            });
            let mut x0 = f64::INFINITY;
            let mut y0 = f64::INFINITY;
            let mut x1 = f64::NEG_INFINITY;
            let mut y1 = f64::NEG_INFINITY;
            let mut area = 0.0;
            let mut joined = String::new();
            for (idx, l) in glines.iter().enumerate() {
                if idx > 0 {
                    joined.push('\n');
                }
                joined.push_str(l.text.trim());
                x0 = x0.min(l.x);
                y0 = y0.min(l.y);
                x1 = x1.max(l.x + l.width);
                y1 = y1.max(l.y + l.height);
                area += l.width * l.height;
            }
            let first_surf = glines.iter().find_map(|l| l.surface.as_ref());
            let last_surf = glines.iter().rev().find_map(|l| l.surface.as_ref());
            let surface = match (first_surf, last_surf) {
                (Some(top), Some(bottom)) => Some(super::surface::combine_box_surfaces(top, bottom)),
                _ => None,
            };
            OcrBlock {
                text: joined,
                lines: glines,
                bbox: [x0, y0, x1, y1],
                area,
                surface,
            }
        })
        .collect();

    blocks.sort_by(|a, b| {
        b.area
            .partial_cmp(&a.area)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    blocks
}

fn belongs_to_group(group: &[OcrLine], candidate: &OcrLine) -> bool {
    group.iter().any(|existing| {
        let ref_h = existing.height.max(candidate.height).max(8.0);
        let vert_gap = if candidate.y >= existing.y + existing.height {
            candidate.y - (existing.y + existing.height)
        } else if existing.y >= candidate.y + candidate.height {
            existing.y - (candidate.y + candidate.height)
        } else {
            0.0
        };
        let horiz_overlap = candidate.x <= existing.x + existing.width + ref_h * 2.0
            && existing.x <= candidate.x + candidate.width + ref_h * 2.0;
        vert_gap <= ref_h * 1.4 && horiz_overlap
    })
}

/// Kimochi-style furigana and small-text filter (`strength` in `1..=5`).
pub fn filter_furigana_lines(lines: Vec<OcrLine>, strength: u8) -> Vec<OcrLine> {
    if lines.len() <= 1 {
        return lines;
    }
    let ratio = match strength.clamp(1, 5) {
        1 => 0.48,
        2 => 0.55,
        3 => 0.62,
        4 => 0.70,
        _ => 0.78,
    };
    let mut minor_sizes: Vec<f64> = lines
        .iter()
        .filter(|l| !l.text.trim().is_empty() && l.width > 0.0 && l.height > 0.0)
        .map(|l| l.width.min(l.height))
        .collect();
    if minor_sizes.len() <= 1 {
        return lines;
    }
    minor_sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let ref_idx = ((minor_sizes.len() - 1) * 3) / 4;
    let ref_size = minor_sizes[ref_idx];
    let threshold = ref_size * ratio;
    let filtered: Vec<OcrLine> = lines
        .iter()
        .filter(|l| l.width.min(l.height) >= threshold)
        .cloned()
        .collect();
    if filtered.is_empty() {
        lines
    } else {
        filtered
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_dialogue_lines_separately_from_nameplate() {
        let lines = vec![
            OcrLine {
                text: "ヒロイン".into(),
                x: 80.0,
                y: 500.0,
                width: 120.0,
                height: 28.0,
                confidence: 0.99,
                surface: None,
            },
            OcrLine {
                text: "「おはよう、今日もいい天気だね。」".into(),
                x: 80.0,
                y: 620.0,
                width: 640.0,
                height: 36.0,
                confidence: 0.98,
                surface: None,
            },
            OcrLine {
                text: "「早く学校へ行こうよ！」".into(),
                x: 80.0,
                y: 668.0,
                width: 520.0,
                height: 36.0,
                confidence: 0.97,
                surface: None,
            },
        ];
        let blocks = group_ocr_lines_into_blocks(&lines);
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0].text.contains("おはよう"));
        assert!(blocks[0].text.contains("学校"));
        assert_eq!(blocks[1].text, "ヒロイン");
    }

    #[test]
    fn filters_furigana_and_small_text_by_strength() {
        let lines = vec![
            OcrLine {
                text: "かんじ".into(),
                x: 100.0,
                y: 590.0,
                width: 60.0,
                height: 14.0,
                confidence: 0.9,
                surface: None,
            },
            OcrLine {
                text: "ヒント".into(),
                x: 100.0,
                y: 550.0,
                width: 90.0,
                height: 24.0,
                confidence: 0.95,
                surface: None,
            },
            OcrLine {
                text: "漢字の読み方を調べる。".into(),
                x: 100.0,
                y: 610.0,
                width: 500.0,
                height: 36.0,
                confidence: 0.98,
                surface: None,
            },
            OcrLine {
                text: "次の行も普通に表示される。".into(),
                x: 100.0,
                y: 655.0,
                width: 520.0,
                height: 36.0,
                confidence: 0.98,
                surface: None,
            },
        ];
        let balanced = filter_furigana_lines(lines.clone(), 3);
        assert_eq!(balanced.len(), 3);
        assert!(!balanced.iter().any(|l| l.text == "かんじ"));

        let strict = filter_furigana_lines(lines, 5);
        assert_eq!(strict.len(), 2);
        assert!(strict.iter().all(|l| l.height >= 36.0));
    }
}
