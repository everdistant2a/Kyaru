//! Persistent window capture mailbox, perceptual 64-bit dHash, normalized crop
//! extraction, and optional text binarization for outlined VN dialogue fonts.
//!
//! Retains at most 2 active capture sources with a 30-second idle eviction
//! policy so repeated OCR/witness ticks avoid re-enumerating or re-negotiating
//! compositor streams.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const MAX_RETAINED_STREAMS: usize = 2;
pub const STREAM_IDLE_EVICT: Duration = Duration::from_secs(30);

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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSourceInfo {
    pub source_id: String,
    pub title: String,
    pub app_name: String,
    pub pid: Option<u32>,
    pub bounds: Option<PixelRect>,
    pub backend: String,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    /// Tightly packed RGBA8 pixels (`width * height * 4` bytes).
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

/// Computes a 64-bit horizontal difference hash (`dHash`) over an RGBA8 frame
/// by sampling a 9×8 luma grid. Resilient to minor compression/scaling noise
/// while catching dialogue line transitions immediately.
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
            // BT.601 integer luma approximation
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

/// Crops an RGBA8 frame to a normalized rectangle (`0.0..=1.0`).
pub fn crop_frame_normalized(frame: &CapturedFrame, region: NormalizedRect) -> CapturedFrame {
    let r = region.clamped();
    let x0 = ((r.x * f64::from(frame.width)).floor() as u32).min(frame.width.saturating_sub(1));
    let y0 = ((r.y * f64::from(frame.height)).floor() as u32).min(frame.height.saturating_sub(1));
    let cw = ((r.width * f64::from(frame.width)).round() as u32)
        .max(1)
        .min(frame.width.saturating_sub(x0));
    let ch = ((r.height * f64::from(frame.height)).round() as u32)
        .max(1)
        .min(frame.height.saturating_sub(y0));

    let mut out = vec![0u8; (cw as usize) * (ch as usize) * 4];
    let src_stride = (frame.width as usize) * 4;
    let dst_stride = (cw as usize) * 4;
    for row in 0..(ch as usize) {
        let src_start = (y0 as usize + row) * src_stride + (x0 as usize) * 4;
        let dst_start = row * dst_stride;
        if src_start + dst_stride <= frame.rgba.len() {
            out[dst_start..dst_start + dst_stride]
                .copy_from_slice(&frame.rgba[src_start..src_start + dst_stride]);
        }
    }
    CapturedFrame::from_rgba(cw, ch, out, frame.captured_at_ms)
}

/// Applies Otsu-threshold adaptive binarization to an RGBA8 frame to boost
/// OCR accuracy on outlined, translucent, or low-contrast VN dialogue boxes.
pub fn binarize_frame_for_ocr(frame: &CapturedFrame) -> CapturedFrame {
    let pixel_count = (frame.width as usize) * (frame.height as usize);
    if pixel_count == 0 || frame.rgba.len() < pixel_count * 4 {
        return frame.clone();
    }
    let mut hist = [0u32; 256];
    let mut lumas = Vec::with_capacity(pixel_count);
    for px in frame.rgba.as_chunks::<4>().0.iter().take(pixel_count) {
        let l = ((u32::from(px[0]) * 77 + u32::from(px[1]) * 150 + u32::from(px[2]) * 29) >> 8)
            as u8;
        hist[l as usize] += 1;
        lumas.push(l);
    }

    // Otsu between-class variance threshold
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
    CapturedFrame::from_rgba(frame.width, frame.height, out, frame.captured_at_ms)
}

#[derive(Debug, Clone)]
struct MailboxSlot {
    frame: CapturedFrame,
    last_used: Instant,
}

/// Retains at most `MAX_RETAINED_STREAMS` (2) active window frame mailboxes
/// with LRU eviction and `STREAM_IDLE_EVICT` (30s) expiry.
#[derive(Debug, Default)]
pub struct CaptureMailbox {
    slots: HashMap<String, MailboxSlot>,
}

impl CaptureMailbox {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn evict_idle(&mut self, now: Instant) {
        self.slots
            .retain(|_, slot| now.saturating_duration_since(slot.last_used) < STREAM_IDLE_EVICT);
    }

    pub fn update(&mut self, source_id: &str, frame: CapturedFrame, now: Instant) {
        self.evict_idle(now);
        if !self.slots.contains_key(source_id) && self.slots.len() >= MAX_RETAINED_STREAMS {
            if let Some(oldest_key) = self
                .slots
                .iter()
                .min_by_key(|(_, s)| s.last_used)
                .map(|(k, _)| k.clone())
            {
                self.slots.remove(&oldest_key);
            }
        }
        self.slots.insert(
            source_id.to_string(),
            MailboxSlot {
                frame,
                last_used: now,
            },
        );
    }

    pub fn latest(&mut self, source_id: &str, now: Instant) -> Option<&CapturedFrame> {
        self.evict_idle(now);
        if let Some(slot) = self.slots.get_mut(source_id) {
            slot.last_used = now;
            return Some(&slot.frame);
        }
        None
    }

    pub fn active_count(&self) -> usize {
        self.slots.len()
    }
}

/// Enumerates capturable game/desktop windows on the current OS.
///
/// On Linux Hyprland, queries `hyprctl -j clients` when `HYPRLAND_INSTANCE_SIGNATURE`
/// is present (zero system picker); falls back to running game processes.
pub fn list_capture_sources() -> Vec<CaptureSourceInfo> {
    #[cfg(target_os = "linux")]
    {
        if let Some(hypr) = list_hyprland_clients() {
            if !hypr.is_empty() {
                return hypr;
            }
        }
    }
    // Cross-platform fallback: expose running game/emulator processes as targetable sources.
    super::wine::list_running_game_processes()
        .into_iter()
        .map(|p| CaptureSourceInfo {
            source_id: format!("process:{}", p.pid),
            title: p.name.clone(),
            app_name: p.name,
            pid: Some(p.pid),
            bounds: None,
            backend: if cfg!(target_os = "windows") {
                "wgc".to_string()
            } else {
                "portal".to_string()
            },
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn list_hyprland_clients() -> Option<Vec<CaptureSourceInfo>> {
    std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")?;
    let output = crate::fs_utils::silent_std_command("hyprctl")
        .args(["-j", "clients"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let clients: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout).ok()?;
    let self_pid = std::process::id();
    let mut out = Vec::new();
    for c in clients {
        let mapped = c.get("mapped").and_then(|v| v.as_bool()).unwrap_or(false);
        let hidden = c.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false);
        if !mapped || hidden {
            continue;
        }
        let pid = c.get("pid").and_then(|v| v.as_u64()).map(|v| v as u32);
        if pid == Some(self_pid) {
            continue;
        }
        let address = c
            .get("address")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if address.is_empty() {
            continue;
        }
        let title = c
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let app_name = c
            .get("class")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let bounds = match (
            c.get("at").and_then(|v| v.as_array()),
            c.get("size").and_then(|v| v.as_array()),
        ) {
            (Some(at), Some(sz)) if at.len() == 2 && sz.len() == 2 => {
                let x = at[0].as_i64().unwrap_or(0).max(0) as u32;
                let y = at[1].as_i64().unwrap_or(0).max(0) as u32;
                let width = sz[0].as_i64().unwrap_or(0).max(0) as u32;
                let height = sz[1].as_i64().unwrap_or(0).max(0) as u32;
                (width > 0 && height > 0).then_some(PixelRect {
                    x,
                    y,
                    width,
                    height,
                })
            }
            _ => None,
        };
        out.push(CaptureSourceInfo {
            source_id: format!("hyprland:{address}"),
            title: if title.is_empty() {
                app_name.clone()
            } else {
                title
            },
            app_name,
            pid,
            bounds,
            backend: "ext-image-copy-capture".to_string(),
        });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient_frame(w: u32, h: u32, offset: u8) -> CapturedFrame {
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) as usize) * 4;
                let v = ((x * 255 / w.max(1)) as u8).wrapping_add(offset);
                rgba[i] = v;
                rgba[i + 1] = v;
                rgba[i + 2] = v;
                rgba[i + 3] = 255;
            }
        }
        CapturedFrame::from_rgba(w, h, rgba, 1000)
    }

    #[test]
    fn mailbox_enforces_lru_cap_and_idle_eviction() {
        let mut mb = CaptureMailbox::new();
        let t0 = Instant::now();
        mb.update("win:1", gradient_frame(16, 16, 0), t0);
        mb.update("win:2", gradient_frame(16, 16, 10), t0 + Duration::from_secs(1));
        assert_eq!(mb.active_count(), 2);

        // Adding a 3rd evicts LRU (`win:1`)
        mb.update("win:3", gradient_frame(16, 16, 20), t0 + Duration::from_secs(2));
        assert_eq!(mb.active_count(), 2);
        assert!(mb.latest("win:1", t0 + Duration::from_secs(2)).is_none());
        assert!(mb.latest("win:2", t0 + Duration::from_secs(2)).is_some());

        // After 31s idle, all expire
        assert!(mb.latest("win:2", t0 + Duration::from_secs(35)).is_none());
        assert_eq!(mb.active_count(), 0);
    }

    #[test]
    fn crops_normalized_region_and_binarizes_high_contrast_text() {
        let frame = gradient_frame(100, 100, 0);
        let cropped = crop_frame_normalized(
            &frame,
            NormalizedRect {
                x: 0.1,
                y: 0.5,
                width: 0.5,
                height: 0.25,
            },
        );
        assert_eq!(cropped.width, 50);
        assert_eq!(cropped.height, 25);

        let bin = binarize_frame_for_ocr(&cropped);
        assert!(bin
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| (px[0] == 0 || px[0] == 255) && px[3] == 255));
    }
}
