//! Frame background color sampler for Kimochi-style `Blend` overlay surfaces.
//!
//! Samples a thin outer perimeter ring around each detected OCR box while the
//! captured RGBA frame is still in memory, quantizing colors into 4096 12-bit
//! RGB bins (`4` bits/channel) so glyph and furigana strokes inside the box
//! never pollute the estimated dialogue surface fill or WCAG text tone.

use serde::{Deserialize, Serialize};

use crate::play::capture_bridge::CapturedFrame;

use super::ocr_result::{OcrBlock, OcrLine};

const MIN_OPAQUE_ALPHA: u8 = 32;
const MAX_SAMPLES_PER_SIDE: usize = 400;
const DOMINANT_BIN_SHARE: f64 = 0.35;
const NUM_BINS: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextTone {
    Light,
    Dark,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxSurface {
    pub top_hex: String,
    pub bottom_hex: String,
    pub text_tone: TextTone,
}

#[derive(Clone, Copy)]
struct BinAccum {
    bin: u16,
    count: u32,
    sum_r: u32,
    sum_g: u32,
    sum_b: u32,
}

struct HistogramScratch {
    /// `0` means unused; otherwise `index + 1` into `bins`.
    slot_for_bin: [u16; NUM_BINS],
    bins: Vec<BinAccum>,
}

impl HistogramScratch {
    fn new() -> Self {
        Self {
            slot_for_bin: [0u16; NUM_BINS],
            bins: Vec::with_capacity(64),
        }
    }

    fn clear(&mut self) {
        for entry in &self.bins {
            self.slot_for_bin[usize::from(entry.bin)] = 0;
        }
        self.bins.clear();
    }

    fn push_rgb(&mut self, rgb: [u8; 3]) {
        let [r, g, b] = rgb;
        let bin = ((u16::from(r >> 4)) << 8) | ((u16::from(g >> 4)) << 4) | u16::from(b >> 4);
        let slot = self.slot_for_bin[usize::from(bin)];
        if slot == 0 {
            let next_slot = (self.bins.len() + 1) as u16;
            self.slot_for_bin[usize::from(bin)] = next_slot;
            self.bins.push(BinAccum {
                bin,
                count: 1,
                sum_r: u32::from(r),
                sum_g: u32::from(g),
                sum_b: u32::from(b),
            });
        } else {
            let entry = &mut self.bins[usize::from(slot - 1)];
            entry.count += 1;
            entry.sum_r += u32::from(r);
            entry.sum_g += u32::from(g);
            entry.sum_b += u32::from(b);
        }
    }

    fn dominant_rgb(&mut self, groups: &[&[[u8; 3]]], min_share: Option<f64>) -> Option<[u8; 3]> {
        self.clear();
        let mut total: u32 = 0;
        for group in groups {
            for &rgb in *group {
                self.push_rgb(rgb);
                total += 1;
            }
        }
        if total == 0 {
            return None;
        }
        let best = self.bins.iter().copied().max_by(|a, b| {
            a.count
                .cmp(&b.count)
                .then_with(|| b.bin.cmp(&a.bin))
        })?;
        if let Some(threshold) = min_share {
            if (f64::from(best.count) / f64::from(total)) < threshold {
                return None;
            }
        }
        let half = best.count / 2;
        let avg_r = ((best.sum_r + half) / best.count).min(255) as u8;
        let avg_g = ((best.sum_g + half) / best.count).min(255) as u8;
        let avg_b = ((best.sum_b + half) / best.count).min(255) as u8;
        Some([avg_r, avg_g, avg_b])
    }
}

fn format_hex_rgb([r, g, b]: [u8; 3]) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

fn parse_hex_rgb(hex: &str) -> Option<[u8; 3]> {
    let raw = hex.trim().strip_prefix('#')?;
    if raw.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
    let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
    let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
    Some([r, g, b])
}

fn srgb_channel_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// Computes WCAG 2.x relative luminance (`0.0..=1.0`) for an sRGB color whose
/// channels are in `0.0..=255.0`.
pub fn wcag_relative_luminance(r: f64, g: f64, b: f64) -> f64 {
    let r_lin = srgb_channel_to_linear((r / 255.0).clamp(0.0, 1.0));
    let g_lin = srgb_channel_to_linear((g / 255.0).clamp(0.0, 1.0));
    let b_lin = srgb_channel_to_linear((b / 255.0).clamp(0.0, 1.0));
    0.2126 * r_lin + 0.7152 * g_lin + 0.0722 * b_lin
}

fn wcag_contrast_ratio(l_a: f64, l_b: f64) -> f64 {
    let (lighter, darker) = if l_a >= l_b { (l_a, l_b) } else { (l_b, l_a) };
    (lighter + 0.05) / (darker + 0.05)
}

/// Picks `TextTone::Light` (`#ffffff`) vs `TextTone::Dark` (`#111111`) by higher
/// WCAG 2.x contrast ratio against the average fill of `top_rgb` and `bottom_rgb`.
pub fn choose_text_tone(top_rgb: [u8; 3], bottom_rgb: [u8; 3]) -> TextTone {
    let avg_r = (f64::from(top_rgb[0]) + f64::from(bottom_rgb[0])) * 0.5;
    let avg_g = (f64::from(top_rgb[1]) + f64::from(bottom_rgb[1])) * 0.5;
    let avg_b = (f64::from(top_rgb[2]) + f64::from(bottom_rgb[2])) * 0.5;
    let bg_lum = wcag_relative_luminance(avg_r, avg_g, avg_b);

    let light_text_lum = wcag_relative_luminance(255.0, 255.0, 255.0);
    let dark_text_lum = wcag_relative_luminance(17.0, 17.0, 17.0);

    let light_contrast = wcag_contrast_ratio(light_text_lum, bg_lum);
    let dark_contrast = wcag_contrast_ratio(dark_text_lum, bg_lum);
    if light_contrast >= dark_contrast {
        TextTone::Light
    } else {
        TextTone::Dark
    }
}

pub(crate) fn combine_box_surfaces(top: &BoxSurface, bottom: &BoxSurface) -> BoxSurface {
    let text_tone = match (parse_hex_rgb(&top.top_hex), parse_hex_rgb(&bottom.bottom_hex)) {
        (Some(t), Some(b)) => choose_text_tone(t, b),
        _ => top.text_tone,
    };
    BoxSurface {
        top_hex: top.top_hex.clone(),
        bottom_hex: bottom.bottom_hex.clone(),
        text_tone,
    }
}

fn sample_strip_strided(
    rgba: &[u8],
    stride: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    out: &mut Vec<[u8; 3]>,
) {
    let w = x1.saturating_sub(x0);
    let h = y1.saturating_sub(y0);
    let area = w.saturating_mul(h);
    if area == 0 {
        return;
    }
    let step = area.div_ceil(MAX_SAMPLES_PER_SIDE).max(1);
    let mut idx = 0usize;
    while idx < area {
        let py = y0 + (idx / w);
        let px = x0 + (idx % w);
        let off = py * stride + px * 4;
        if rgba[off + 3] >= MIN_OPAQUE_ALPHA {
            out.push([rgba[off], rgba[off + 1], rgba[off + 2]]);
        }
        idx += step;
    }
}

#[allow(clippy::too_many_arguments)]
fn sample_vertical_strip_split(
    rgba: &[u8],
    stride: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    mid_y: usize,
    upper_out: &mut Vec<[u8; 3]>,
    lower_out: &mut Vec<[u8; 3]>,
) {
    let w = x1.saturating_sub(x0);
    let h = y1.saturating_sub(y0);
    let area = w.saturating_mul(h);
    if area == 0 {
        return;
    }
    let step = area.div_ceil(MAX_SAMPLES_PER_SIDE).max(1);
    let mut idx = 0usize;
    while idx < area {
        let py = y0 + (idx / w);
        let px = x0 + (idx % w);
        let off = py * stride + px * 4;
        if rgba[off + 3] >= MIN_OPAQUE_ALPHA {
            let rgb = [rgba[off], rgba[off + 1], rgba[off + 2]];
            if py < mid_y {
                upper_out.push(rgb);
            } else {
                lower_out.push(rgb);
            }
        }
        idx += step;
    }
}

/// Samples a thin perimeter ring just outside `bbox` (`[x1, y1, x2, y2]` in frame
/// pixel coordinates) to estimate top/bottom background surface colors and WCAG
/// readable text tone without interference from interior glyph strokes.
pub fn sample_box_surface(
    rgba: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    bbox: [f64; 4],
) -> Option<BoxSurface> {
    if width == 0 || height == 0 {
        return None;
    }
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w.checked_mul(4)?;
    let effective_stride = if stride == 0 { row_bytes } else { stride };
    if effective_stride < row_bytes {
        return None;
    }
    let required_len = effective_stride
        .checked_mul(h - 1)?
        .checked_add(row_bytes)?;
    if rgba.len() < required_len {
        return None;
    }

    let [x1, y1, x2, y2] = bbox;
    if !x1.is_finite() || !y1.is_finite() || !x2.is_finite() || !y2.is_finite() {
        return None;
    }
    let bx0 = x1.min(x2);
    let by0 = y1.min(y2);
    let bx1 = x1.max(x2);
    let by1 = y1.max(y2);
    if bx1 <= bx0 || by1 <= by0 {
        return None;
    }
    if bx1 <= 0.0 || by1 <= 0.0 || bx0 >= width as f64 || by0 >= height as f64 {
        return None;
    }

    let ix0 = (bx0.floor() as i64).clamp(0, width as i64) as usize;
    let iy0 = (by0.floor() as i64).clamp(0, height as i64) as usize;
    let ix1 = (bx1.ceil() as i64).clamp(0, width as i64) as usize;
    let iy1 = (by1.ceil() as i64).clamp(0, height as i64) as usize;
    if ix1 <= ix0 || iy1 <= iy0 {
        return None;
    }

    let box_w = ix1 - ix0;
    let box_h = iy1 - iy0;
    let ring = (box_h.min(box_w) / 6).clamp(2, 6);

    let ox0 = ix0.saturating_sub(ring);
    let oy0 = iy0.saturating_sub(ring);
    let ox1 = (ix1 + ring).min(w);
    let oy1 = (iy1 + ring).min(h);
    let mid_y = iy0 + box_h.div_ceil(2);

    let mut top = Vec::with_capacity(MAX_SAMPLES_PER_SIDE);
    let mut bottom = Vec::with_capacity(MAX_SAMPLES_PER_SIDE);
    let mut left_upper = Vec::with_capacity(MAX_SAMPLES_PER_SIDE / 2);
    let mut left_lower = Vec::with_capacity(MAX_SAMPLES_PER_SIDE / 2);
    let mut right_upper = Vec::with_capacity(MAX_SAMPLES_PER_SIDE / 2);
    let mut right_lower = Vec::with_capacity(MAX_SAMPLES_PER_SIDE / 2);

    let has_outer_ring = oy0 < iy0 || iy1 < oy1 || ox0 < ix0 || ix1 < ox1;
    if has_outer_ring {
        sample_strip_strided(rgba, effective_stride, ox0, oy0, ox1, iy0, &mut top);
        sample_strip_strided(rgba, effective_stride, ox0, iy1, ox1, oy1, &mut bottom);
        sample_vertical_strip_split(
            rgba,
            effective_stride,
            ox0,
            iy0,
            ix0,
            iy1,
            mid_y,
            &mut left_upper,
            &mut left_lower,
        );
        sample_vertical_strip_split(
            rgba,
            effective_stride,
            ix1,
            iy0,
            ox1,
            iy1,
            mid_y,
            &mut right_upper,
            &mut right_lower,
        );
    } else {
        // Full-frame box touching all 4 boundaries simultaneously: sample a thin
        // 2px frame-edge border so edge-to-edge crops still resolve a surface.
        let edge_y = 2.min(h);
        let edge_x = 2.min(w);
        sample_strip_strided(rgba, effective_stride, 0, 0, w, edge_y, &mut top);
        sample_strip_strided(
            rgba,
            effective_stride,
            0,
            h.saturating_sub(edge_y),
            w,
            h,
            &mut bottom,
        );
        if h > edge_y * 2 {
            sample_vertical_strip_split(
                rgba,
                effective_stride,
                0,
                edge_y,
                edge_x,
                h - edge_y,
                h / 2,
                &mut left_upper,
                &mut left_lower,
            );
            if w > edge_x {
                sample_vertical_strip_split(
                    rgba,
                    effective_stride,
                    w - edge_x,
                    edge_y,
                    w,
                    h - edge_y,
                    h / 2,
                    &mut right_upper,
                    &mut right_lower,
                );
            }
        }
    }

    let mut scratch = HistogramScratch::new();
    let whole_ring: [&[[u8; 3]]; 6] = [
        &top,
        &bottom,
        &left_upper,
        &left_lower,
        &right_upper,
        &right_lower,
    ];
    let ring_fallback = scratch.dominant_rgb(&whole_ring, None)?;

    let top_rgb = scratch
        .dominant_rgb(&[&top], Some(DOMINANT_BIN_SHARE))
        .or_else(|| {
            scratch.dominant_rgb(
                &[&top, &left_upper, &right_upper],
                Some(DOMINANT_BIN_SHARE),
            )
        })
        .unwrap_or(ring_fallback);

    let bottom_rgb = scratch
        .dominant_rgb(&[&bottom], Some(DOMINANT_BIN_SHARE))
        .or_else(|| {
            scratch.dominant_rgb(
                &[&bottom, &left_lower, &right_lower],
                Some(DOMINANT_BIN_SHARE),
            )
        })
        .unwrap_or(ring_fallback);

    let text_tone = choose_text_tone(top_rgb, bottom_rgb);
    Some(BoxSurface {
        top_hex: format_hex_rgb(top_rgb),
        bottom_hex: format_hex_rgb(bottom_rgb),
        text_tone,
    })
}

/// Populates `line.surface` on each [`OcrLine`] using `frame`'s RGBA pixels.
pub fn attach_surfaces_to_lines(lines: &mut [OcrLine], frame: &CapturedFrame) {
    let stride = (frame.width as usize).saturating_mul(4);
    for line in lines {
        if line.width > 0.0 && line.height > 0.0 {
            line.surface = sample_box_surface(
                &frame.rgba,
                frame.width,
                frame.height,
                stride,
                [line.x, line.y, line.x + line.width, line.y + line.height],
            );
        }
    }
}

/// Populates `block.surface` (and any missing inner `line.surface`) on each
/// [`OcrBlock`] using `frame`'s RGBA pixels.
pub fn attach_surfaces_to_blocks(blocks: &mut [OcrBlock], frame: &CapturedFrame) {
    let stride = (frame.width as usize).saturating_mul(4);
    for block in blocks {
        for line in &mut block.lines {
            if line.surface.is_none() && line.width > 0.0 && line.height > 0.0 {
                line.surface = sample_box_surface(
                    &frame.rgba,
                    frame.width,
                    frame.height,
                    stride,
                    [line.x, line.y, line.x + line.width, line.y + line.height],
                );
            }
        }
        block.surface = sample_box_surface(
            &frame.rgba,
            frame.width,
            frame.height,
            stride,
            block.bbox,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_rgba_canvas(width: u32, height: u32, fill: [u8; 4]) -> Vec<u8> {
        let mut buf = Vec::with_capacity((width as usize) * (height as usize) * 4);
        for _ in 0..(width as usize * height as usize) {
            buf.extend_from_slice(&fill);
        }
        buf
    }

    fn fill_rect(
        buf: &mut [u8],
        (canvas_w, canvas_h): (u32, u32),
        [x0, y0, x1, y1]: [u32; 4],
        rgba: [u8; 4],
    ) {
        let x_end = x1.min(canvas_w);
        let y_end = y1.min(canvas_h);
        for y in y0.min(y_end)..y_end {
            for x in x0.min(x_end)..x_end {
                let off = ((y * canvas_w + x) as usize) * 4;
                buf[off..off + 4].copy_from_slice(&rgba);
            }
        }
    }

    #[test]
    fn samples_solid_dark_and_light_backgrounds_with_wcag_text_tones() {
        let (w, h) = (320, 120);
        let stride = (w as usize) * 4;

        let dark_canvas = make_rgba_canvas(w, h, [0x1a, 0x24, 0x36, 255]);
        let dark_surface =
            sample_box_surface(&dark_canvas, w, h, stride, [40.0, 30.0, 280.0, 74.0])
                .expect("dark surface");
        assert_eq!(dark_surface.top_hex, "#1a2436");
        assert_eq!(dark_surface.bottom_hex, "#1a2436");
        assert_eq!(dark_surface.text_tone, TextTone::Light);

        let light_canvas = make_rgba_canvas(w, h, [0xf5, 0xf2, 0xe8, 255]);
        let light_surface =
            sample_box_surface(&light_canvas, w, h, stride, [40.0, 30.0, 280.0, 74.0])
                .expect("light surface");
        assert_eq!(light_surface.top_hex, "#f5f2e8");
        assert_eq!(light_surface.bottom_hex, "#f5f2e8");
        assert_eq!(light_surface.text_tone, TextTone::Dark);

        // Verify camelCase + snake_case JSON wire representation
        let json = serde_json::to_value(&dark_surface).unwrap();
        assert_eq!(json["topHex"], "#1a2436");
        assert_eq!(json["bottomHex"], "#1a2436");
        assert_eq!(json["textTone"], "light");
    }

    #[test]
    fn samples_vertical_gradient_producing_distinct_top_and_bottom_hex() {
        let (w, h) = (300, 160);
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            let t = f64::from(y) / f64::from(h - 1);
            let r = (20.0 + t * 80.0).round() as u8;
            let g = (30.0 + t * 110.0).round() as u8;
            let b = (50.0 + t * 140.0).round() as u8;
            for x in 0..w {
                let off = ((y * w + x) as usize) * 4;
                buf[off..off + 4].copy_from_slice(&[r, g, b, 255]);
            }
        }

        let surface = sample_box_surface(
            &buf,
            w,
            h,
            (w as usize) * 4,
            [30.0, 24.0, 270.0, 136.0],
        )
        .expect("gradient surface");
        assert_ne!(surface.top_hex, surface.bottom_hex);
        let top_rgb = parse_hex_rgb(&surface.top_hex).unwrap();
        let bottom_rgb = parse_hex_rgb(&surface.bottom_hex).unwrap();
        assert!(top_rgb[0] < bottom_rgb[0]);
        assert!(top_rgb[1] < bottom_rgb[1]);
        assert!(top_rgb[2] < bottom_rgb[2]);
    }

    #[test]
    fn outer_ring_ignores_bright_glyph_and_furigana_strokes_inside_box() {
        let (w, h) = (320, 120);
        let mut canvas = make_rgba_canvas(w, h, [0x14, 0x1c, 0x28, 255]);
        // Fill 100% of the box interior with blinding white glyph pixels (#ffffff).
        fill_rect(&mut canvas, (w, h), [40, 30, 280, 74], [255, 255, 255, 255]);

        let surface = sample_box_surface(
            &canvas,
            w,
            h,
            (w as usize) * 4,
            [40.0, 30.0, 280.0, 74.0],
        )
        .expect("surface");
        assert_eq!(surface.top_hex, "#141c28");
        assert_eq!(surface.bottom_hex, "#141c28");
        assert_eq!(surface.text_tone, TextTone::Light);
    }

    #[test]
    fn busy_noisy_side_below_dominant_share_falls_back_to_whole_ring_dominant_color() {
        let (w, h) = (300, 120);
        let dominant = [0x1e, 0x29, 0x3b, 255];
        let mut canvas = make_rgba_canvas(w, h, dominant);

        // Paint the strip above the box (y in 0..30) with cycling rainbow pixels so no
        // 12-bit bin in the top strip reaches 35% share.
        for y in 0..30 {
            for x in 0..w {
                let k = (x * 7 + y * 13) % 16;
                let r = ((k * 17) & 0xff) as u8;
                let g = (((15 - k) * 17) & 0xff) as u8;
                let b = (((k * 5 + 3) % 16) * 17) as u8;
                let off = ((y * w + x) as usize) * 4;
                canvas[off..off + 4].copy_from_slice(&[r, g, b, 255]);
            }
        }

        let surface = sample_box_surface(
            &canvas,
            w,
            h,
            (w as usize) * 4,
            [20.0, 30.0, 280.0, 78.0],
        )
        .expect("surface with noisy top");
        assert_eq!(surface.top_hex, "#1e293b");
        assert_eq!(surface.bottom_hex, "#1e293b");
        assert_eq!(surface.text_tone, TextTone::Light);
    }

    #[test]
    fn wcag_contrast_picks_light_on_dark_surfaces_and_dark_on_light_surfaces() {
        let cases: &[([u8; 3], TextTone)] = &[
            ([0x00, 0x00, 0x00], TextTone::Light),
            ([0x18, 0x20, 0x30], TextTone::Light),
            ([0x4b, 0x55, 0x63], TextTone::Light),
            ([0xa3, 0xa3, 0xa3], TextTone::Dark),
            ([0xe2, 0xe8, 0xf0], TextTone::Dark),
            ([0xff, 0xff, 0xff], TextTone::Dark),
        ];
        for &(rgb, expected) in cases {
            assert_eq!(
                choose_text_tone(rgb, rgb),
                expected,
                "unexpected tone for #{:02x}{:02x}{:02x}",
                rgb[0],
                rgb[1],
                rgb[2]
            );
        }
    }

    #[test]
    fn handles_edge_clamped_boxes_at_origin_and_frame_boundaries() {
        let (w, h) = (240, 100);
        let mut canvas = make_rgba_canvas(w, h, [0xf1, 0xf5, 0xf9, 255]);
        // Interior of top-left corner box is dark glyphs; outer right/bottom strips are light.
        fill_rect(&mut canvas, (w, h), [0, 0, 120, 36], [10, 10, 10, 255]);

        let origin_surface = sample_box_surface(
            &canvas,
            w,
            h,
            (w as usize) * 4,
            [0.0, 0.0, 120.0, 36.0],
        )
        .expect("origin box surface");
        assert_eq!(origin_surface.top_hex, "#f1f5f9");
        assert_eq!(origin_surface.bottom_hex, "#f1f5f9");
        assert_eq!(origin_surface.text_tone, TextTone::Dark);

        // Bottom-right boundary box slightly overhanging frame bounds
        fill_rect(&mut canvas, (w, h), [140, 64, w, h], [10, 10, 10, 255]);
        let br_surface = sample_box_surface(
            &canvas,
            w,
            h,
            (w as usize) * 4,
            [140.0, 64.0, 245.0, 104.0],
        )
        .expect("bottom-right box surface");
        assert_eq!(br_surface.top_hex, "#f1f5f9");
        assert_eq!(br_surface.bottom_hex, "#f1f5f9");
        assert_eq!(br_surface.text_tone, TextTone::Dark);

        // Transparent frames (alpha < 32) cleanly return None
        let transparent = make_rgba_canvas(w, h, [0x20, 0x30, 0x40, 0]);
        assert!(
            sample_box_surface(&transparent, w, h, (w as usize) * 4, [10.0, 10.0, 80.0, 40.0])
                .is_none()
        );
    }

    #[test]
    fn attach_helpers_populate_line_and_block_surfaces() {
        let (w, h) = (320, 160);
        let rgba = make_rgba_canvas(w, h, [0x1c, 0x25, 0x36, 255]);
        let frame = CapturedFrame::from_rgba(w, h, rgba, 1_000);

        let mut lines = vec![
            OcrLine {
                text: "「おはよう」".into(),
                x: 40.0,
                y: 80.0,
                width: 220.0,
                height: 32.0,
                confidence: 0.98,
                surface: None,
            },
            OcrLine {
                text: "「いい天気だね」".into(),
                x: 40.0,
                y: 118.0,
                width: 240.0,
                height: 32.0,
                confidence: 0.97,
                surface: None,
            },
        ];
        attach_surfaces_to_lines(&mut lines, &frame);
        for line in &lines {
            let s = line.surface.as_ref().expect("line surface attached");
            assert_eq!(s.top_hex, "#1c2536");
            assert_eq!(s.text_tone, TextTone::Light);
        }

        let mut blocks = crate::play::ocr::group_ocr_lines_into_blocks(&lines);
        attach_surfaces_to_blocks(&mut blocks, &frame);
        assert_eq!(blocks.len(), 1);
        let bs = blocks[0].surface.as_ref().expect("block surface attached");
        assert_eq!(bs.top_hex, "#1c2536");
        assert_eq!(bs.bottom_hex, "#1c2536");
        assert_eq!(bs.text_tone, TextTone::Light);
    }
}
