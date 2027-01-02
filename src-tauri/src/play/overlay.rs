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
use super::game_pause::PauseStatusSnapshot;
use super::gamepad::{GameModeStyle, PlayGamepadConfig, RadialMenuConfig};
use super::ocr::{BoxSurface, OcrBlock, OcrEngineId, OcrLine};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextSourceMode {
    #[default]
    Ocr,
    Hook,
    Clipboard,
    Websocket,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayVocabMarkKind {
    LookupLeech,
    LapsedAnki,
    Glossary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayVocabMark {
    pub term: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reading: Option<String>,
    pub kind: OverlayVocabMarkKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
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

fn default_highlight_color() -> String {
    "#facc15".to_string()
}

fn normalize_highlight_color(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        default_highlight_color()
    } else {
        trimmed.to_string()
    }
}

fn default_highlight_opacity() -> f32 {
    0.32
}

fn clamp_highlight_opacity(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        default_highlight_opacity()
    }
}

fn default_dictionary_opacity() -> f32 {
    0.96
}

fn clamp_dictionary_opacity(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.1, 1.0)
    } else {
        default_dictionary_opacity()
    }
}

fn deserialize_card_look_or_default<'de, D>(deserializer: D) -> Result<CardLook, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<CardLook>::deserialize(deserializer)?.unwrap_or(CardLook::Theme))
}

fn deserialize_highlight_color<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .map(|s| normalize_highlight_color(&s))
        .unwrap_or_else(default_highlight_color))
}

fn deserialize_highlight_opacity<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f32>::deserialize(deserializer)?
        .map(clamp_highlight_opacity)
        .unwrap_or_else(default_highlight_opacity))
}

fn deserialize_dictionary_opacity<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f32>::deserialize(deserializer)?
        .map(clamp_dictionary_opacity)
        .unwrap_or_else(default_dictionary_opacity))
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
    #[serde(default, deserialize_with = "deserialize_card_look_or_default")]
    pub ocr_look: CardLook,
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
    #[serde(
        default = "default_highlight_color",
        deserialize_with = "deserialize_highlight_color"
    )]
    pub highlight_color: String,
    #[serde(
        default = "default_highlight_opacity",
        deserialize_with = "deserialize_highlight_opacity"
    )]
    pub highlight_opacity: f32,
    #[serde(default = "default_true")]
    pub outline_looked_up_word: bool,
    #[serde(
        default = "default_dictionary_opacity",
        deserialize_with = "deserialize_dictionary_opacity"
    )]
    pub dictionary_opacity: f32,
    #[serde(default)]
    pub group_text_regions: bool,
    #[serde(default)]
    pub debug_overlay: bool,
    #[serde(default = "default_true")]
    pub show_vocab_marks: bool,
    #[serde(default)]
    pub game_mode_style: GameModeStyle,
    #[serde(default = "default_true")]
    pub show_read_along_bar: bool,
    #[serde(default)]
    pub gamepad: PlayGamepadConfig,
    #[serde(default)]
    pub radial_menu: RadialMenuConfig,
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
            ocr_look: CardLook::Theme,
            auto_align: true,
            separate_speaker_names: true,
            exclude_from_capture: true,
            lookup_key: LookupKey::Shift,
            hover_lookup: false,
            hover_delay_ms: 220,
            show_hint_bar: true,
            keep_cursor_visible: false,
            highlight_color: default_highlight_color(),
            highlight_opacity: default_highlight_opacity(),
            outline_looked_up_word: true,
            dictionary_opacity: default_dictionary_opacity(),
            group_text_regions: false,
            debug_overlay: false,
            show_vocab_marks: true,
            game_mode_style: GameModeStyle::Popup,
            show_read_along_bar: true,
            gamepad: PlayGamepadConfig::default(),
            radial_menu: RadialMenuConfig::default(),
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
    #[serde(default)]
    pub highlight_color: Option<String>,
    #[serde(default)]
    pub highlight_opacity: Option<f32>,
    #[serde(default)]
    pub outline_looked_up_word: Option<bool>,
    #[serde(default)]
    pub dictionary_opacity: Option<f32>,
    #[serde(default)]
    pub group_text_regions: Option<bool>,
    #[serde(default)]
    pub debug_overlay: Option<bool>,
    #[serde(default)]
    pub show_vocab_marks: Option<bool>,
    #[serde(default)]
    pub game_mode_style: Option<GameModeStyle>,
    #[serde(default)]
    pub show_read_along_bar: Option<bool>,
    #[serde(default)]
    pub gamepad: Option<PlayGamepadConfig>,
    #[serde(default)]
    pub radial_menu: Option<RadialMenuConfig>,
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
            self.ocr_look = olook;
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
        if let Some(hc) = patch.highlight_color {
            self.highlight_color = normalize_highlight_color(&hc);
        }
        if let Some(ho) = patch.highlight_opacity {
            self.highlight_opacity = clamp_highlight_opacity(ho);
        }
        if let Some(olw) = patch.outline_looked_up_word {
            self.outline_looked_up_word = olw;
        }
        if let Some(do_op) = patch.dictionary_opacity {
            self.dictionary_opacity = clamp_dictionary_opacity(do_op);
        }
        if let Some(gtr) = patch.group_text_regions {
            self.group_text_regions = gtr;
        }
        if let Some(dbg) = patch.debug_overlay {
            self.debug_overlay = dbg;
        }
        if let Some(svm) = patch.show_vocab_marks {
            self.show_vocab_marks = svm;
        }
        if let Some(gms) = patch.game_mode_style {
            self.game_mode_style = gms;
        }
        if let Some(srab) = patch.show_read_along_bar {
            self.show_read_along_bar = srab;
        }
        if let Some(mut gp) = patch.gamepad {
            gp.normalize();
            self.gamepad = gp;
        }
        if let Some(mut rm) = patch.radial_menu {
            rm.normalize();
            self.radial_menu = rm;
        }
        self.gamepad.normalize();
        self.radial_menu.normalize();
        // Independence invariant: ONLY Transparent card_look locks auto_align and InPlaceAligned mode.
        // ocr_look stays independent of card_look, auto_align, and mode.
        if self.card_look == CardLook::Transparent {
            self.auto_align = true;
            self.mode = OverlayMode::InPlaceAligned;
        }
        // clickThrough locks true whenever cardLook or ocrLook is transparent.
        if self.card_look == CardLook::Transparent || self.ocr_look == CardLook::Transparent {
            self.click_through = true;
        }
    }

    pub fn effective_click_through(&self) -> bool {
        self.click_through
            || self.card_look == CardLook::Transparent
            || self.ocr_look == CardLook::Transparent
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<BoxSurface>,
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
    #[serde(default)]
    pub pause_status: PauseStatusSnapshot,
    pub gamescope_lease_until_ms: Option<i64>,
    pub platform: OverlayPlatformStatus,
    #[serde(default)]
    pub ocr_lines: Vec<OcrLine>,
    #[serde(default)]
    pub ocr_blocks: Vec<OcrBlock>,
    #[serde(default)]
    pub ocr_engine: Option<OcrEngineId>,
    #[serde(default)]
    pub ocr_scanning: bool,
    #[serde(default)]
    pub ocr_frame_width: Option<u32>,
    #[serde(default)]
    pub ocr_frame_height: Option<u32>,
    #[serde(default)]
    pub ocr_crop_norm: Option<NormalizedRect>,
    #[serde(default)]
    pub current_speaker: Option<String>,
    #[serde(default)]
    pub active_app_key: Option<String>,
    #[serde(default)]
    pub active_work_uid: Option<String>,
    #[serde(default)]
    pub text_source_mode: TextSourceMode,
    #[serde(default = "default_true")]
    pub ocr_other_text: bool,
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

fn is_valid_speaker_name(candidate: &str, max_chars: usize) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return false;
    }
    let count = trimmed.chars().count();
    if count == 0 || count > max_chars {
        return false;
    }
    !trimmed.chars().any(|c| {
        matches!(
            c,
            '\n' | '\r' | '。' | '、' | '「' | '」' | '『' | '』' | '【' | '】'
        )
    })
}

fn starts_with_dialogue_quote(s: &str) -> bool {
    matches!(
        s.chars().next(),
        Some('「' | '『' | '（' | '(' | '“' | '"')
    )
}

/// Splits an optional speaker nameplate from hooked dialogue when
/// `separate_speaker_names` is enabled.
///
/// Supported formats:
/// - `【Name】...` (including `【Name】\n...`)
/// - `Name\n「...」` (and other quote-opened second lines)
/// - `Name：...` / `Name:...`
/// - `Name「...」`
/// - `Name『...』`
///
/// Returns `(Some(speaker), dialogue)` when a speaker nameplate is detected,
/// or `(None, trimmed_text)` otherwise.
pub fn split_speaker_name(text: &str) -> (Option<String>, String) {
    let normalized = text.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return (None, String::new());
    }

    // 1. `【Name】...` (or `【Name】\n...`)
    if let Some(after_open) = trimmed.strip_prefix('【') {
        if let Some(close_idx) = after_open.find('】') {
            let speaker = after_open[..close_idx].trim();
            let rest = after_open[close_idx + '】'.len_utf8()..].trim();
            if !rest.is_empty() && is_valid_speaker_name(speaker, 24) {
                return (Some(speaker.to_string()), rest.to_string());
            }
        }
    }

    // 2. `Name\n「...」` (or `【Name】\n...`, `Name\n『...』`, `Name\n（...）`)
    if let Some((first_raw, rest_raw)) = trimmed.split_once('\n') {
        let first = first_raw.trim();
        let rest = rest_raw.trim();
        if !first.is_empty() && !rest.is_empty() {
            if let Some(inner) = first
                .strip_prefix('【')
                .and_then(|s| s.strip_suffix('】'))
                .map(str::trim)
            {
                if is_valid_speaker_name(inner, 24) {
                    return (Some(inner.to_string()), rest.to_string());
                }
            }
            if starts_with_dialogue_quote(rest) && is_valid_speaker_name(first, 20) {
                return (Some(first.to_string()), rest.to_string());
            }
        }
    }

    // 3. `Name：...` or `Name:...` (ignoring URLs like `http://` and times like `12:30`)
    for (colon, is_ascii) in [('：', false), (':', true)] {
        if let Some(colon_idx) = trimmed.find(colon) {
            let prefix = trimmed[..colon_idx].trim();
            let after = &trimmed[colon_idx + colon.len_utf8()..];
            if is_ascii
                && (after.starts_with('/') || prefix.chars().all(|c| c.is_ascii_digit()))
            {
                continue;
            }
            let rest = after.trim();
            if !rest.is_empty() && is_valid_speaker_name(prefix, 20) {
                return (Some(prefix.to_string()), rest.to_string());
            }
        }
    }

    // 4 & 5. `Name「...」` and `Name『...』`
    for (open_q, close_q) in [('「', '」'), ('『', '』')] {
        if let Some(open_idx) = trimmed.find(open_q) {
            if open_idx > 0 {
                let prefix = trimmed[..open_idx].trim();
                let rest = trimmed[open_idx..].trim();
                if is_valid_speaker_name(prefix, 20)
                    && !prefix.contains(':')
                    && !prefix.contains('：')
                {
                    // Guard against inline narration quotes such as `彼は「ありがとう」と言った。`
                    let trailing_narration = rest
                        .rfind(close_q)
                        .map(|end_idx| !rest[end_idx + close_q.len_utf8()..].trim().is_empty())
                        .unwrap_or(false);
                    if !trailing_narration {
                        return (Some(prefix.to_string()), rest.to_string());
                    }
                }
            }
        }
    }

    (None, trimmed.to_string())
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
    align_hook_to_ocr_boxes_inner(hook_text, None, ocr_lines)
}

/// Aligns a hooked line onto OCR-detected line boxes, optionally splitting out
/// the speaker nameplate first and excluding matching OCR nameplate boxes so
/// speaker names never leak into aligned dialogue spans.
pub fn align_hook_to_ocr_boxes_with_options(
    hook_text: &str,
    ocr_lines: &[OcrLine],
    separate_speaker_names: bool,
) -> Vec<GlyphAlignmentSpan> {
    if separate_speaker_names {
        let (speaker, dialogue) = split_speaker_name(hook_text);
        align_hook_to_ocr_boxes_inner(&dialogue, speaker.as_deref(), ocr_lines)
    } else {
        align_hook_to_ocr_boxes_inner(hook_text, None, ocr_lines)
    }
}

fn align_hook_to_ocr_boxes_inner(
    hook_text: &str,
    excluded_speaker: Option<&str>,
    ocr_lines: &[OcrLine],
) -> Vec<GlyphAlignmentSpan> {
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

    if let Some(spk) = excluded_speaker {
        let norm_spk = normalize_for_match(spk);
        if !norm_spk.is_empty() {
            let without_nameplate: Vec<(usize, &OcrLine)> = valid
                .iter()
                .copied()
                .filter(|(_, l)| normalize_for_match(&l.text) != norm_spk)
                .collect();
            if !without_nameplate.is_empty() {
                valid = without_nameplate;
            }
        }
    }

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
                surface: line.surface.clone(),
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
                surface: box_line.surface.clone(),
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
                surface: box_line.surface.clone(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::play::ocr::TextTone;

    #[test]
    fn aligns_hook_text_proportionally_and_propagates_box_surfaces() {
        let surf_top = BoxSurface {
            top_hex: "#1a2436".into(),
            bottom_hex: "#1e293b".into(),
            text_tone: TextTone::Light,
        };
        let surf_bottom = BoxSurface {
            top_hex: "#1e293b".into(),
            bottom_hex: "#263449".into(),
            text_tone: TextTone::Light,
        };
        let ocr = vec![
            OcrLine {
                text: "由岐".into(),
                x: 80.0,
                y: 540.0,
                width: 90.0,
                height: 30.0,
                confidence: 0.96,
                surface: None,
            },
            OcrLine {
                text: "今日は本当にいい天気だね、".into(),
                x: 80.0,
                y: 610.0,
                width: 600.0,
                height: 38.0,
                confidence: 0.95,
                surface: Some(surf_top.clone()),
            },
            OcrLine {
                text: "一緒に学校へ行こうよ！".into(),
                x: 80.0,
                y: 656.0,
                width: 520.0,
                height: 38.0,
                confidence: 0.94,
                surface: Some(surf_bottom.clone()),
            },
        ];

        let spans = align_hook_to_ocr_boxes(
            "今日は本当にいい天気だね、一緒に学校へ行こうよ！",
            &ocr,
        );
        assert_eq!(spans.len(), 2, "should skip nameplate and align 2 dialogue lines");
        assert_eq!(spans[0].y, 610.0);
        assert_eq!(spans[1].y, 656.0);
        assert_eq!(spans[0].surface.as_ref(), Some(&surf_top));
        assert_eq!(spans[1].surface.as_ref(), Some(&surf_bottom));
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
    fn card_look_and_ocr_look_remain_independent_while_locking_click_through() {
        // 1. Floating Hook card (Theme, auto_align=false) + Transparent OCR look:
        //    locks click_through=true, WITHOUT mutating card_look, auto_align, or mode!
        let mut cfg = OverlayConfig::default();
        cfg.apply_patch(UpdateOverlayConfigInput {
            mode: Some(OverlayMode::FloatingCard),
            auto_align: Some(false),
            click_through: Some(false),
            card_look: Some(CardLook::Dark),
            ocr_look: Some(CardLook::Transparent),
            ..Default::default()
        });
        assert_eq!(cfg.card_look, CardLook::Dark);
        assert_eq!(cfg.ocr_look, CardLook::Transparent);
        assert_eq!(cfg.mode, OverlayMode::FloatingCard);
        assert!(!cfg.auto_align);
        assert!(cfg.click_through);
        assert!(cfg.effective_click_through());

        // 2. Transparent Hook card + Blend OCR look:
        //    locks auto_align=true, mode=InPlaceAligned, and click_through=true,
        //    WITHOUT mutating ocr_look!
        let mut cfg2 = OverlayConfig::default();
        cfg2.apply_patch(UpdateOverlayConfigInput {
            mode: Some(OverlayMode::FloatingCard),
            auto_align: Some(false),
            click_through: Some(false),
            card_look: Some(CardLook::Transparent),
            ocr_look: Some(CardLook::Blend),
            ..Default::default()
        });
        assert_eq!(cfg2.card_look, CardLook::Transparent);
        assert_eq!(cfg2.ocr_look, CardLook::Blend);
        assert_eq!(cfg2.mode, OverlayMode::InPlaceAligned);
        assert!(cfg2.auto_align);
        assert!(cfg2.click_through);
        assert!(cfg2.effective_click_through());
    }

    #[test]
    fn clamps_highlight_and_dictionary_opacity_and_normalizes_highlight_color() {
        let mut cfg = OverlayConfig::default();
        cfg.apply_patch(UpdateOverlayConfigInput {
            highlight_color: Some("  #38bdf8  ".into()),
            highlight_opacity: Some(1.75),
            dictionary_opacity: Some(0.02),
            outline_looked_up_word: Some(false),
            group_text_regions: Some(true),
            debug_overlay: Some(true),
            ..Default::default()
        });
        assert_eq!(cfg.highlight_color, "#38bdf8");
        assert_eq!(cfg.highlight_opacity, 1.0);
        assert_eq!(cfg.dictionary_opacity, 0.1);
        assert!(!cfg.outline_looked_up_word);
        assert!(cfg.group_text_regions);
        assert!(cfg.debug_overlay);

        // highlight_opacity supports 0.0 (Off) and clamps negative values to 0.0
        cfg.apply_patch(UpdateOverlayConfigInput {
            highlight_color: Some("   ".into()),
            highlight_opacity: Some(-0.5),
            dictionary_opacity: Some(2.5),
            ..Default::default()
        });
        assert_eq!(cfg.highlight_color, "#facc15");
        assert_eq!(cfg.highlight_opacity, 0.0);
        assert_eq!(cfg.dictionary_opacity, 1.0);
    }

    #[test]
    fn deserializes_legacy_null_or_missing_ocr_look_as_theme() {
        let mut legacy_json = serde_json::to_value(OverlayConfig::default()).unwrap();
        let obj = legacy_json.as_object_mut().unwrap();
        obj.insert("ocrLook".into(), serde_json::Value::Null);
        obj.remove("highlightColor");
        obj.remove("highlightOpacity");
        obj.remove("outlineLookedUpWord");
        obj.remove("dictionaryOpacity");
        obj.remove("groupTextRegions");
        obj.remove("debugOverlay");

        let parsed: OverlayConfig =
            serde_json::from_value(legacy_json).expect("legacy null ocrLook should deserialize");
        assert_eq!(parsed.ocr_look, CardLook::Theme);
        assert_eq!(parsed.highlight_color, "#facc15");
        assert!((parsed.highlight_opacity - 0.32).abs() < 1e-6);
        assert!(parsed.outline_looked_up_word);
        assert!((parsed.dictionary_opacity - 0.96).abs() < 1e-6);
        assert!(!parsed.group_text_regions);
        assert!(!parsed.debug_overlay);

        let mut blend_json = serde_json::to_value(&parsed).unwrap();
        blend_json["ocrLook"] = serde_json::json!("blend");
        let parsed_blend: OverlayConfig = serde_json::from_value(blend_json).unwrap();
        assert_eq!(parsed_blend.ocr_look, CardLook::Blend);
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

    #[test]
    fn split_speaker_name_handles_all_vn_formats_and_ignores_narration() {
        let cases: &[(&str, Option<&str>, &str)] = &[
            ("由岐\n「今日はいい天気だね」", Some("由岐"), "「今日はいい天気だね」"),
            ("【武】「なんだ、純夏か……」", Some("武"), "「なんだ、純夏か……」"),
            ("【由岐】\nおはよう！", Some("由岐"), "おはよう！"),
            ("由岐「おはよう！」", Some("由岐"), "「おはよう！」"),
            ("？？？「誰だ」", Some("？？？"), "「誰だ」"),
            ("先生『始めましょうか』", Some("先生"), "『始めましょうか』"),
            ("由岐：こっちにおいでよ", Some("由岐"), "こっちにおいでよ"),
            ("由岐：「こっちにおいでよ」", Some("由岐"), "「こっちにおいでよ」"),
            ("Takeru: Watch out!", Some("Takeru"), "Watch out!"),
            // Negative / narration cases that must NOT split:
            ("「おはよう！」", None, "「おはよう！」"),
            ("彼は「ありがとう」と言った。", None, "彼は「ありがとう」と言った。"),
            ("12:30 に駅前で集合しよう。", None, "12:30 に駅前で集合しよう。"),
            ("http://example.com を開く", None, "http://example.com を開く"),
            (
                "今日は本当にいい天気だね\n一緒に学校へ行こうよ",
                None,
                "今日は本当にいい天気だね\n一緒に学校へ行こうよ",
            ),
            ("【単独タイトル】", None, "【単独タイトル】"),
        ];

        for (raw, expected_speaker, expected_dialogue) in cases {
            let (speaker, dialogue) = split_speaker_name(raw);
            assert_eq!(
                speaker.as_deref(),
                *expected_speaker,
                "speaker mismatch for input: {raw:?}"
            );
            assert_eq!(
                dialogue, *expected_dialogue,
                "dialogue mismatch for input: {raw:?}"
            );
        }
    }

    #[test]
    fn align_hook_to_ocr_boxes_with_options_excludes_speaker_nameplate_when_enabled() {
        let ocr = vec![
            OcrLine {
                text: "由岐".into(),
                x: 80.0,
                y: 540.0,
                width: 90.0,
                height: 30.0,
                confidence: 0.96,
                surface: None,
            },
            OcrLine {
                text: "「今日は本当にいい天気だね」".into(),
                x: 80.0,
                y: 610.0,
                width: 600.0,
                height: 38.0,
                confidence: 0.95,
                surface: None,
            },
        ];

        // When separate_speaker_names is enabled, speaker nameplate is excluded from both text and boxes.
        let sep_spans = align_hook_to_ocr_boxes_with_options(
            "由岐「今日は本当にいい天気だね」",
            &ocr,
            true,
        );
        assert_eq!(sep_spans.len(), 1);
        assert_eq!(sep_spans[0].y, 610.0);
        assert_eq!(sep_spans[0].text, "「今日は本当にいい天気だね」");

        // Even when OCR dialogue text had recognition noise (fallback path), nameplate OCR box is excluded.
        let noisy_ocr = vec![
            OcrLine {
                text: "由岐".into(),
                x: 80.0,
                y: 540.0,
                width: 90.0,
                height: 30.0,
                confidence: 0.96,
                surface: None,
            },
            OcrLine {
                text: "ノイズ文字".into(),
                x: 80.0,
                y: 610.0,
                width: 600.0,
                height: 38.0,
                confidence: 0.60,
                surface: None,
            },
        ];
        let noisy_spans = align_hook_to_ocr_boxes_with_options(
            "由岐「今日は本当にいい天気だね」",
            &noisy_ocr,
            true,
        );
        assert_eq!(noisy_spans.len(), 1);
        assert_eq!(noisy_spans[0].y, 610.0);
        assert_eq!(noisy_spans[0].text, "「今日は本当にいい天気だね」");

        // When separate_speaker_names is disabled, full hooked string including speaker is aligned.
        let full_spans = align_hook_to_ocr_boxes_with_options(
            "由岐「今日は本当にいい天気だね」",
            &ocr,
            false,
        );
        let combined: String = full_spans.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(combined, "由岐「今日は本当にいい天気だね」");
    }

    #[test]
    fn show_vocab_marks_defaults_true_and_patches_cleanly() {
        let mut cfg = OverlayConfig::default();
        assert!(cfg.show_vocab_marks);
        cfg.apply_patch(UpdateOverlayConfigInput {
            show_vocab_marks: Some(false),
            ..Default::default()
        });
        assert!(!cfg.show_vocab_marks);

        let mut legacy = serde_json::to_value(OverlayConfig::default()).unwrap();
        legacy.as_object_mut().unwrap().remove("showVocabMarks");
        let parsed: OverlayConfig = serde_json::from_value(legacy).unwrap();
        assert!(parsed.show_vocab_marks);
    }

    #[test]
    fn gamepad_and_radial_overlay_config_patch_clamps_and_deserializes_legacy_json() {
        use crate::play::gamepad::{GamepadButton, GamepadFamily, RadialSlotId};

        let mut cfg = OverlayConfig::default();
        assert_eq!(cfg.game_mode_style, GameModeStyle::Popup);
        assert!(cfg.show_read_along_bar);
        assert!(cfg.gamepad.enabled);
        assert_eq!(cfg.radial_menu.slots.len(), 8);

        let custom_gp = PlayGamepadConfig {
            lookup_gamepad_button: Some(GamepadButton::L4),
            scan_after_button_press: true,
            scan_after_delay_ms: 10, // clamps to 50
            deadzone: 0.01,          // clamps to 0.05
            family_override: Some(GamepadFamily::Playstation),
            ..Default::default()
        };

        let custom_radial = RadialMenuConfig {
            slots: vec![
                RadialSlotId::Scan,
                RadialSlotId::ReadAlong,
                RadialSlotId::Scan, // deduped
            ],
            base_color: "  #111827 ".into(),
            accent_color: "  ".into(), // falls back to #facc15
            opacity: 1.9,              // clamps to 1.0
            ..Default::default()
        };

        cfg.apply_patch(UpdateOverlayConfigInput {
            game_mode_style: Some(GameModeStyle::Fullscreen),
            show_read_along_bar: Some(false),
            gamepad: Some(custom_gp),
            radial_menu: Some(custom_radial),
            ..Default::default()
        });

        assert_eq!(cfg.game_mode_style, GameModeStyle::Fullscreen);
        assert!(!cfg.show_read_along_bar);
        assert_eq!(cfg.gamepad.lookup_gamepad_button, Some(GamepadButton::L4));
        assert_eq!(cfg.gamepad.scan_after_delay_ms, 50);
        assert!((cfg.gamepad.deadzone - 0.05).abs() < 1e-6);
        assert_eq!(cfg.gamepad.family_override, Some(GamepadFamily::Playstation));
        assert_eq!(
            cfg.radial_menu.slots,
            vec![RadialSlotId::Scan, RadialSlotId::ReadAlong]
        );
        assert_eq!(cfg.radial_menu.base_color, "#111827");
        assert_eq!(cfg.radial_menu.accent_color, "#facc15");
        assert!((cfg.radial_menu.opacity - 1.0).abs() < 1e-6);

        // Legacy JSON missing all Phase O6 fields deserializes cleanly with defaults
        let mut legacy = serde_json::to_value(OverlayConfig::default()).unwrap();
        let obj = legacy.as_object_mut().unwrap();
        obj.remove("gameModeStyle");
        obj.remove("showReadAlongBar");
        obj.remove("gamepad");
        obj.remove("radialMenu");

        let parsed: OverlayConfig =
            serde_json::from_value(legacy).expect("legacy overlay config should deserialize");
        assert_eq!(parsed.game_mode_style, GameModeStyle::Popup);
        assert!(parsed.show_read_along_bar);
        assert_eq!(
            parsed.gamepad.menu_chord,
            vec![GamepadButton::Ls, GamepadButton::Rs]
        );
        assert_eq!(parsed.gamepad.steam_deck_menu_button, Some(GamepadButton::R4));
        assert_eq!(parsed.gamepad.keyboard_fallback, "Shift+F9");
        assert_eq!(parsed.radial_menu.slots.len(), 8);
    }
}
