//! Pixel format conversion, stride-aware cropping, thumbnail box downscaling,
//! Otsu binarization, fast PNG encoding, and 64-bit perceptual dHash.

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use serde::{Deserialize, Serialize};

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
    let mut out = vec![0u8; (rect.width as usize) * (rect.height as usize) * 4];
    let dst_row_bytes = (rect.width as usize) * 4;

    for row in 0..(rect.height as usize) {
        let src_row_start = (rect.y as usize + row).checked_mul(stride)?;
        let src_start = src_row_start.checked_add((rect.x as usize) * 4)?;
        let src_end = src_start.checked_add(dst_row_bytes)?;
        if src_end > src.len() {
            return None;
        }
        let s_row = &src[src_start..src_end];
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
    let r = region.clamped();
    let x0 = ((r.x * f64::from(width)).floor() as u32).min(width.saturating_sub(1));
    let y0 = ((r.y * f64::from(height)).floor() as u32).min(height.saturating_sub(1));
    let cw = ((r.width * f64::from(width)).round() as u32)
        .max(1)
        .min(width.saturating_sub(x0));
    let ch = ((r.height * f64::from(height)).round() as u32)
        .max(1)
        .min(height.saturating_sub(y0));
    let out = crop_pixel_rgba(rgba, width, height, PixelRect { x: x0, y: y0, width: cw, height: ch });
    (cw, ch, [x0, y0, cw, ch], out)
}

/// Crops a tightly packed RGBA8 buffer to a pixel rectangle.
pub fn crop_pixel_rgba(rgba: &[u8], width: u32, height: u32, rect: PixelRect) -> Vec<u8> {
    if width == 0 || height == 0 || rect.width == 0 || rect.height == 0 {
        return Vec::new();
    }
    let x0 = rect.x.min(width.saturating_sub(1));
    let y0 = rect.y.min(height.saturating_sub(1));
    let cw = rect.width.min(width.saturating_sub(x0));
    let ch = rect.height.min(height.saturating_sub(y0));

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
    let longest = width.max(height);
    if longest <= max_edge {
        return (width, height);
    }
    let scale = f64::from(max_edge) / f64::from(longest);
    let dw = (f64::from(width) * scale).round().max(1.0) as u32;
    let dh = (f64::from(height) * scale).round().max(1.0) as u32;
    (dw, dh)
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
            let mut r = 0u64;
            let mut g = 0u64;
            let mut b = 0u64;
            let mut a = 0u64;
            let mut count = 0u64;
            for sy in sy0..sy1 {
                let row_base = sy * (src_w as usize) * 4;
                for sx in sx0..sx1 {
                    let idx = row_base + sx * 4;
                    if idx + 3 < rgba.len() {
                        r += u64::from(rgba[idx]);
                        g += u64::from(rgba[idx + 1]);
                        b += u64::from(rgba[idx + 2]);
                        a += u64::from(rgba[idx + 3]);
                        count += 1;
                    }
                }
            }
            let out_idx = (dy * (dst_w as usize) + dx) * 4;
            if let Some(avg_r) = r.checked_div(count) {
                out[out_idx] = avg_r as u8;
                out[out_idx + 1] = g.checked_div(count).unwrap_or(0) as u8;
                out[out_idx + 2] = b.checked_div(count).unwrap_or(0) as u8;
                out[out_idx + 3] = a.checked_div(count).unwrap_or(0) as u8;
            }
        }
    }
    out
}

/// Applies Otsu-threshold adaptive binarization to an RGBA8 frame for outlined/translucent VN text.
pub fn binarize_rgba_otsu(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let pixel_count = (width as usize) * (height as usize);
    if pixel_count == 0 || rgba.len() < pixel_count * 4 {
        return rgba.to_vec();
    }
    let mut hist = [0u32; 256];
    let mut lumas = Vec::with_capacity(pixel_count);
    for px in rgba.as_chunks::<4>().0.iter().take(pixel_count) {
        let l = ((u32::from(px[0]) * 77 + u32::from(px[1]) * 150 + u32::from(px[2]) * 29) >> 8)
            as u8;
        hist[l as usize] += 1;
        lumas.push(l);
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

/// Computes a 64-bit horizontal difference hash (`dHash`) over an RGBA8 frame.
pub fn compute_dhash(rgba: &[u8], width: u32, height: u32) -> u64 {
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
    let mut bit = 0u32;
    for gy in 0..8usize {
        for gx in 0..8usize {
            if grid[gy * 9 + gx] < grid[gy * 9 + gx + 1] {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    hash
}

pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Fast strided FNV-1a hash across the RGBA buffer for exact-frame reuse.
pub fn compute_fnv1a_sample(rgba: &[u8]) -> u64 {
    let step = (rgba.len() / 8192).max(1);
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    let mut i = 0usize;
    while i < rgba.len() {
        h = (h ^ u64::from(rgba[i])).wrapping_mul(0x0100_0000_01b3);
        i += step;
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_strided_bgrx_subrect_to_rgba_and_encodes_png() {
        // 4x2 BGRx image with 20-byte stride (4 bytes padding per row)
        let mut src = vec![0u8; 20 * 2];
        // Pixel (1, 1) = B=10, G=20, R=30, X=0
        let off = 20 + 4;
        src[off] = 10;
        src[off + 1] = 20;
        src[off + 2] = 30;
        src[off + 3] = 0;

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
        .expect("convert");
        assert_eq!((w, h), (2, 1));
        assert_eq!(&rgba[0..4], &[30, 20, 10, 255]);

        let png = encode_rgba_png(&rgba, w, h).expect("png");
        assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
    }

    #[test]
    fn downscales_crops_and_binarizes() {
        let mut rgba = vec![0u8; 100 * 100 * 4];
        for y in 0..100u32 {
            for x in 0..100u32 {
                let i = ((y * 100 + x) as usize) * 4;
                let v = (x * 255 / 100) as u8;
                rgba[i] = v;
                rgba[i + 1] = v;
                rgba[i + 2] = v;
                rgba[i + 3] = 255;
            }
        }
        let (cw, ch, rect, cropped) = crop_normalized_rgba(
            &rgba,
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

        let (tw, th) = fit_within(1920, 1080, 320);
        assert_eq!((tw, th), (320, 180));
        let thumb = box_downscale_rgba(&cropped, cw, ch, 10, 5);
        assert_eq!(thumb.len(), 10 * 5 * 4);

        let bin = binarize_rgba_otsu(&cropped, cw, ch);
        assert!(bin
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| (px[0] == 0 || px[0] == 255) && px[3] == 255));
    }
}
