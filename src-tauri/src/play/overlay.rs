//! Non-activating in-game overlay configuration, platform capability detection,
//! and Hook+OCR In-Place Glyph Alignment.
//!
//! Supports two presentation modes:
//! - **Floating Caption Card**: Clean, resizable translucent dialogue card with
//!   click-through outside interactive bounds (`gdk_window_input_shape_combine_region`
//!   on Linux Wayland/Hyprland, `WS_EX_NOACTIVATE` + `WH_MOUSE_LL` guard on Windows).
//! - **In-Place Hook+OCR Glyph Alignment**: Aligns hooked text onto OCR-detected
//!   screen line boxes so transparent selectable spans sit directly over rendered
//!   in-game glyphs for hover/tap Hachidori dictionary lookup.
//!
//! Hyprland invariant: The overlay window title MUST be `"Kyaru — Overlay"` (never
//! starting with `"Library"` or containing `"dialog"`).

use serde::{Deserialize, Serialize};

use super::capture_bridge::{CaptureRect, NormalizedRect};
use super::ocr::OcrLine;
use super::text_hook::pick::normalize as normalize_for_match;

pub const OVERLAY_WINDOW_TITLE: &str = "Kyaru — Overlay";
pub const GAMESCOPE_LEASE_MS: i64 = 2500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayMode {
    #[default]
    FloatingCard,
    InPlaceAligned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GamepadMode {
    #[default]
    Game,
    Lookup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShowCardMode {
    #[default]
    Always,
    WhileHoldingLookup,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardLook {
    #[default]
    Theme,
    Light,
    Dark,
    Blend,
    Transparent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookupKey {
    #[default]
    Shift,
    Ctrl,
    Alt,
    Meta,
    MouseMiddle,
    MouseBack,
    MouseForward,
}

impl LookupKey {
    pub fn is_mouse_button(self) -> bool {
        matches!(
            self,
            Self::MouseMiddle | Self::MouseBack | Self::MouseForward
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPixelRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPointerEvent {
    pub x: f64,
    pub y: f64,
    pub lookup_key_held: bool,
    pub hovering: bool,
    pub button_down: bool,
}

fn default_true() -> bool {
    true
}

fn default_hover_delay_ms() -> u32 {
    220
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayConfig {
    pub mode: OverlayMode,
    pub opacity: f32,
    pub font_size_px: u16,
    pub max_width_px: u16,
    pub click_through: bool,
    pub auto_pause_on_lookup: bool,
    pub show_furigana: bool,
    pub gamepad_mode: GamepadMode,
    pub card_rect_norm: NormalizedRect,
    #[serde(default)]
    pub show_card: ShowCardMode,
    #[serde(default)]
    pub card_look: CardLook,
    #[serde(default)]
    pub ocr_look: Option<CardLook>,
    #[serde(default = "default_true")]
    pub auto_align: bool,
    #[serde(default = "default_true")]
    pub separate_speaker_names: bool,
    #[serde(default = "default_true")]
    pub exclude_from_capture: bool,
    #[serde(default)]
    pub lookup_key: LookupKey,
    #[serde(default)]
    pub hover_lookup: bool,
    #[serde(default = "default_hover_delay_ms")]
    pub hover_delay_ms: u32,
    #[serde(default = "default_true")]
    pub show_hint_bar: bool,
    #[serde(default)]
    pub keep_cursor_visible: bool,
}

impl Default for OverlayConfig {
    fn default() -> Self {
        Self {
            mode: OverlayMode::FloatingCard,
            opacity: 0.88,
            font_size_px: 26,
            max_width_px: 920,
            click_through: true,
            auto_pause_on_lookup: false,
            show_furigana: true,
            gamepad_mode: GamepadMode::Game,
            card_rect_norm: NormalizedRect {
                x: 0.10,
                y: 0.74,
                width: 0.80,
                height: 0.20,
            },
            show_card: ShowCardMode::Always,
            card_look: CardLook::Theme,
            ocr_look: None,
            auto_align: true,
            separate_speaker_names: true,
            exclude_from_capture: true,
            lookup_key: LookupKey::Shift,
            hover_lookup: false,
            hover_delay_ms: 220,
            show_hint_bar: true,
            keep_cursor_visible: false,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOverlayConfigInput {
    #[serde(default)]
    pub mode: Option<OverlayMode>,
    #[serde(default)]
    pub opacity: Option<f32>,
    #[serde(default)]
    pub font_size_px: Option<u16>,
    #[serde(default)]
    pub max_width_px: Option<u16>,
    #[serde(default)]
    pub click_through: Option<bool>,
    #[serde(default)]
    pub auto_pause_on_lookup: Option<bool>,
    #[serde(default)]
    pub show_furigana: Option<bool>,
    #[serde(default)]
    pub gamepad_mode: Option<GamepadMode>,
    #[serde(default)]
    pub card_rect_norm: Option<NormalizedRect>,
    #[serde(default)]
    pub show_card: Option<ShowCardMode>,
    #[serde(default)]
    pub card_look: Option<CardLook>,
    #[serde(default)]
    pub ocr_look: Option<CardLook>,
    #[serde(default)]
    pub auto_align: Option<bool>,
    #[serde(default)]
    pub separate_speaker_names: Option<bool>,
    #[serde(default)]
    pub exclude_from_capture: Option<bool>,
    #[serde(default)]
    pub lookup_key: Option<LookupKey>,
    #[serde(default)]
    pub hover_lookup: Option<bool>,
    #[serde(default)]
    pub hover_delay_ms: Option<u32>,
    #[serde(default)]
    pub show_hint_bar: Option<bool>,
    #[serde(default)]
    pub keep_cursor_visible: Option<bool>,
}

impl OverlayConfig {
    pub fn apply_patch(&mut self, patch: UpdateOverlayConfigInput) {
        if let Some(m) = patch.mode {
            self.mode = m;
        }
        if let Some(o) = patch.opacity {
            self.opacity = o.clamp(0.15, 1.0);
        }
        if let Some(f) = patch.font_size_px {
            self.font_size_px = f.clamp(12, 72);
        }
        if let Some(w) = patch.max_width_px {
            self.max_width_px = w.clamp(320, 2400);
        }
        if let Some(ct) = patch.click_through {
            self.click_through = ct;
        }
        if let Some(p) = patch.auto_pause_on_lookup {
            self.auto_pause_on_lookup = p;
        }
        if let Some(fg) = patch.show_furigana {
            self.show_furigana = fg;
        }
        if let Some(gm) = patch.gamepad_mode {
            self.gamepad_mode = gm;
        }
        if let Some(r) = patch.card_rect_norm {
            self.card_rect_norm = r.clamped();
        }
        if let Some(sc) = patch.show_card {
            self.show_card = sc;
        }
        if let Some(look) = patch.card_look {
            self.card_look = look;
        }
        if let Some(olook) = patch.ocr_look {
            self.ocr_look = Some(olook);
        }
        if let Some(aa) = patch.auto_align {
            self.auto_align = aa;
        }
        if let Some(sep) = patch.separate_speaker_names {
            self.separate_speaker_names = sep;
        }
        if let Some(efc) = patch.exclude_from_capture {
            self.exclude_from_capture = efc;
        }
        if let Some(lk) = patch.lookup_key {
            self.lookup_key = lk;
        }
        if let Some(hl) = patch.hover_lookup {
            self.hover_lookup = hl;
        }
        if let Some(hd) = patch.hover_delay_ms {
            self.hover_delay_ms = hd.clamp(50, 2000);
        }
        if let Some(hb) = patch.show_hint_bar {
            self.show_hint_bar = hb;
        }
        if let Some(kv) = patch.keep_cursor_visible {
            self.keep_cursor_visible = kv;
        }
        // Kimochi invariant: Transparent card look always keeps Auto align locked on.
        if self.card_look == CardLook::Transparent {
            self.auto_align = true;
            self.mode = OverlayMode::InPlaceAligned;
        }
        // O2 invariant: clickThrough stays locked true whenever cardLook or ocrLook is transparent.
        if self.card_look == CardLook::Transparent || self.ocr_look == Some(CardLook::Transparent) {
            self.click_through = true;
        }
    }

    pub fn effective_click_through(&self) -> bool {
        self.click_through
            || self.card_look == CardLook::Transparent
            || self.ocr_look == Some(CardLook::Transparent)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlyphAlignmentSpan {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub confidence: f32,
    pub source_line_index: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPlatformStatus {
    pub os: String,
    pub compositor: String,
    pub layer_shell_available: bool,
    pub gamescope_detected: bool,
    pub non_activating_supported: bool,
    pub shift_gate_supported: bool,
    pub mouse_button_gate_supported: bool,
    pub window_title: String,
    pub overlay_supported: bool,
    pub native_window_active: bool,
    pub exclude_from_capture: bool,
    pub bounds: Option<CaptureRect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStateSnapshot {
    pub visible: bool,
    pub config: OverlayConfig,
    pub current_line_id: Option<String>,
    pub current_text: String,
    pub aligned_spans: Vec<GlyphAlignmentSpan>,
    pub lookup_paused: bool,
    pub gamescope_lease_until_ms: Option<i64>,
    pub platform: OverlayPlatformStatus,
}

/// Determines `(shift_gate_supported, mouse_button_gate_supported)` for a host
/// OS and compositor identifier.
/// - Linux X11 & Windows DWM support both keyboard Shift gating and mouse button interception.
/// - Linux Wayland compositors with IPC (`hyprland`, `kwin`, `niri`) can report modifiers
///   on a best-effort basis, while mouse button hooks are unavailable on Wayland.
/// - Generic unknown Wayland / Gamescope cannot reliably relay Shift, so hover-lookup locks on.
pub fn resolve_input_gate_capabilities(os: &str, compositor: &str) -> (bool, bool) {
    match os {
        "windows" => (true, true),
        "linux" => match compositor {
            "x11" => (true, true),
            "hyprland" | "kwin" | "niri" => (true, false),
            _ => (false, false),
        },
        _ => (false, false),
    }
}

/// Detects host overlay capabilities without requiring root or crashing on
/// headless/minimal systems.
pub fn detect_overlay_platform() -> OverlayPlatformStatus {
    let os = std::env::consts::OS.to_string();
    #[cfg(target_os = "linux")]
    {
        let hypr = std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();
        let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        let gamescope = std::env::var_os("GAMESCOPE_WAYLAND_DISPLAY").is_some();
        let niri = std::env::var_os("NIRI_SOCKET").is_some();
        let desktop = std::env::var("XDG_CURRENT_DESKTOP")
            .unwrap_or_default()
            .to_ascii_lowercase();
        let kwin = std::env::var_os("KDE_FULL_SESSION").is_some() || desktop.contains("kde");
        let compositor = if gamescope {
            "gamescope".to_string()
        } else if hypr {
            "hyprland".to_string()
        } else if niri {
            "niri".to_string()
        } else if kwin && wayland {
            "kwin".to_string()
        } else if wayland {
            "wayland".to_string()
        } else {
            "x11".to_string()
        };
        let layer_shell_available = wayland
            && [
                "/usr/lib/libgtk-layer-shell.so.0",
                "/usr/lib64/libgtk-layer-shell.so.0",
                "/usr/lib/x86_64-linux-gnu/libgtk-layer-shell.so.0",
                "/usr/lib/aarch64-linux-gnu/libgtk-layer-shell.so.0",
            ]
            .iter()
            .any(|p| std::path::Path::new(p).exists());
        let overlay_supported = !wayland || layer_shell_available || gamescope;
        let (shift_gate_supported, mouse_button_gate_supported) =
            resolve_input_gate_capabilities(&os, &compositor);
        OverlayPlatformStatus {
            os,
            compositor,
            layer_shell_available,
            gamescope_detected: gamescope,
            non_activating_supported: layer_shell_available || hypr || !wayland,
            shift_gate_supported,
            mouse_button_gate_supported,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported,
            native_window_active: false,
            exclude_from_capture: false,
            bounds: None,
        }
    }
    #[cfg(target_os = "windows")]
    {
        let (shift_gate_supported, mouse_button_gate_supported) =
            resolve_input_gate_capabilities(&os, "dwm");
        OverlayPlatformStatus {
            os,
            compositor: "dwm".to_string(),
            layer_shell_available: false,
            gamescope_detected: false,
            non_activating_supported: true,
            shift_gate_supported,
            mouse_button_gate_supported,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported: true,
            native_window_active: false,
            exclude_from_capture: true,
            bounds: None,
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let (shift_gate_supported, mouse_button_gate_supported) =
            resolve_input_gate_capabilities(&os, "unsupported");
        OverlayPlatformStatus {
            os,
            compositor: "unsupported".to_string(),
            layer_shell_available: false,
            gamescope_detected: false,
            non_activating_supported: false,
            shift_gate_supported,
            mouse_button_gate_supported,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported: false,
            native_window_active: false,
            exclude_from_capture: false,
            bounds: None,
        }
    }
}

/// Aligns a hooked dialogue string onto OCR-detected line boxes for In-Place
/// Glyph Alignment.
///
/// Strategy:
/// 1. Filter OCR lines with non-empty text and positive geometry, sorted top-to-bottom.
/// 2. If `hook_text` is empty, return the raw OCR lines as spans.
/// 3. Otherwise, partition `hook_text` proportionally across OCR lines whose
///    normalized text overlaps with `hook_text` (or across all OCR lines in the
///    primary dialogue block when OCR had minor recognition noise), preserving
///    exact hook characters so dictionary lookups see 100% accurate kanji.
pub fn align_hook_to_ocr_boxes(hook_text: &str, ocr_lines: &[OcrLine]) -> Vec<GlyphAlignmentSpan> {
    let mut valid: Vec<(usize, &OcrLine)> = ocr_lines
        .iter()
        .enumerate()
        .filter(|(_, l)| !l.text.trim().is_empty() && l.width > 0.0 && l.height > 0.0)
        .collect();
    if valid.is_empty() {
        return Vec::new();
    }
    valid.sort_by(|(_, a), (_, b)| {
        a.y.partial_cmp(&b.y)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    let trimmed_hook = hook_text.trim();
    if trimmed_hook.is_empty() {
        return valid
            .into_iter()
            .map(|(idx, line)| GlyphAlignmentSpan {
                text: line.text.trim().to_string(),
                x: line.x,
                y: line.y,
                width: line.width,
                height: line.height,
                confidence: line.confidence,
                source_line_index: idx,
            })
            .collect();
    }

    let norm_hook = normalize_for_match(trimmed_hook);
    // Prefer OCR lines that share characters with the hooked dialogue (excludes nameplates/UI).
    let matched: Vec<(usize, &OcrLine)> = valid
        .iter()
        .copied()
        .filter(|(_, l)| {
            let nl = normalize_for_match(&l.text);
            !nl.is_empty()
                && (norm_hook.contains(&nl)
                    || nl.contains(&norm_hook)
                    || nl.chars().filter(|c| norm_hook.contains(*c)).count()
                        >= nl.chars().count().div_ceil(2).max(2))
        })
        .collect();

    let target_lines = if matched.is_empty() { valid } else { matched };

    // If hook_text has explicit line breaks matching target_lines count, map 1:1.
    let explicit_lines: Vec<&str> = trimmed_hook
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if explicit_lines.len() == target_lines.len() {
        return target_lines
            .into_iter()
            .zip(explicit_lines)
            .map(|((idx, box_line), text)| GlyphAlignmentSpan {
                text: text.to_string(),
                x: box_line.x,
                y: box_line.y,
                width: box_line.width,
                height: box_line.height,
                confidence: box_line.confidence,
                source_line_index: idx,
            })
            .collect();
    }

    // Otherwise distribute hooked characters proportionally by OCR line character weight.
    let hook_chars: Vec<char> = trimmed_hook
        .chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect();
    let total_chars = hook_chars.len();
    let weights: Vec<usize> = target_lines
        .iter()
        .map(|(_, l)| l.text.trim().chars().count().max(1))
        .collect();
    let total_weight: usize = weights.iter().sum::<usize>().max(1);

    let mut out = Vec::with_capacity(target_lines.len());
    let mut cursor = 0usize;
    for (i, ((idx, box_line), weight)) in target_lines.into_iter().zip(weights).enumerate() {
        let is_last = i + 1 == out.capacity();
        let take = if is_last {
            total_chars.saturating_sub(cursor)
        } else {
            ((total_chars * weight) as f64 / total_weight as f64).round() as usize
        };
        let end = (cursor + take).min(total_chars);
        let segment: String = hook_chars[cursor..end].iter().collect();
        cursor = end;
        if !segment.is_empty() {
            out.push(GlyphAlignmentSpan {
                text: segment,
                x: box_line.x,
                y: box_line.y,
                width: box_line.width,
                height: box_line.height,
                confidence: box_line.confidence,
                source_line_index: idx,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligns_hook_text_proportionally_onto_matching_ocr_dialogue_boxes() {
        let ocr = vec![
            OcrLine {
                text: "由岐".into(),
                x: 80.0,
                y: 540.0,
                width: 90.0,
                height: 30.0,
                confidence: 0.96,
            },
            OcrLine {
                text: "今日は本当にいい天気だね、".into(),
                x: 80.0,
                y: 610.0,
                width: 600.0,
                height: 38.0,
                confidence: 0.95,
            },
            OcrLine {
                text: "一緒に学校へ行こうよ！".into(),
                x: 80.0,
                y: 656.0,
                width: 520.0,
                height: 38.0,
                confidence: 0.94,
            },
        ];

        let spans = align_hook_to_ocr_boxes(
            "今日は本当にいい天気だね、一緒に学校へ行こうよ！",
            &ocr,
        );
        assert_eq!(spans.len(), 2, "should skip nameplate and align 2 dialogue lines");
        assert_eq!(spans[0].y, 610.0);
        assert_eq!(spans[1].y, 656.0);
        let combined: String = spans.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(combined, "今日は本当にいい天気だね、一緒に学校へ行こうよ！");
    }

    #[test]
    fn overlay_title_respects_hyprland_non_floating_invariant() {
        let status = detect_overlay_platform();
        assert!(status.window_title.starts_with("Kyaru"));
        assert!(!status.window_title.to_ascii_lowercase().contains("dialog"));
        assert!(!status.window_title.starts_with("Library"));
    }

    #[test]
    fn transparent_card_or_ocr_look_locks_click_through_on() {
        let mut cfg = OverlayConfig::default();
        cfg.apply_patch(UpdateOverlayConfigInput {
            click_through: Some(false),
            card_look: Some(CardLook::Transparent),
            ..Default::default()
        });
        assert!(cfg.click_through);
        assert!(cfg.effective_click_through());

        let mut cfg2 = OverlayConfig::default();
        cfg2.apply_patch(UpdateOverlayConfigInput {
            click_through: Some(false),
            ocr_look: Some(CardLook::Transparent),
            ..Default::default()
        });
        assert!(cfg2.click_through);
        assert!(cfg2.effective_click_through());
    }

    #[test]
    fn input_gate_capabilities_enforce_wayland_mouse_and_shift_fallbacks() {
        assert_eq!(resolve_input_gate_capabilities("linux", "x11"), (true, true));
        assert_eq!(
            resolve_input_gate_capabilities("linux", "hyprland"),
            (true, false)
        );
        assert_eq!(
            resolve_input_gate_capabilities("linux", "wayland"),
            (false, false)
        );
        assert_eq!(
            resolve_input_gate_capabilities("linux", "gamescope"),
            (false, false)
        );
        assert_eq!(
            resolve_input_gate_capabilities("windows", "dwm"),
            (true, true)
        );
        assert_eq!(
            resolve_input_gate_capabilities("macos", "unsupported"),
            (false, false)
        );
    }
}
