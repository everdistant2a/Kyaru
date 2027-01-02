//! Native background gamepad engine for Kyaru Play (`Phase O6`).
//!
//! Reads controller input in the background while a game has focus so chords
//! (e.g. `LS+RS` or Steam Deck `R4`), lookup-button hold gating (`L4`, `Touchpad`,
//! etc.), and debounced scan-after-button-press work reliably without requiring
//! browser focus.
//!
//! Platform backends:
//! - **Linux (`linux.rs`)**: `/dev/input/event*` (`evdev`) + `/dev/hidraw*`
//!   (Steam Deck `L4`/`R4`/`L5`/`R5`, DualSense/DualShock touchpad click,
//!   Nintendo, Xbox). Gracefully degrades when `/dev/input` or `/dev/hidraw`
//!   is absent or inaccessible (`EACCES`).
//! - **Windows (`windows.rs`)**: dynamic XInput (`xinput1_4.dll` / `xinput1_3.dll`)
//!   + DualSense/Valve HID (`hid.dll` + `setupapi.dll`) including touchpad click.
//! - **Other (`unsupported.rs`)**: compile-safe no-op stub.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
pub mod unsupported;
#[cfg(target_os = "windows")]
pub mod windows;

pub const PLAY_GAMEPAD_EVENT_NAME: &str = "kyaru://play-gamepad-event";
pub const MAX_RADIAL_SLOTS: usize = 8;

/// Known controller families used to select matching button glyphs and Steam Deck
/// ergonomic defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GamepadFamily {
    #[default]
    Xbox,
    Playstation,
    Nintendo,
    SteamDeck,
}

/// Canonical gamepad buttons mapped across Linux `evdev`/HID, Windows XInput/HID,
/// and the TypeScript overlay UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GamepadButton {
    A,
    B,
    X,
    Y,
    Lb,
    Rb,
    Lt,
    Rt,
    Ls,
    Rs,
    DpadUp,
    DpadDown,
    DpadLeft,
    DpadRight,
    View,
    Menu,
    L4,
    R4,
    L5,
    R5,
    Touchpad,
}

/// Presentation style when entering Read-Along / lookup mode with a controller.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GameModeStyle {
    #[default]
    Popup,
    Fullscreen,
}

/// Action identifiers available as slots in the customizable 8-slot radial menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RadialSlotId {
    Scan,
    ReadAlong,
    AutoOcr,
    TextHooker,
    RecentText,
    MineLatest,
    PauseGame,
    PauseAndScan,
    PauseAndReadAlong,
    ShowKyaru,
    Settings,
}

pub fn default_radial_slots() -> Vec<RadialSlotId> {
    vec![
        RadialSlotId::Scan,
        RadialSlotId::ReadAlong,
        RadialSlotId::AutoOcr,
        RadialSlotId::RecentText,
        RadialSlotId::MineLatest,
        RadialSlotId::PauseGame,
        RadialSlotId::ShowKyaru,
        RadialSlotId::Settings,
    ]
}

fn default_radial_base_color() -> String {
    "#18181b".to_string()
}

fn default_radial_accent_color() -> String {
    "#facc15".to_string()
}

fn default_radial_opacity() -> f32 {
    0.92
}

fn clamp_radial_opacity(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.2, 1.0)
    } else {
        default_radial_opacity()
    }
}

fn normalize_color(raw: &str, fallback: fn() -> String) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        fallback()
    } else {
        trimmed.to_string()
    }
}

fn normalize_radial_slots(raw: Vec<RadialSlotId>) -> Vec<RadialSlotId> {
    let mut out = Vec::with_capacity(MAX_RADIAL_SLOTS);
    for slot in raw {
        if out.len() >= MAX_RADIAL_SLOTS {
            break;
        }
        if !out.contains(&slot) {
            out.push(slot);
        }
    }
    if out.is_empty() {
        default_radial_slots()
    } else {
        out
    }
}

fn deserialize_radial_slots<'de, D>(deserializer: D) -> Result<Vec<RadialSlotId>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<Vec<RadialSlotId>>::deserialize(deserializer)?;
    Ok(match raw {
        Some(slots) => normalize_radial_slots(slots),
        None => default_radial_slots(),
    })
}

fn deserialize_radial_base_color<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .map(|s| normalize_color(&s, default_radial_base_color))
        .unwrap_or_else(default_radial_base_color))
}

fn deserialize_radial_accent_color<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .map(|s| normalize_color(&s, default_radial_accent_color))
        .unwrap_or_else(default_radial_accent_color))
}

fn deserialize_radial_opacity<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f32>::deserialize(deserializer)?
        .map(clamp_radial_opacity)
        .unwrap_or_else(default_radial_opacity))
}

/// Persisted configuration for the customizable 8-slot radial menu.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadialMenuConfig {
    #[serde(
        default = "default_radial_slots",
        deserialize_with = "deserialize_radial_slots"
    )]
    pub slots: Vec<RadialSlotId>,
    #[serde(
        default = "default_radial_base_color",
        deserialize_with = "deserialize_radial_base_color"
    )]
    pub base_color: String,
    #[serde(
        default = "default_radial_accent_color",
        deserialize_with = "deserialize_radial_accent_color"
    )]
    pub accent_color: String,
    #[serde(
        default = "default_radial_opacity",
        deserialize_with = "deserialize_radial_opacity"
    )]
    pub opacity: f32,
    #[serde(default)]
    pub shortcuts: BTreeMap<RadialSlotId, String>,
}

impl Default for RadialMenuConfig {
    fn default() -> Self {
        Self {
            slots: default_radial_slots(),
            base_color: default_radial_base_color(),
            accent_color: default_radial_accent_color(),
            opacity: default_radial_opacity(),
            shortcuts: BTreeMap::new(),
        }
    }
}

impl RadialMenuConfig {
    pub fn normalize(&mut self) {
        self.slots = normalize_radial_slots(std::mem::take(&mut self.slots));
        self.base_color = normalize_color(&self.base_color, default_radial_base_color);
        self.accent_color = normalize_color(&self.accent_color, default_radial_accent_color);
        self.opacity = clamp_radial_opacity(self.opacity);
        self.shortcuts.retain(|_, v| !v.trim().is_empty());
        for val in self.shortcuts.values_mut() {
            *val = val.trim().to_string();
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_menu_chord() -> Vec<GamepadButton> {
    vec![GamepadButton::Ls, GamepadButton::Rs]
}

fn default_steam_deck_menu_button() -> Option<GamepadButton> {
    Some(GamepadButton::R4)
}

fn default_keyboard_fallback() -> String {
    "Shift+F9".to_string()
}

fn default_scan_trigger_button() -> Option<GamepadButton> {
    Some(GamepadButton::A)
}

fn default_scan_after_delay_ms() -> u32 {
    350
}

fn clamp_scan_after_delay_ms(ms: u32) -> u32 {
    ms.clamp(50, 3000)
}

fn default_deadzone() -> f32 {
    0.22
}

fn clamp_deadzone(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.05, 0.6)
    } else {
        default_deadzone()
    }
}

fn normalize_menu_chord(raw: Vec<GamepadButton>) -> Vec<GamepadButton> {
    let mut out = Vec::with_capacity(raw.len());
    for btn in raw {
        if !out.contains(&btn) {
            out.push(btn);
        }
    }
    out
}

fn deserialize_menu_chord<'de, D>(deserializer: D) -> Result<Vec<GamepadButton>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<GamepadButton>>::deserialize(deserializer)?
        .map(normalize_menu_chord)
        .unwrap_or_else(default_menu_chord))
}

fn deserialize_scan_after_delay_ms<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<u32>::deserialize(deserializer)?
        .map(clamp_scan_after_delay_ms)
        .unwrap_or_else(default_scan_after_delay_ms))
}

fn deserialize_deadzone<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f32>::deserialize(deserializer)?
        .map(clamp_deadzone)
        .unwrap_or_else(default_deadzone))
}

/// Persisted configuration for background controller polling, menu chords,
/// lookup-key substitution, and debounced OCR scanning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayGamepadConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(
        default = "default_menu_chord",
        deserialize_with = "deserialize_menu_chord"
    )]
    pub menu_chord: Vec<GamepadButton>,
    #[serde(default = "default_steam_deck_menu_button")]
    pub steam_deck_menu_button: Option<GamepadButton>,
    #[serde(default = "default_keyboard_fallback")]
    pub keyboard_fallback: String,
    #[serde(default)]
    pub lookup_gamepad_button: Option<GamepadButton>,
    #[serde(default)]
    pub scan_after_button_press: bool,
    #[serde(default = "default_scan_trigger_button")]
    pub scan_trigger_button: Option<GamepadButton>,
    #[serde(
        default = "default_scan_after_delay_ms",
        deserialize_with = "deserialize_scan_after_delay_ms"
    )]
    pub scan_after_delay_ms: u32,
    #[serde(default)]
    pub family_override: Option<GamepadFamily>,
    #[serde(
        default = "default_deadzone",
        deserialize_with = "deserialize_deadzone"
    )]
    pub deadzone: f32,
}

impl Default for PlayGamepadConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            menu_chord: default_menu_chord(),
            steam_deck_menu_button: default_steam_deck_menu_button(),
            keyboard_fallback: default_keyboard_fallback(),
            lookup_gamepad_button: None,
            scan_after_button_press: false,
            scan_trigger_button: default_scan_trigger_button(),
            scan_after_delay_ms: default_scan_after_delay_ms(),
            family_override: None,
            deadzone: default_deadzone(),
        }
    }
}

impl PlayGamepadConfig {
    pub fn normalize(&mut self) {
        self.menu_chord = normalize_menu_chord(std::mem::take(&mut self.menu_chord));
        self.keyboard_fallback = self.keyboard_fallback.trim().to_string();
        self.scan_after_delay_ms = clamp_scan_after_delay_ms(self.scan_after_delay_ms);
        self.deadzone = clamp_deadzone(self.deadzone);
    }
}

/// Normalized analog stick position in screen-space / W3C Gamepad API convention:
/// `x`: `-1.0` (left) .. `+1.0` (right)
/// `y`: `-1.0` (up)   .. `+1.0` (down)
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickAxis {
    pub x: f32,
    pub y: f32,
}

impl StickAxis {
    /// Applies a radial deadzone with smooth rescaling to `[0.0, 1.0]` outside the deadzone.
    pub fn apply_deadzone(raw_x: f32, raw_y: f32, deadzone: f32) -> Self {
        if !raw_x.is_finite() || !raw_y.is_finite() {
            return Self::default();
        }
        let dz = clamp_deadzone(deadzone);
        let mag = (raw_x * raw_x + raw_y * raw_y).sqrt();
        if mag <= dz || mag <= f32::EPSILON {
            return Self { x: 0.0, y: 0.0 };
        }
        let clamped_mag = mag.min(1.0);
        let scaled_mag = ((clamped_mag - dz) / (1.0 - dz)).clamp(0.0, 1.0);
        let scale = scaled_mag / mag;
        Self {
            x: (raw_x * scale).clamp(-1.0, 1.0),
            y: (raw_y * scale).clamp(-1.0, 1.0),
        }
    }

    pub fn changed_significantly(self, other: Self) -> bool {
        let was_zero = self.x == 0.0 && self.y == 0.0;
        let is_zero = other.x == 0.0 && other.y == 0.0;
        if was_zero != is_zero {
            return true;
        }
        (self.x - other.x).abs() > 0.015 || (self.y - other.y).abs() > 0.015
    }
}

/// Connected gamepad metadata exposed via `PlayGamepadStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayGamepadDevice {
    pub id: String,
    pub name: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub family: GamepadFamily,
    pub backend: String,
    pub connected: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayGamepadEventKind {
    ButtonDown,
    ButtonUp,
    StickMove,
    ChordTriggered,
    LookupHoldChange,
    ScanAfterPress,
    DeviceConnected,
    DeviceDisconnected,
}

/// Structured gamepad event broadcast to the Tauri frontend on
/// `"kyaru://play-gamepad-event"`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayGamepadEvent {
    pub kind: PlayGamepadEventKind,
    pub device_id: String,
    pub device_name: String,
    pub family: GamepadFamily,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub button: Option<GamepadButton>,
    pub pressed_buttons: Vec<GamepadButton>,
    pub left_stick: StickAxis,
    pub right_stick: StickAxis,
    pub lookup_held: bool,
    pub timestamp_ms: i64,
}

/// Snapshot returned by `get_play_gamepad_status_cmd` and `GET /api/v1/play/gamepad/status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayGamepadStatus {
    pub supported: bool,
    pub running: bool,
    pub devices: Vec<PlayGamepadDevice>,
    pub active_family: GamepadFamily,
    pub pressed_buttons: Vec<GamepadButton>,
    pub left_stick: StickAxis,
    pub right_stick: StickAxis,
    pub last_event_at_ms: Option<i64>,
}

/// Family-matched display labels for every [`GamepadButton`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GamepadGlyphSet {
    pub family: GamepadFamily,
    pub a: &'static str,
    pub b: &'static str,
    pub x: &'static str,
    pub y: &'static str,
    pub lb: &'static str,
    pub rb: &'static str,
    pub lt: &'static str,
    pub rt: &'static str,
    pub ls: &'static str,
    pub rs: &'static str,
    pub dpad_up: &'static str,
    pub dpad_down: &'static str,
    pub dpad_left: &'static str,
    pub dpad_right: &'static str,
    pub view: &'static str,
    pub menu: &'static str,
    pub l4: &'static str,
    pub r4: &'static str,
    pub l5: &'static str,
    pub r5: &'static str,
    pub touchpad: &'static str,
}

impl GamepadGlyphSet {
    pub const fn for_family(family: GamepadFamily) -> Self {
        match family {
            GamepadFamily::Xbox => Self {
                family,
                a: "A",
                b: "B",
                x: "X",
                y: "Y",
                lb: "LB",
                rb: "RB",
                lt: "LT",
                rt: "RT",
                ls: "LS",
                rs: "RS",
                dpad_up: "▲",
                dpad_down: "▼",
                dpad_left: "◀",
                dpad_right: "▶",
                view: "View",
                menu: "Menu",
                l4: "L4",
                r4: "R4",
                l5: "L5",
                r5: "R5",
                touchpad: "Touchpad",
            },
            GamepadFamily::SteamDeck => Self {
                family,
                a: "A",
                b: "B",
                x: "X",
                y: "Y",
                lb: "L1",
                rb: "R1",
                lt: "L2",
                rt: "R2",
                ls: "L3",
                rs: "R3",
                dpad_up: "▲",
                dpad_down: "▼",
                dpad_left: "◀",
                dpad_right: "▶",
                view: "View",
                menu: "Menu",
                l4: "L4",
                r4: "R4",
                l5: "L5",
                r5: "R5",
                touchpad: "Trackpad",
            },
            GamepadFamily::Playstation => Self {
                family,
                a: "✕",
                b: "○",
                x: "□",
                y: "△",
                lb: "L1",
                rb: "R1",
                lt: "L2",
                rt: "R2",
                ls: "L3",
                rs: "R3",
                dpad_up: "▲",
                dpad_down: "▼",
                dpad_left: "◀",
                dpad_right: "▶",
                view: "Create",
                menu: "Options",
                l4: "L4",
                r4: "R4",
                l5: "L5",
                r5: "R5",
                touchpad: "Touchpad",
            },
            GamepadFamily::Nintendo => Self {
                family,
                // Physical South/East/West/North face labels on Nintendo layouts.
                a: "B",
                b: "A",
                x: "Y",
                y: "X",
                lb: "L",
                rb: "R",
                lt: "ZL",
                rt: "ZR",
                ls: "LS",
                rs: "RS",
                dpad_up: "▲",
                dpad_down: "▼",
                dpad_left: "◀",
                dpad_right: "▶",
                view: "−",
                menu: "+",
                l4: "L4",
                r4: "R4",
                l5: "L5",
                r5: "R5",
                touchpad: "Capture",
            },
        }
    }

    pub const fn label_for(&self, button: GamepadButton) -> &'static str {
        match button {
            GamepadButton::A => self.a,
            GamepadButton::B => self.b,
            GamepadButton::X => self.x,
            GamepadButton::Y => self.y,
            GamepadButton::Lb => self.lb,
            GamepadButton::Rb => self.rb,
            GamepadButton::Lt => self.lt,
            GamepadButton::Rt => self.rt,
            GamepadButton::Ls => self.ls,
            GamepadButton::Rs => self.rs,
            GamepadButton::DpadUp => self.dpad_up,
            GamepadButton::DpadDown => self.dpad_down,
            GamepadButton::DpadLeft => self.dpad_left,
            GamepadButton::DpadRight => self.dpad_right,
            GamepadButton::View => self.view,
            GamepadButton::Menu => self.menu,
            GamepadButton::L4 => self.l4,
            GamepadButton::R4 => self.r4,
            GamepadButton::L5 => self.l5,
            GamepadButton::R5 => self.r5,
            GamepadButton::Touchpad => self.touchpad,
        }
    }
}

/// Detects controller family from USB/Bluetooth `(vendor_id, product_id, name)`.
pub fn detect_gamepad_family(vendor_id: u16, product_id: u16, name: &str) -> GamepadFamily {
    const VID_VALVE: u16 = 0x28de;
    const VID_SONY: u16 = 0x054c;
    const VID_NINTENDO: u16 = 0x057e;
    const VID_MICROSOFT: u16 = 0x045e;

    let lower = name.to_ascii_lowercase();

    if vendor_id == VID_VALVE {
        // Valve Steam Deck (Neptune 0x1205 / 0x1206) and Steam Virtual Gamepad (0x11ff).
        if matches!(product_id, 0x1205 | 0x1206 | 0x11ff)
            || lower.contains("steam deck")
            || lower.contains("neptune")
            || lower.contains("valve")
            || lower.contains("steam")
        {
            return GamepadFamily::SteamDeck;
        }
    }
    if lower.contains("steam deck") || lower.contains("neptune") {
        return GamepadFamily::SteamDeck;
    }

    if vendor_id == VID_SONY
        || lower.contains("dualsense")
        || lower.contains("dualshock")
        || lower.contains("playstation")
        || lower.contains("ps5")
        || lower.contains("ps4")
        || lower.contains("sony interactive")
    {
        return GamepadFamily::Playstation;
    }

    if vendor_id == VID_NINTENDO
        || lower.contains("nintendo")
        || lower.contains("joy-con")
        || lower.contains("pro controller")
        || lower.contains("switch")
    {
        return GamepadFamily::Nintendo;
    }

    if vendor_id == VID_MICROSOFT || lower.contains("xbox") || lower.contains("xinput") {
        return GamepadFamily::Xbox;
    }

    GamepadFamily::Xbox
}

/// Snapshot of a single gamepad's raw pressed buttons and analog sticks.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ParsedGamepadState {
    pub buttons: BTreeSet<GamepadButton>,
    pub left_stick: StickAxis,
    pub right_stick: StickAxis,
}

fn normalize_u8_axis(raw: u8) -> f32 {
    ((f32::from(raw) - 127.5) / 127.5).clamp(-1.0, 1.0)
}

fn normalize_i16_axis(raw: i16) -> f32 {
    if raw >= 0 {
        (f32::from(raw) / 32767.0).clamp(0.0, 1.0)
    } else {
        (f32::from(raw) / 32768.0).clamp(-1.0, 0.0)
    }
}

fn apply_hat_nibble(buttons: &mut BTreeSet<GamepadButton>, hat: u8) {
    match hat & 0x0f {
        0 => {
            buttons.insert(GamepadButton::DpadUp);
        }
        1 => {
            buttons.insert(GamepadButton::DpadUp);
            buttons.insert(GamepadButton::DpadRight);
        }
        2 => {
            buttons.insert(GamepadButton::DpadRight);
        }
        3 => {
            buttons.insert(GamepadButton::DpadDown);
            buttons.insert(GamepadButton::DpadRight);
        }
        4 => {
            buttons.insert(GamepadButton::DpadDown);
        }
        5 => {
            buttons.insert(GamepadButton::DpadDown);
            buttons.insert(GamepadButton::DpadLeft);
        }
        6 => {
            buttons.insert(GamepadButton::DpadLeft);
        }
        7 => {
            buttons.insert(GamepadButton::DpadUp);
            buttons.insert(GamepadButton::DpadLeft);
        }
        _ => {}
    }
}

/// Pure parser for Sony DualSense (PS5) USB and Bluetooth HID input reports,
/// including D-pad hat, face/shoulder/trigger/stick buttons, and touchpad click.
///
/// Supported report formats:
/// - USB full report (`report[0] == 0x01`, `len >= 11`)
/// - Bluetooth enhanced report (`report[0] == 0x31`, `len >= 12`)
/// - Bluetooth simple report (`report[0] == 0x01`, `len == 10`)
pub fn parse_dualsense_hid_report(report: &[u8], deadzone: f32) -> Option<ParsedGamepadState> {
    if report.is_empty() {
        return None;
    }

    let (lx, ly, rx, ry, l2_analog, r2_analog, b0, b1, b2) = match report[0] {
        // Bluetooth simple report (10 bytes)
        0x01 if report.len() == 10 => (
            report[1], report[2], report[3], report[4], report[8], report[9], report[5], report[6],
            report[7],
        ),
        // USB report (64 bytes, minimum 11 bytes for buttons + touchpad)
        0x01 if report.len() >= 11 => (
            report[1], report[2], report[3], report[4], report[5], report[6], report[8], report[9],
            report[10],
        ),
        // Bluetooth enhanced report (78 bytes, minimum 12 bytes)
        0x31 if report.len() >= 12 => (
            report[2], report[3], report[4], report[5], report[6], report[7], report[9],
            report[10], report[11],
        ),
        _ => return None,
    };

    let mut buttons = BTreeSet::new();
    apply_hat_nibble(&mut buttons, b0);

    // DualSense face buttons mapped to canonical positions:
    // Square=West(X), Cross=South(A), Circle=East(B), Triangle=North(Y)
    if (b0 & 0x10) != 0 {
        buttons.insert(GamepadButton::X);
    }
    if (b0 & 0x20) != 0 {
        buttons.insert(GamepadButton::A);
    }
    if (b0 & 0x40) != 0 {
        buttons.insert(GamepadButton::B);
    }
    if (b0 & 0x80) != 0 {
        buttons.insert(GamepadButton::Y);
    }

    if (b1 & 0x01) != 0 {
        buttons.insert(GamepadButton::Lb);
    }
    if (b1 & 0x02) != 0 {
        buttons.insert(GamepadButton::Rb);
    }
    if (b1 & 0x04) != 0 || l2_analog >= 110 {
        buttons.insert(GamepadButton::Lt);
    }
    if (b1 & 0x08) != 0 || r2_analog >= 110 {
        buttons.insert(GamepadButton::Rt);
    }
    if (b1 & 0x10) != 0 {
        buttons.insert(GamepadButton::View);
    }
    if (b1 & 0x20) != 0 {
        buttons.insert(GamepadButton::Menu);
    }
    if (b1 & 0x40) != 0 {
        buttons.insert(GamepadButton::Ls);
    }
    if (b1 & 0x80) != 0 {
        buttons.insert(GamepadButton::Rs);
    }

    // Byte b2 bit 1 (0x02) is DualSense touchpad click.
    if (b2 & 0x02) != 0 {
        buttons.insert(GamepadButton::Touchpad);
    }

    let left_stick = StickAxis::apply_deadzone(normalize_u8_axis(lx), normalize_u8_axis(ly), deadzone);
    let right_stick =
        StickAxis::apply_deadzone(normalize_u8_axis(rx), normalize_u8_axis(ry), deadzone);

    Some(ParsedGamepadState {
        buttons,
        left_stick,
        right_stick,
    })
}

/// Pure parser for Valve Steam Deck (Neptune) 64-byte HID input reports
/// (`[0x01, 0x00, 0x09, 0x40, ...]`), including `L4`/`R4`/`L5`/`R5` back grips.
pub fn parse_steam_deck_hid_report(report: &[u8], deadzone: f32) -> Option<ParsedGamepadState> {
    if report.len() < 56 {
        return None;
    }
    if report[0] != 0x01 || report[1] != 0x00 || report[2] != 0x09 {
        return None;
    }

    let low = u32::from_le_bytes([report[8], report[9], report[10], report[11]]);
    let high = u32::from_le_bytes([report[12], report[13], report[14], report[15]]);

    let mut buttons = BTreeSet::new();
    if (low & (1 << 0)) != 0 {
        buttons.insert(GamepadButton::Rt);
    }
    if (low & (1 << 1)) != 0 {
        buttons.insert(GamepadButton::Lt);
    }
    if (low & (1 << 2)) != 0 {
        buttons.insert(GamepadButton::Rb);
    }
    if (low & (1 << 3)) != 0 {
        buttons.insert(GamepadButton::Lb);
    }
    if (low & (1 << 4)) != 0 {
        buttons.insert(GamepadButton::Y);
    }
    if (low & (1 << 5)) != 0 {
        buttons.insert(GamepadButton::B);
    }
    if (low & (1 << 6)) != 0 {
        buttons.insert(GamepadButton::X);
    }
    if (low & (1 << 7)) != 0 {
        buttons.insert(GamepadButton::A);
    }
    if (low & (1 << 8)) != 0 {
        buttons.insert(GamepadButton::DpadUp);
    }
    if (low & (1 << 9)) != 0 {
        buttons.insert(GamepadButton::DpadRight);
    }
    if (low & (1 << 10)) != 0 {
        buttons.insert(GamepadButton::DpadLeft);
    }
    if (low & (1 << 11)) != 0 {
        buttons.insert(GamepadButton::DpadDown);
    }
    if (low & (1 << 12)) != 0 {
        buttons.insert(GamepadButton::View);
    }
    if (low & (1 << 14)) != 0 {
        buttons.insert(GamepadButton::Menu);
    }
    if (low & (1 << 15)) != 0 {
        buttons.insert(GamepadButton::L5);
    }
    if (low & (1 << 16)) != 0 {
        buttons.insert(GamepadButton::R5);
    }
    if (low & (1 << 22)) != 0 {
        buttons.insert(GamepadButton::Ls);
    }
    if (low & (1 << 26)) != 0 {
        buttons.insert(GamepadButton::Rs);
    }
    if (high & (1 << 9)) != 0 {
        buttons.insert(GamepadButton::L4);
    }
    if (high & (1 << 10)) != 0 {
        buttons.insert(GamepadButton::R4);
    }

    let lx = i16::from_le_bytes([report[48], report[49]]);
    let ly = i16::from_le_bytes([report[50], report[51]]);
    let rx = i16::from_le_bytes([report[52], report[53]]);
    let ry = i16::from_le_bytes([report[54], report[55]]);

    // Steam Deck HID Y axis is positive-up; negate to screen-space (-1 up / +1 down).
    let left_stick =
        StickAxis::apply_deadzone(normalize_i16_axis(lx), -normalize_i16_axis(ly), deadzone);
    let right_stick =
        StickAxis::apply_deadzone(normalize_i16_axis(rx), -normalize_i16_axis(ry), deadzone);

    Some(ParsedGamepadState {
        buttons,
        left_stick,
        right_stick,
    })
}

/// Raw update emitted by a platform [`GamepadBackend`].
#[derive(Debug, Clone, PartialEq)]
pub enum RawGamepadUpdate {
    Connected(PlayGamepadDevice),
    Disconnected(String),
    State {
        device_id: String,
        state: ParsedGamepadState,
    },
}

/// Platform-specific native gamepad backend trait.
pub trait GamepadBackend: Send {
    fn is_supported(&self) -> bool;
    fn poll(&mut self, deadzone: f32) -> Vec<RawGamepadUpdate>;
}

#[derive(Debug, Clone)]
struct DeviceTrack {
    device: PlayGamepadDevice,
    state: ParsedGamepadState,
}

#[derive(Debug, Clone)]
struct PendingScan {
    device_id: String,
    device_name: String,
    family: GamepadFamily,
    button: GamepadButton,
    due_ms: i64,
}

/// Pure, deterministic state machine translating raw per-device button/stick
/// snapshots into structured [`PlayGamepadEvent`]s (chords, Steam Deck fallback,
/// lookup-hold transitions, and debounced scan-after-press).
pub struct GamepadInputProcessor {
    config: PlayGamepadConfig,
    devices: BTreeMap<String, DeviceTrack>,
    primary_device_id: Option<String>,
    chord_armed: bool,
    steam_deck_btn_armed: bool,
    lookup_held: bool,
    pending_scan: Option<PendingScan>,
    last_event_at_ms: Option<i64>,
}

impl GamepadInputProcessor {
    pub fn new(mut config: PlayGamepadConfig) -> Self {
        config.normalize();
        Self {
            config,
            devices: BTreeMap::new(),
            primary_device_id: None,
            chord_armed: true,
            steam_deck_btn_armed: true,
            lookup_held: false,
            pending_scan: None,
            last_event_at_ms: None,
        }
    }

    pub fn config(&self) -> &PlayGamepadConfig {
        &self.config
    }

    pub fn set_config(&mut self, mut config: PlayGamepadConfig, now_ms: i64) -> Vec<PlayGamepadEvent> {
        config.normalize();
        self.config = config;
        let mut events = Vec::new();
        if !self.config.enabled || !self.config.scan_after_button_press {
            self.pending_scan = None;
        }
        self.sync_lookup_hold(now_ms, &mut events);
        events
    }

    pub fn lookup_held(&self) -> bool {
        self.lookup_held
    }

    fn effective_family_for(&self, device_family: GamepadFamily) -> GamepadFamily {
        self.config.family_override.unwrap_or(device_family)
    }

    pub fn active_family(&self) -> GamepadFamily {
        if let Some(override_family) = self.config.family_override {
            return override_family;
        }
        if let Some(ref primary_id) = self.primary_device_id {
            if let Some(track) = self.devices.get(primary_id) {
                return track.device.family;
            }
        }
        self.devices
            .values()
            .next()
            .map(|t| t.device.family)
            .unwrap_or(GamepadFamily::Xbox)
    }

    fn aggregated_pressed(&self) -> BTreeSet<GamepadButton> {
        let mut all = BTreeSet::new();
        for track in self.devices.values() {
            all.extend(track.state.buttons.iter().copied());
        }
        all
    }

    fn aggregated_sticks(&self) -> (StickAxis, StickAxis) {
        if let Some(ref primary_id) = self.primary_device_id {
            if let Some(track) = self.devices.get(primary_id) {
                return (track.state.left_stick, track.state.right_stick);
            }
        }
        self.devices
            .values()
            .next()
            .map(|t| (t.state.left_stick, t.state.right_stick))
            .unwrap_or_default()
    }

    pub fn status(&self, supported: bool, running: bool) -> PlayGamepadStatus {
        let devices = self
            .devices
            .values()
            .map(|t| {
                let mut dev = t.device.clone();
                dev.family = self.effective_family_for(dev.family);
                dev
            })
            .collect();
        let pressed_buttons = self.aggregated_pressed().into_iter().collect();
        let (left_stick, right_stick) = self.aggregated_sticks();
        PlayGamepadStatus {
            supported,
            running,
            devices,
            active_family: self.active_family(),
            pressed_buttons,
            left_stick,
            right_stick,
            last_event_at_ms: self.last_event_at_ms,
        }
    }

    fn push_event(&mut self, events: &mut Vec<PlayGamepadEvent>, ev: PlayGamepadEvent) {
        self.last_event_at_ms = Some(ev.timestamp_ms);
        events.push(ev);
    }

    fn sync_lookup_hold(&mut self, now_ms: i64, events: &mut Vec<PlayGamepadEvent>) {
        let pressed = self.aggregated_pressed();
        let next_held = if self.config.enabled {
            self.config
                .lookup_gamepad_button
                .is_some_and(|btn| pressed.contains(&btn))
        } else {
            false
        };
        if next_held != self.lookup_held {
            self.lookup_held = next_held;
            let (device_id, device_name, family, left_stick, right_stick) = self
                .primary_device_id
                .as_ref()
                .and_then(|id| self.devices.get(id))
                .or_else(|| self.devices.values().next())
                .map(|t| {
                    (
                        t.device.id.clone(),
                        t.device.name.clone(),
                        self.effective_family_for(t.device.family),
                        t.state.left_stick,
                        t.state.right_stick,
                    )
                })
                .unwrap_or_else(|| {
                    (
                        String::new(),
                        String::new(),
                        self.active_family(),
                        StickAxis::default(),
                        StickAxis::default(),
                    )
                });
            self.push_event(
                events,
                PlayGamepadEvent {
                    kind: PlayGamepadEventKind::LookupHoldChange,
                    device_id,
                    device_name,
                    family,
                    button: self.config.lookup_gamepad_button,
                    pressed_buttons: pressed.into_iter().collect(),
                    left_stick,
                    right_stick,
                    lookup_held: next_held,
                    timestamp_ms: now_ms,
                },
            );
        }
    }

    pub fn process_update(
        &mut self,
        update: RawGamepadUpdate,
        now_ms: i64,
    ) -> Vec<PlayGamepadEvent> {
        let mut events = Vec::new();
        match update {
            RawGamepadUpdate::Connected(device) => {
                let id = device.id.clone();
                let name = device.name.clone();
                let family = self.effective_family_for(device.family);
                self.devices.insert(
                    id.clone(),
                    DeviceTrack {
                        device,
                        state: ParsedGamepadState::default(),
                    },
                );
                if self.primary_device_id.is_none() {
                    self.primary_device_id = Some(id.clone());
                }
                let pressed_buttons = self.aggregated_pressed().into_iter().collect();
                let (left_stick, right_stick) = self.aggregated_sticks();
                self.push_event(
                    &mut events,
                    PlayGamepadEvent {
                        kind: PlayGamepadEventKind::DeviceConnected,
                        device_id: id,
                        device_name: name,
                        family,
                        button: None,
                        pressed_buttons,
                        left_stick,
                        right_stick,
                        lookup_held: self.lookup_held,
                        timestamp_ms: now_ms,
                    },
                );
            }
            RawGamepadUpdate::Disconnected(id) => {
                if let Some(removed) = self.devices.remove(&id) {
                    if self.primary_device_id.as_deref() == Some(id.as_str()) {
                        self.primary_device_id = self.devices.keys().next().cloned();
                    }
                    if self
                        .pending_scan
                        .as_ref()
                        .is_some_and(|p| p.device_id == id)
                    {
                        self.pending_scan = None;
                    }
                    self.sync_lookup_hold(now_ms, &mut events);
                    let pressed_buttons = self.aggregated_pressed().into_iter().collect();
                    let (left_stick, right_stick) = self.aggregated_sticks();
                    let family = self.effective_family_for(removed.device.family);
                    self.push_event(
                        &mut events,
                        PlayGamepadEvent {
                            kind: PlayGamepadEventKind::DeviceDisconnected,
                            device_id: removed.device.id,
                            device_name: removed.device.name,
                            family,
                            button: None,
                            pressed_buttons,
                            left_stick,
                            right_stick,
                            lookup_held: self.lookup_held,
                            timestamp_ms: now_ms,
                        },
                    );
                }
            }
            RawGamepadUpdate::State { device_id, state } => {
                let Some(track) = self.devices.get_mut(&device_id) else {
                    return events;
                };
                let prev = track.state.clone();
                track.state = state.clone();
                let device_name = track.device.name.clone();
                let device_family = track.device.family;
                let family = self.effective_family_for(device_family);

                let added: Vec<GamepadButton> =
                    state.buttons.difference(&prev.buttons).copied().collect();
                let removed: Vec<GamepadButton> =
                    prev.buttons.difference(&state.buttons).copied().collect();
                let sticks_moved = prev.left_stick.changed_significantly(state.left_stick)
                    || prev.right_stick.changed_significantly(state.right_stick);

                if !added.is_empty() || !removed.is_empty() || sticks_moved {
                    self.primary_device_id = Some(device_id.clone());
                }

                // Update lookup hold state first so button events carry accurate `lookup_held`.
                self.sync_lookup_hold(now_ms, &mut events);
                let pressed_all = self.aggregated_pressed();
                let pressed_vec: Vec<GamepadButton> = pressed_all.iter().copied().collect();

                for btn in &added {
                    self.push_event(
                        &mut events,
                        PlayGamepadEvent {
                            kind: PlayGamepadEventKind::ButtonDown,
                            device_id: device_id.clone(),
                            device_name: device_name.clone(),
                            family,
                            button: Some(*btn),
                            pressed_buttons: pressed_vec.clone(),
                            left_stick: state.left_stick,
                            right_stick: state.right_stick,
                            lookup_held: self.lookup_held,
                            timestamp_ms: now_ms,
                        },
                    );
                }

                for btn in &removed {
                    self.push_event(
                        &mut events,
                        PlayGamepadEvent {
                            kind: PlayGamepadEventKind::ButtonUp,
                            device_id: device_id.clone(),
                            device_name: device_name.clone(),
                            family,
                            button: Some(*btn),
                            pressed_buttons: pressed_vec.clone(),
                            left_stick: state.left_stick,
                            right_stick: state.right_stick,
                            lookup_held: self.lookup_held,
                            timestamp_ms: now_ms,
                        },
                    );
                }

                if sticks_moved {
                    self.push_event(
                        &mut events,
                        PlayGamepadEvent {
                            kind: PlayGamepadEventKind::StickMove,
                            device_id: device_id.clone(),
                            device_name: device_name.clone(),
                            family,
                            button: None,
                            pressed_buttons: pressed_vec.clone(),
                            left_stick: state.left_stick,
                            right_stick: state.right_stick,
                            lookup_held: self.lookup_held,
                            timestamp_ms: now_ms,
                        },
                    );
                }

                let mut chord_fired_this_update = false;
                if self.config.enabled {
                    // 1. Primary menu chord (order-independent, edge-triggered until released).
                    if !self.config.menu_chord.is_empty() {
                        let all_held = self
                            .config
                            .menu_chord
                            .iter()
                            .all(|b| state.buttons.contains(b));
                        if all_held && self.chord_armed {
                            self.chord_armed = false;
                            chord_fired_this_update = true;
                            let trigger_btn = added
                                .iter()
                                .copied()
                                .find(|b| self.config.menu_chord.contains(b))
                                .or_else(|| self.config.menu_chord.last().copied());
                            self.push_event(
                                &mut events,
                                PlayGamepadEvent {
                                    kind: PlayGamepadEventKind::ChordTriggered,
                                    device_id: device_id.clone(),
                                    device_name: device_name.clone(),
                                    family,
                                    button: trigger_btn,
                                    pressed_buttons: pressed_vec.clone(),
                                    left_stick: state.left_stick,
                                    right_stick: state.right_stick,
                                    lookup_held: self.lookup_held,
                                    timestamp_ms: now_ms,
                                },
                            );
                        } else if !all_held {
                            self.chord_armed = true;
                        }
                    } else {
                        self.chord_armed = true;
                    }

                    // 2. Steam Deck single-button fallback (e.g. R4 back grip).
                    if family == GamepadFamily::SteamDeck {
                        if let Some(deck_btn) = self.config.steam_deck_menu_button {
                            let held = state.buttons.contains(&deck_btn);
                            if held && self.steam_deck_btn_armed && !chord_fired_this_update {
                                self.steam_deck_btn_armed = false;
                                chord_fired_this_update = true;
                                self.push_event(
                                    &mut events,
                                    PlayGamepadEvent {
                                        kind: PlayGamepadEventKind::ChordTriggered,
                                        device_id: device_id.clone(),
                                        device_name: device_name.clone(),
                                        family,
                                        button: Some(deck_btn),
                                        pressed_buttons: pressed_vec.clone(),
                                        left_stick: state.left_stick,
                                        right_stick: state.right_stick,
                                        lookup_held: self.lookup_held,
                                        timestamp_ms: now_ms,
                                    },
                                );
                            } else if !held {
                                self.steam_deck_btn_armed = true;
                            }
                        } else {
                            self.steam_deck_btn_armed = true;
                        }
                    }

                    // 3. Scan-after-button-press scheduling (debounced).
                    if chord_fired_this_update {
                        self.pending_scan = None;
                    } else if self.config.scan_after_button_press {
                        if let Some(trigger_btn) = self.config.scan_trigger_button {
                            if added.contains(&trigger_btn) {
                                let due_ms = now_ms
                                    .saturating_add(i64::from(self.config.scan_after_delay_ms));
                                self.pending_scan = Some(PendingScan {
                                    device_id: device_id.clone(),
                                    device_name: device_name.clone(),
                                    family,
                                    button: trigger_btn,
                                    due_ms,
                                });
                            }
                        }
                    }
                }
            }
        }

        events.extend(self.tick(now_ms));
        events
    }

    /// Advances time-based triggers (debounced `scan_after_press`).
    pub fn tick(&mut self, now_ms: i64) -> Vec<PlayGamepadEvent> {
        let mut events = Vec::new();
        if !self.config.enabled || !self.config.scan_after_button_press {
            self.pending_scan = None;
            return events;
        }
        let is_due = self
            .pending_scan
            .as_ref()
            .is_some_and(|pending| now_ms >= pending.due_ms);
        if is_due {
            if let Some(pending) = self.pending_scan.take() {
                let pressed_buttons = self.aggregated_pressed().into_iter().collect();
                let (left_stick, right_stick) = self.aggregated_sticks();
                self.push_event(
                    &mut events,
                    PlayGamepadEvent {
                        kind: PlayGamepadEventKind::ScanAfterPress,
                        device_id: pending.device_id,
                        device_name: pending.device_name,
                        family: pending.family,
                        button: Some(pending.button),
                        pressed_buttons,
                        left_stick,
                        right_stick,
                        lookup_held: self.lookup_held,
                        timestamp_ms: now_ms,
                    },
                );
            }
        }
        events
    }
}

fn create_platform_backend() -> Box<dyn GamepadBackend> {
    #[cfg(target_os = "linux")]
    {
        Box::new(linux::LinuxGamepadBackend::new())
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsGamepadBackend::new())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Box::new(unsupported::UnsupportedGamepadBackend::new())
    }
}

pub type LookupHoldCallback = Arc<dyn Fn(bool) + Send + Sync>;

struct GamepadShared {
    processor: Mutex<GamepadInputProcessor>,
    supported: bool,
    running: AtomicBool,
    stop_flag: AtomicBool,
    event_tx: broadcast::Sender<PlayGamepadEvent>,
    lookup_hold_cb: Mutex<Option<LookupHoldCallback>>,
}

/// Thread-safe coordinator owning the background gamepad reader thread and
/// event broadcast stream (`kyaru://play-gamepad-event`).
pub struct GamepadManager {
    shared: Arc<GamepadShared>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl GamepadManager {
    pub fn new(initial_config: PlayGamepadConfig) -> Self {
        let supported = cfg!(any(target_os = "linux", target_os = "windows"));
        let (event_tx, _) = broadcast::channel(128);
        Self {
            shared: Arc::new(GamepadShared {
                processor: Mutex::new(GamepadInputProcessor::new(initial_config)),
                supported,
                running: AtomicBool::new(false),
                stop_flag: AtomicBool::new(false),
                event_tx,
                lookup_hold_cb: Mutex::new(None),
            }),
            worker: Mutex::new(None),
        }
    }

    pub fn set_lookup_hold_callback(&self, cb: LookupHoldCallback) {
        let mut guard = self
            .shared
            .lookup_hold_cb
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(cb);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<PlayGamepadEvent> {
        self.shared.event_tx.subscribe()
    }

    pub fn status(&self) -> PlayGamepadStatus {
        let proc_guard = self
            .shared
            .processor
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        proc_guard.status(
            self.shared.supported,
            self.shared.running.load(Ordering::Relaxed),
        )
    }

    pub fn update_config(&self, config: PlayGamepadConfig) {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let events = {
            let mut proc_guard = self
                .shared
                .processor
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            proc_guard.set_config(config, now_ms)
        };
        Self::dispatch_events(&self.shared, events);
    }

    /// Starts the background native polling thread if not already running.
    pub fn start(&self) {
        let mut guard = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return;
        }
        self.shared.stop_flag.store(false, Ordering::SeqCst);
        let shared = Arc::clone(&self.shared);
        if !shared.supported {
            shared.running.store(false, Ordering::SeqCst);
            return;
        }
        shared.running.store(true, Ordering::SeqCst);
        let handle = thread::Builder::new()
            .name("kyaru-gamepad".to_string())
            .spawn(move || {
                let mut backend = create_platform_backend();
                if !backend.is_supported() {
                    shared.running.store(false, Ordering::SeqCst);
                    return;
                }
                let mut last_activity = Instant::now();
                while !shared.stop_flag.load(Ordering::Relaxed) {
                    let deadzone = {
                        let proc_guard = shared
                            .processor
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        proc_guard.config().deadzone
                    };
                    let updates = backend.poll(deadzone);
                    let now_ms = chrono::Utc::now().timestamp_millis();
                    let (events, has_devices) = {
                        let mut proc_guard = shared
                            .processor
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let mut out = Vec::new();
                        for upd in updates {
                            out.extend(proc_guard.process_update(upd, now_ms));
                        }
                        out.extend(proc_guard.tick(now_ms));
                        let has_devs = !proc_guard.devices.is_empty();
                        (out, has_devs)
                    };
                    if !events.is_empty() {
                        last_activity = Instant::now();
                        Self::dispatch_events(&shared, events);
                    }
                    let sleep_ms = if has_devices || last_activity.elapsed() < Duration::from_secs(2)
                    {
                        8
                    } else {
                        50
                    };
                    thread::sleep(Duration::from_millis(sleep_ms));
                }
                shared.running.store(false, Ordering::SeqCst);
            });
        match handle {
            Ok(h) => *guard = Some(h),
            Err(err) => {
                log::warn!("Failed to spawn gamepad background thread: {err}");
                self.shared.running.store(false, Ordering::SeqCst);
            }
        }
    }

    pub fn stop(&self) {
        self.shared.stop_flag.store(true, Ordering::SeqCst);
        let handle = self
            .worker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = handle {
            let _ = h.join();
        }
        self.shared.running.store(false, Ordering::SeqCst);
    }

    fn dispatch_events(shared: &Arc<GamepadShared>, events: Vec<PlayGamepadEvent>) {
        let cb = shared
            .lookup_hold_cb
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for ev in events {
            if ev.kind == PlayGamepadEventKind::LookupHoldChange {
                if let Some(ref f) = cb {
                    f(ev.lookup_held);
                }
            }
            let _ = shared.event_tx.send(ev);
        }
    }
}

impl Drop for GamepadManager {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_device(id: &str, name: &str, family: GamepadFamily) -> PlayGamepadDevice {
        PlayGamepadDevice {
            id: id.into(),
            name: name.into(),
            vendor_id: match family {
                GamepadFamily::SteamDeck => 0x28de,
                GamepadFamily::Playstation => 0x054c,
                GamepadFamily::Nintendo => 0x057e,
                GamepadFamily::Xbox => 0x045e,
            },
            product_id: match family {
                GamepadFamily::SteamDeck => 0x1205,
                GamepadFamily::Playstation => 0x0ce6,
                GamepadFamily::Nintendo => 0x2009,
                GamepadFamily::Xbox => 0x02ea,
            },
            family,
            backend: "test".into(),
            connected: true,
        }
    }

    fn state_with(buttons: &[GamepadButton]) -> ParsedGamepadState {
        ParsedGamepadState {
            buttons: buttons.iter().copied().collect(),
            left_stick: StickAxis::default(),
            right_stick: StickAxis::default(),
        }
    }

    #[test]
    fn detects_controller_families_and_resolves_glyphs() {
        let cases: &[(u16, u16, &str, GamepadFamily)] = &[
            (0x28de, 0x1205, "Valve Software Steam Deck Controller", GamepadFamily::SteamDeck),
            (0x28de, 0x11ff, "Steam Virtual Gamepad", GamepadFamily::SteamDeck),
            (0x0000, 0x0000, "Neptune Handheld", GamepadFamily::SteamDeck),
            (0x054c, 0x0ce6, "DualSense Wireless Controller", GamepadFamily::Playstation),
            (0x054c, 0x09cc, "Wireless Controller", GamepadFamily::Playstation),
            (0x0000, 0x0000, "PS5 Controller", GamepadFamily::Playstation),
            (0x057e, 0x2009, "Pro Controller", GamepadFamily::Nintendo),
            (0x0000, 0x0000, "Nintendo Switch Joy-Con (L/R)", GamepadFamily::Nintendo),
            (0x045e, 0x02ea, "Microsoft X-Box One S pad", GamepadFamily::Xbox),
            (0x1234, 0x5678, "Generic Gamepad", GamepadFamily::Xbox),
        ];
        for &(vid, pid, name, expected) in cases {
            assert_eq!(
                detect_gamepad_family(vid, pid, name),
                expected,
                "family mismatch for ({vid:#06x}, {pid:#06x}, {name:?})"
            );
        }

        let xbox = GamepadGlyphSet::for_family(GamepadFamily::Xbox);
        assert_eq!(xbox.label_for(GamepadButton::A), "A");
        assert_eq!(xbox.label_for(GamepadButton::Lb), "LB");
        assert_eq!(xbox.label_for(GamepadButton::View), "View");

        let ps = GamepadGlyphSet::for_family(GamepadFamily::Playstation);
        assert_eq!(ps.label_for(GamepadButton::A), "✕");
        assert_eq!(ps.label_for(GamepadButton::B), "○");
        assert_eq!(ps.label_for(GamepadButton::X), "□");
        assert_eq!(ps.label_for(GamepadButton::Y), "△");
        assert_eq!(ps.label_for(GamepadButton::Lb), "L1");
        assert_eq!(ps.label_for(GamepadButton::View), "Create");
        assert_eq!(ps.label_for(GamepadButton::Menu), "Options");

        let nintendo = GamepadGlyphSet::for_family(GamepadFamily::Nintendo);
        assert_eq!(nintendo.label_for(GamepadButton::A), "B");
        assert_eq!(nintendo.label_for(GamepadButton::B), "A");
        assert_eq!(nintendo.label_for(GamepadButton::X), "Y");
        assert_eq!(nintendo.label_for(GamepadButton::Y), "X");
        assert_eq!(nintendo.label_for(GamepadButton::Lb), "L");
        assert_eq!(nintendo.label_for(GamepadButton::Lt), "ZL");

        let deck = GamepadGlyphSet::for_family(GamepadFamily::SteamDeck);
        assert_eq!(deck.label_for(GamepadButton::L4), "L4");
        assert_eq!(deck.label_for(GamepadButton::R4), "R4");
        assert_eq!(deck.label_for(GamepadButton::Lb), "L1");
    }

    #[test]
    fn chord_detection_is_order_independent_and_does_not_refire_until_released() {
        let mut proc = GamepadInputProcessor::new(PlayGamepadConfig::default());
        let dev = test_device("xbox-0", "Xbox Controller", GamepadFamily::Xbox);
        proc.process_update(RawGamepadUpdate::Connected(dev), 1000);

        // Press RS first, then LS -> fires chord once
        let evs1 = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "xbox-0".into(),
                state: state_with(&[GamepadButton::Rs]),
            },
            1010,
        );
        assert!(!evs1
            .iter()
            .any(|e| e.kind == PlayGamepadEventKind::ChordTriggered));

        let evs2 = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "xbox-0".into(),
                state: state_with(&[GamepadButton::Rs, GamepadButton::Ls]),
            },
            1020,
        );
        assert_eq!(
            evs2.iter()
                .filter(|e| e.kind == PlayGamepadEventKind::ChordTriggered)
                .count(),
            1
        );

        // Holding both + pressing another button must NOT re-fire chord
        let evs3 = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "xbox-0".into(),
                state: state_with(&[GamepadButton::Rs, GamepadButton::Ls, GamepadButton::A]),
            },
            1030,
        );
        assert!(!evs3
            .iter()
            .any(|e| e.kind == PlayGamepadEventKind::ChordTriggered));

        // Release one button, then press both simultaneously -> fires again
        proc.process_update(
            RawGamepadUpdate::State {
                device_id: "xbox-0".into(),
                state: state_with(&[GamepadButton::Ls]),
            },
            1040,
        );
        let evs4 = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "xbox-0".into(),
                state: state_with(&[GamepadButton::Ls, GamepadButton::Rs]),
            },
            1050,
        );
        assert_eq!(
            evs4.iter()
                .filter(|e| e.kind == PlayGamepadEventKind::ChordTriggered)
                .count(),
            1
        );
    }

    #[test]
    fn steam_deck_r4_fallback_fires_chord_and_requires_release() {
        let mut proc = GamepadInputProcessor::new(PlayGamepadConfig::default());
        let deck = test_device("deck-0", "Steam Deck Controller", GamepadFamily::SteamDeck);
        proc.process_update(RawGamepadUpdate::Connected(deck), 2000);

        let evs_down = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "deck-0".into(),
                state: state_with(&[GamepadButton::R4]),
            },
            2010,
        );
        let chord = evs_down
            .iter()
            .find(|e| e.kind == PlayGamepadEventKind::ChordTriggered)
            .expect("R4 should trigger menu chord on Steam Deck");
        assert_eq!(chord.button, Some(GamepadButton::R4));
        assert_eq!(chord.family, GamepadFamily::SteamDeck);

        // Holding R4 while pressing another button does not re-fire
        let evs_hold = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "deck-0".into(),
                state: state_with(&[GamepadButton::R4, GamepadButton::A]),
            },
            2020,
        );
        assert!(!evs_hold
            .iter()
            .any(|e| e.kind == PlayGamepadEventKind::ChordTriggered));

        // Release R4 and press again -> fires once more
        proc.process_update(
            RawGamepadUpdate::State {
                device_id: "deck-0".into(),
                state: state_with(&[]),
            },
            2030,
        );
        let evs_again = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "deck-0".into(),
                state: state_with(&[GamepadButton::R4]),
            },
            2040,
        );
        assert_eq!(
            evs_again
                .iter()
                .filter(|e| e.kind == PlayGamepadEventKind::ChordTriggered)
                .count(),
            1
        );
    }

    #[test]
    fn lookup_gamepad_button_emits_hold_transitions_including_disconnect_release() {
        let cfg = PlayGamepadConfig {
            lookup_gamepad_button: Some(GamepadButton::L4),
            ..Default::default()
        };
        let mut proc = GamepadInputProcessor::new(cfg);
        let deck = test_device("deck-0", "Steam Deck Controller", GamepadFamily::SteamDeck);
        proc.process_update(RawGamepadUpdate::Connected(deck), 3000);

        let down = proc.process_update(
            RawGamepadUpdate::State {
                device_id: "deck-0".into(),
                state: state_with(&[GamepadButton::L4]),
            },
            3010,
        );
        let hold_on = down
            .iter()
            .find(|e| e.kind == PlayGamepadEventKind::LookupHoldChange)
            .expect("pressing L4 should emit LookupHoldChange(true)");
        assert!(hold_on.lookup_held);
        assert!(proc.lookup_held());

        // Disconnect while held must release lookup_held cleanly
        let disc = proc.process_update(RawGamepadUpdate::Disconnected("deck-0".into()), 3050);
        let hold_off = disc
            .iter()
            .find(|e| e.kind == PlayGamepadEventKind::LookupHoldChange)
            .expect("disconnect while held should emit LookupHoldChange(false)");
        assert!(!hold_off.lookup_held);
        assert!(!proc.lookup_held());
    }

    #[test]
    fn scan_after_button_press_debounces_rapid_presses_and_fires_after_delay() {
        let cfg = PlayGamepadConfig {
            scan_after_button_press: true,
            scan_trigger_button: Some(GamepadButton::A),
            scan_after_delay_ms: 300,
            ..Default::default()
        };
        let mut proc = GamepadInputProcessor::new(cfg);
        proc.process_update(
            RawGamepadUpdate::Connected(test_device("pad-0", "Xbox", GamepadFamily::Xbox)),
            1000,
        );

        // Press A at t=1100 -> due at 1400
        proc.process_update(
            RawGamepadUpdate::State {
                device_id: "pad-0".into(),
                state: state_with(&[GamepadButton::A]),
            },
            1100,
        );
        proc.process_update(
            RawGamepadUpdate::State {
                device_id: "pad-0".into(),
                state: state_with(&[]),
            },
            1150,
        );

        // Not due yet at t=1250; press A again -> resets deadline to 1550
        assert!(proc.tick(1250).is_empty());
        proc.process_update(
            RawGamepadUpdate::State {
                device_id: "pad-0".into(),
                state: state_with(&[GamepadButton::A]),
            },
            1250,
        );
        // Must NOT fire at original deadline 1400
        assert!(proc.tick(1450).is_empty());

        // Fires once at 1550
        let due = proc.tick(1550);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].kind, PlayGamepadEventKind::ScanAfterPress);
        assert_eq!(due[0].button, Some(GamepadButton::A));

        // Does not fire again on subsequent ticks
        assert!(proc.tick(1900).is_empty());
    }

    #[test]
    fn parses_dualsense_usb_and_bluetooth_hid_reports_including_touchpad_click() {
        // USB report 0x01 (64 bytes): Cross (A), R1 (RB), Options (Menu), Touchpad click, D-pad Up-Right, LX full right
        let mut usb = [0u8; 64];
        usb[0] = 0x01;
        usb[1] = 255; // LX right (+1.0)
        usb[2] = 0; // LY up (-1.0)
        usb[3] = 128; // RX center
        usb[4] = 128; // RY center
        usb[5] = 200; // L2 analog pressed -> Lt
        usb[6] = 0;
        usb[8] = 0x01 | 0x20; // NE hat (Up+Right) + Cross (A)
        usb[9] = 0x02 | 0x20; // R1 (RB) + Options (Menu)
        usb[10] = 0x02; // Touchpad click

        let parsed_usb = parse_dualsense_hid_report(&usb, 0.22).expect("valid USB report");
        assert!(parsed_usb.buttons.contains(&GamepadButton::A));
        assert!(parsed_usb.buttons.contains(&GamepadButton::Rb));
        assert!(parsed_usb.buttons.contains(&GamepadButton::Lt));
        assert!(parsed_usb.buttons.contains(&GamepadButton::Menu));
        assert!(parsed_usb.buttons.contains(&GamepadButton::Touchpad));
        assert!(parsed_usb.buttons.contains(&GamepadButton::DpadUp));
        assert!(parsed_usb.buttons.contains(&GamepadButton::DpadRight));
        assert!(parsed_usb.left_stick.x > 0.5);
        assert!(parsed_usb.left_stick.y < -0.5);
        assert_eq!(parsed_usb.right_stick, StickAxis { x: 0.0, y: 0.0 });

        // Bluetooth enhanced report 0x31 (78 bytes): Square (X), L3+R3, Touchpad click
        let mut bt = [0u8; 78];
        bt[0] = 0x31;
        bt[2] = 128;
        bt[3] = 128;
        bt[4] = 128;
        bt[5] = 255; // RY down (+1.0)
        bt[9] = 0x08 | 0x10; // Neutral hat (8) + Square (X)
        bt[10] = 0x40 | 0x80; // L3 (LS) + R3 (RS)
        bt[11] = 0x02; // Touchpad click

        let parsed_bt = parse_dualsense_hid_report(&bt, 0.22).expect("valid BT report");
        assert!(parsed_bt.buttons.contains(&GamepadButton::X));
        assert!(parsed_bt.buttons.contains(&GamepadButton::Ls));
        assert!(parsed_bt.buttons.contains(&GamepadButton::Rs));
        assert!(parsed_bt.buttons.contains(&GamepadButton::Touchpad));
        assert!(parsed_bt.right_stick.y > 0.9);
    }

    #[test]
    fn parses_steam_deck_hid_report_back_grips_and_sticks() {
        let mut rep = [0u8; 64];
        rep[0] = 0x01;
        rep[1] = 0x00;
        rep[2] = 0x09;
        rep[3] = 0x40;
        let low: u32 = (1 << 7) | (1 << 15) | (1 << 16); // A, L5, R5
        let high: u32 = (1 << 9) | (1 << 10); // L4, R4
        rep[8..12].copy_from_slice(&low.to_le_bytes());
        rep[12..16].copy_from_slice(&high.to_le_bytes());
        // LY positive-up (+32767) -> screen-space -1.0
        rep[50..52].copy_from_slice(&32767i16.to_le_bytes());

        let parsed = parse_steam_deck_hid_report(&rep, 0.22).expect("valid Steam Deck report");
        assert!(parsed.buttons.contains(&GamepadButton::A));
        assert!(parsed.buttons.contains(&GamepadButton::L4));
        assert!(parsed.buttons.contains(&GamepadButton::R4));
        assert!(parsed.buttons.contains(&GamepadButton::L5));
        assert!(parsed.buttons.contains(&GamepadButton::R5));
        assert!(parsed.left_stick.y < -0.9);
    }

    #[test]
    fn gamepad_and_radial_configs_clamp_dedup_and_deserialize_defaults() {
        let raw_gamepad = serde_json::json!({
            "enabled": true,
            "menuChord": ["ls", "rs", "ls"],
            "scanAfterDelayMs": 99999,
            "deadzone": 0.95
        });
        let gp: PlayGamepadConfig = serde_json::from_value(raw_gamepad).unwrap();
        assert_eq!(gp.menu_chord, vec![GamepadButton::Ls, GamepadButton::Rs]);
        assert_eq!(gp.scan_after_delay_ms, 3000);
        assert!((gp.deadzone - 0.6).abs() < 1e-6);
        assert_eq!(gp.steam_deck_menu_button, Some(GamepadButton::R4));
        assert_eq!(gp.keyboard_fallback, "Shift+F9");

        let raw_radial = serde_json::json!({
            "slots": [
                "scan", "scan", "read_along", "auto_ocr", "text_hooker",
                "recent_text", "mine_latest", "pause_game", "show_kyaru", "settings"
            ],
            "baseColor": "   ",
            "accentColor": " #38bdf8 ",
            "opacity": 0.05
        });
        let rm: RadialMenuConfig = serde_json::from_value(raw_radial).unwrap();
        assert_eq!(rm.slots.len(), MAX_RADIAL_SLOTS);
        assert_eq!(rm.base_color, "#18181b");
        assert_eq!(rm.accent_color, "#38bdf8");
        assert!((rm.opacity - 0.2).abs() < 1e-6);

        let pause_radial_json = serde_json::json!({
            "slots": ["pause_game", "pause_and_scan", "pause_and_read_along", "pause_and_scan"],
            "shortcuts": {
                "pause_game": "Shift+P",
                "pause_and_scan": "Shift+F11",
                "pause_and_read_along": "Shift+L",
                "scan": "   "
            }
        });
        let mut pause_rm: RadialMenuConfig = serde_json::from_value(pause_radial_json).unwrap();
        pause_rm.normalize();
        assert_eq!(
            pause_rm.slots,
            vec![
                RadialSlotId::PauseGame,
                RadialSlotId::PauseAndScan,
                RadialSlotId::PauseAndReadAlong,
            ]
        );
        assert_eq!(
            pause_rm.shortcuts.get(&RadialSlotId::PauseGame).map(String::as_str),
            Some("Shift+P")
        );
        assert_eq!(
            pause_rm.shortcuts.get(&RadialSlotId::PauseAndScan).map(String::as_str),
            Some("Shift+F11")
        );
        assert_eq!(
            pause_rm
                .shortcuts
                .get(&RadialSlotId::PauseAndReadAlong)
                .map(String::as_str),
            Some("Shift+L")
        );
        assert!(!pause_rm.shortcuts.contains_key(&RadialSlotId::Scan));
        let roundtrip = serde_json::to_value(&pause_rm).unwrap();
        assert_eq!(
            roundtrip["slots"],
            serde_json::json!(["pause_game", "pause_and_scan", "pause_and_read_along"])
        );
    }

    #[test]
    fn gamepad_manager_runs_gracefully_in_headless_environment() {
        let mgr = GamepadManager::new(PlayGamepadConfig::default());
        mgr.start();
        let st = mgr.status();
        #[cfg(any(target_os = "linux", target_os = "windows"))]
        {
            assert!(st.supported);
            assert!(st.running);
        }
        mgr.stop();
        assert!(!mgr.status().running);
    }
}
