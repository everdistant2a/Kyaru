//! Linux native background gamepad backend (`/dev/input/event*` `evdev` +
//! `/dev/hidraw*` fallback).
//!
//! Reads gamepads directly from Linux input devices so chords, lookup hold
//! gating, and scan-after-press work in the background while a game has focus
//! (including Steam Deck / Gamescope).
//!
//! Gracefully handles headless or sandboxed environments where `/dev/input` or
//! `/dev/hidraw` is missing or unreadable (`EACCES`), never panicking.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::RawFd;
use std::path::Path;
use std::time::{Duration, Instant};

use super::{
    detect_gamepad_family, parse_dualsense_hid_report, parse_steam_deck_hid_report,
    GamepadBackend, GamepadButton, GamepadFamily, ParsedGamepadState, PlayGamepadDevice,
    RawGamepadUpdate, StickAxis,
};

const EV_KEY: u16 = 0x01;
const EV_ABS: u16 = 0x03;

const BTN_LEFT: u16 = 0x110;
const BTN_TRIGGER: u16 = 0x120;
const BTN_SOUTH: u16 = 0x130;
const BTN_EAST: u16 = 0x131;
const BTN_NORTH: u16 = 0x133;
const BTN_WEST: u16 = 0x134;
const BTN_TL: u16 = 0x136;
const BTN_TR: u16 = 0x137;
const BTN_TL2: u16 = 0x138;
const BTN_TR2: u16 = 0x139;
const BTN_SELECT: u16 = 0x13a;
const BTN_START: u16 = 0x13b;
const BTN_THUMBL: u16 = 0x13d;
const BTN_THUMBR: u16 = 0x13e;
const BTN_DPAD_UP: u16 = 0x220;
const BTN_DPAD_DOWN: u16 = 0x221;
const BTN_DPAD_LEFT: u16 = 0x222;
const BTN_DPAD_RIGHT: u16 = 0x223;
const BTN_TRIGGER_HAPPY1: u16 = 0x2c0;
const BTN_TRIGGER_HAPPY2: u16 = 0x2c1;
const BTN_TRIGGER_HAPPY3: u16 = 0x2c2;
const BTN_TRIGGER_HAPPY4: u16 = 0x2c3;

const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;
const ABS_Z: u16 = 0x02;
const ABS_RX: u16 = 0x03;
const ABS_RY: u16 = 0x04;
const ABS_RZ: u16 = 0x05;
const ABS_HAT0X: u16 = 0x10;
const ABS_HAT0Y: u16 = 0x11;

const VID_VALVE: u16 = 0x28de;
const VID_SONY: u16 = 0x054c;

const IOC_READ: u32 = 2;

const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> libc::Ioctl {
    (((dir & 0x3) << 30) | (((size as u32) & 0x3fff) << 16) | ((ty as u32) << 8) | (nr as u32))
        as libc::Ioctl
}

const fn eviocgid() -> libc::Ioctl {
    ioc(IOC_READ, b'E', 0x02, std::mem::size_of::<InputId>())
}

const fn eviocgname(len: usize) -> libc::Ioctl {
    ioc(IOC_READ, b'E', 0x06, len)
}

const fn eviocgkey(len: usize) -> libc::Ioctl {
    ioc(IOC_READ, b'E', 0x18, len)
}

const fn eviocgbit(ev: u8, len: usize) -> libc::Ioctl {
    ioc(IOC_READ, b'E', 0x20 + ev, len)
}

const fn eviocgabs(abs: u8) -> libc::Ioctl {
    ioc(IOC_READ, b'E', 0x40 + abs, std::mem::size_of::<InputAbsInfo>())
}

const fn hidiocgrawinfo() -> libc::Ioctl {
    ioc(IOC_READ, b'H', 0x03, std::mem::size_of::<HidrawDevinfo>())
}

const fn hidiocgrawname(len: usize) -> libc::Ioctl {
    ioc(IOC_READ, b'H', 0x04, len)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct InputId {
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct InputAbsInfo {
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct HidrawDevinfo {
    bustype: u32,
    vendor: i16,
    product: i16,
}

#[derive(Debug, Clone, Copy)]
struct AxisBounds {
    min: i32,
    max: i32,
    value: i32,
}

impl AxisBounds {
    fn normalize_signed(self) -> f32 {
        let span = f64::from(self.max) - f64::from(self.min);
        if span <= 0.0 {
            return 0.0;
        }
        let ratio = (f64::from(self.value) - f64::from(self.min)) / span;
        ((ratio * 2.0) - 1.0).clamp(-1.0, 1.0) as f32
    }

    fn normalize_trigger(self) -> f32 {
        let span = f64::from(self.max) - f64::from(self.min);
        if span <= 0.0 {
            return 0.0;
        }
        ((f64::from(self.value) - f64::from(self.min)) / span).clamp(0.0, 1.0) as f32
    }
}

fn bit_is_set(bytes: &[u8], bit: usize) -> bool {
    let idx = bit / 8;
    let mask = 1u8 << (bit % 8);
    bytes.get(idx).is_some_and(|b| (b & mask) != 0)
}

fn c_buf_to_string(buf: &[u8]) -> String {
    let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..len]).trim().to_string()
}

fn open_nonblocking_ro(path: &Path) -> Option<RawFd> {
    let cpath = CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        None
    } else {
        Some(fd)
    }
}

fn map_evdev_key(code: u16, family: GamepadFamily) -> Option<GamepadButton> {
    match code {
        BTN_SOUTH => Some(GamepadButton::A),
        BTN_EAST => Some(GamepadButton::B),
        // Linux xpad/xone drivers emit BTN_X (0x133) for Xbox X (west) and BTN_Y (0x134) for Xbox Y (north),
        // whereas hid-playstation, hid-nintendo, and hid-steam follow kernel positional BTN_NORTH (0x133 = top)
        // and BTN_WEST (0x134 = left).
        BTN_NORTH => Some(if family == GamepadFamily::Xbox {
            GamepadButton::X
        } else {
            GamepadButton::Y
        }),
        BTN_WEST => Some(if family == GamepadFamily::Xbox {
            GamepadButton::Y
        } else {
            GamepadButton::X
        }),
        BTN_TL => Some(GamepadButton::Lb),
        BTN_TR => Some(GamepadButton::Rb),
        BTN_TL2 => Some(GamepadButton::Lt),
        BTN_TR2 => Some(GamepadButton::Rt),
        BTN_SELECT => Some(GamepadButton::View),
        BTN_START => Some(GamepadButton::Menu),
        BTN_THUMBL => Some(GamepadButton::Ls),
        BTN_THUMBR => Some(GamepadButton::Rs),
        BTN_DPAD_UP => Some(GamepadButton::DpadUp),
        BTN_DPAD_DOWN => Some(GamepadButton::DpadDown),
        BTN_DPAD_LEFT => Some(GamepadButton::DpadLeft),
        BTN_DPAD_RIGHT => Some(GamepadButton::DpadRight),
        BTN_TRIGGER_HAPPY1 => Some(GamepadButton::L4),
        BTN_TRIGGER_HAPPY2 => Some(GamepadButton::R4),
        BTN_TRIGGER_HAPPY3 => Some(GamepadButton::L5),
        BTN_TRIGGER_HAPPY4 => Some(GamepadButton::R5),
        _ => None,
    }
}

struct EvdevDevice {
    fd: RawFd,
    device: PlayGamepadDevice,
    digital_buttons: BTreeSet<GamepadButton>,
    axes: BTreeMap<u16, AxisBounds>,
    has_abs_rx: bool,
    has_abs_ry: bool,
    hat_x: i32,
    hat_y: i32,
    touchpad_clicked: bool,
    last_state: ParsedGamepadState,
}

impl Drop for EvdevDevice {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.fd);
        }
    }
}

impl EvdevDevice {
    fn build_state(&self, deadzone: f32) -> ParsedGamepadState {
        let mut buttons = self.digital_buttons.clone();

        if self.hat_x < 0 {
            buttons.insert(GamepadButton::DpadLeft);
        } else if self.hat_x > 0 {
            buttons.insert(GamepadButton::DpadRight);
        }
        if self.hat_y < 0 {
            buttons.insert(GamepadButton::DpadUp);
        } else if self.hat_y > 0 {
            buttons.insert(GamepadButton::DpadDown);
        }

        if let Some(lt) = self.axes.get(&ABS_Z) {
            // Some controllers map right-stick X to ABS_Z when ABS_RX is missing; only treat as trigger if RX exists.
            if self.has_abs_rx && lt.normalize_trigger() > 0.45 {
                buttons.insert(GamepadButton::Lt);
            }
        }
        if let Some(rt) = self.axes.get(&ABS_RZ) {
            if self.has_abs_ry && rt.normalize_trigger() > 0.45 {
                buttons.insert(GamepadButton::Rt);
            }
        }

        if self.touchpad_clicked {
            buttons.insert(GamepadButton::Touchpad);
        }

        let lx = self
            .axes
            .get(&ABS_X)
            .map(|a| a.normalize_signed())
            .unwrap_or(0.0);
        let ly = self
            .axes
            .get(&ABS_Y)
            .map(|a| a.normalize_signed())
            .unwrap_or(0.0);
        let rx_axis = if self.has_abs_rx { ABS_RX } else { ABS_Z };
        let ry_axis = if self.has_abs_ry { ABS_RY } else { ABS_RZ };
        let rx = self
            .axes
            .get(&rx_axis)
            .map(|a| a.normalize_signed())
            .unwrap_or(0.0);
        let ry = self
            .axes
            .get(&ry_axis)
            .map(|a| a.normalize_signed())
            .unwrap_or(0.0);

        ParsedGamepadState {
            buttons,
            left_stick: StickAxis::apply_deadzone(lx, ly, deadzone),
            right_stick: StickAxis::apply_deadzone(rx, ry, deadzone),
        }
    }
}

struct SonyTouchpadNode {
    fd: RawFd,
    product_id: u16,
    clicked: bool,
}

impl Drop for SonyTouchpadNode {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.fd);
        }
    }
}

enum HidrawKind {
    DualSense,
    SteamDeck,
}

struct HidrawDevice {
    fd: RawFd,
    kind: HidrawKind,
    device: PlayGamepadDevice,
    last_state: ParsedGamepadState,
}

impl Drop for HidrawDevice {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.fd);
        }
    }
}

pub struct LinuxGamepadBackend {
    evdev_devices: BTreeMap<String, EvdevDevice>,
    sony_touchpads: BTreeMap<String, SonyTouchpadNode>,
    hidraw_devices: BTreeMap<String, HidrawDevice>,
    last_scan: Instant,
}

impl Default for LinuxGamepadBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxGamepadBackend {
    pub fn new() -> Self {
        Self {
            evdev_devices: BTreeMap::new(),
            sony_touchpads: BTreeMap::new(),
            hidraw_devices: BTreeMap::new(),
            last_scan: Instant::now() - Duration::from_secs(10),
        }
    }

    fn probe_evdev_path(&self, path: &Path) -> Option<EvdevProbe> {
        let fd = open_nonblocking_ro(path)?;
        let mut id = InputId::default();
        if unsafe { libc::ioctl(fd, eviocgid(), &mut id) } < 0 {
            unsafe { libc::close(fd) };
            return None;
        }

        let mut name_buf = [0u8; 256];
        let name = if unsafe { libc::ioctl(fd, eviocgname(name_buf.len()), name_buf.as_mut_ptr()) }
            >= 0
        {
            c_buf_to_string(&name_buf)
        } else {
            format!("Gamepad {:04x}:{:04x}", id.vendor, id.product)
        };

        let mut ev_bits = [0u8; 8];
        if unsafe { libc::ioctl(fd, eviocgbit(0, ev_bits.len()), ev_bits.as_mut_ptr()) } < 0 {
            unsafe { libc::close(fd) };
            return None;
        }
        if !bit_is_set(&ev_bits, usize::from(EV_KEY)) {
            unsafe { libc::close(fd) };
            return None;
        }

        // KEY_MAX is 0x2ff (768 bits = 96 bytes).
        let mut key_bits = [0u8; 96];
        if unsafe { libc::ioctl(fd, eviocgbit(EV_KEY as u8, key_bits.len()), key_bits.as_mut_ptr()) }
            < 0
        {
            unsafe { libc::close(fd) };
            return None;
        }

        let lower = name.to_ascii_lowercase();
        // Sony DualSense / DualShock touchpad exposes a separate evdev node with BTN_LEFT.
        if id.vendor == VID_SONY
            && lower.contains("touchpad")
            && bit_is_set(&key_bits, usize::from(BTN_LEFT))
        {
            return Some(EvdevProbe::SonyTouchpad(SonyTouchpadNode {
                fd,
                product_id: id.product,
                clicked: false,
            }));
        }

        let is_gamepad = bit_is_set(&key_bits, usize::from(BTN_SOUTH))
            || bit_is_set(&key_bits, usize::from(BTN_TRIGGER))
            || bit_is_set(&key_bits, usize::from(BTN_TRIGGER_HAPPY1));
        if !is_gamepad {
            unsafe { libc::close(fd) };
            return None;
        }

        let family = detect_gamepad_family(id.vendor, id.product, &name);
        let mut axes = BTreeMap::new();
        let mut has_abs_rx = false;
        let mut has_abs_ry = false;

        if bit_is_set(&ev_bits, usize::from(EV_ABS)) {
            let mut abs_bits = [0u8; 8];
            if unsafe {
                libc::ioctl(fd, eviocgbit(EV_ABS as u8, abs_bits.len()), abs_bits.as_mut_ptr())
            } >= 0
            {
                has_abs_rx = bit_is_set(&abs_bits, usize::from(ABS_RX));
                has_abs_ry = bit_is_set(&abs_bits, usize::from(ABS_RY));
                for axis in [
                    ABS_X, ABS_Y, ABS_Z, ABS_RX, ABS_RY, ABS_RZ, ABS_HAT0X, ABS_HAT0Y,
                ] {
                    if bit_is_set(&abs_bits, usize::from(axis)) {
                        let mut info = InputAbsInfo::default();
                        if unsafe { libc::ioctl(fd, eviocgabs(axis as u8), &mut info) } >= 0 {
                            axes.insert(
                                axis,
                                AxisBounds {
                                    min: info.minimum,
                                    max: info.maximum,
                                    value: info.value,
                                },
                            );
                        }
                    }
                }
            }
        }

        let mut digital_buttons = BTreeSet::new();
        let mut key_state = [0u8; 96];
        if unsafe { libc::ioctl(fd, eviocgkey(key_state.len()), key_state.as_mut_ptr()) } >= 0 {
            for code in [
                BTN_SOUTH,
                BTN_EAST,
                BTN_NORTH,
                BTN_WEST,
                BTN_TL,
                BTN_TR,
                BTN_TL2,
                BTN_TR2,
                BTN_SELECT,
                BTN_START,
                BTN_THUMBL,
                BTN_THUMBR,
                BTN_DPAD_UP,
                BTN_DPAD_DOWN,
                BTN_DPAD_LEFT,
                BTN_DPAD_RIGHT,
                BTN_TRIGGER_HAPPY1,
                BTN_TRIGGER_HAPPY2,
                BTN_TRIGGER_HAPPY3,
                BTN_TRIGGER_HAPPY4,
            ] {
                if bit_is_set(&key_state, usize::from(code)) {
                    if let Some(btn) = map_evdev_key(code, family) {
                        digital_buttons.insert(btn);
                    }
                }
            }
        }

        let hat_x = axes.get(&ABS_HAT0X).map(|a| a.value).unwrap_or(0);
        let hat_y = axes.get(&ABS_HAT0Y).map(|a| a.value).unwrap_or(0);
        let device_id = format!("evdev:{}", path.display());
        let device = PlayGamepadDevice {
            id: device_id,
            name,
            vendor_id: id.vendor,
            product_id: id.product,
            family,
            backend: "evdev".to_string(),
            connected: true,
        };

        Some(EvdevProbe::Gamepad(EvdevDevice {
            fd,
            device,
            digital_buttons,
            axes,
            has_abs_rx,
            has_abs_ry,
            hat_x,
            hat_y,
            touchpad_clicked: false,
            last_state: ParsedGamepadState::default(),
        }))
    }

    fn scan_devices(&mut self, updates: &mut Vec<RawGamepadUpdate>) {
        // 1. Scan /dev/input/event*
        if let Ok(entries) = fs::read_dir("/dev/input") {
            let mut seen_paths = HashSet::new();
            for entry in entries.flatten() {
                let fname = entry.file_name();
                let Some(s) = fname.to_str() else {
                    continue;
                };
                if !s.starts_with("event") {
                    continue;
                }
                let path = entry.path();
                let key = path.to_string_lossy().to_string();
                seen_paths.insert(key.clone());
                if self.evdev_devices.contains_key(&key) || self.sony_touchpads.contains_key(&key) {
                    continue;
                }
                if let Some(probe) = self.probe_evdev_path(&path) {
                    match probe {
                        EvdevProbe::Gamepad(dev) => {
                            updates.push(RawGamepadUpdate::Connected(dev.device.clone()));
                            self.evdev_devices.insert(key, dev);
                        }
                        EvdevProbe::SonyTouchpad(tp) => {
                            self.sony_touchpads.insert(key, tp);
                        }
                    }
                }
            }
            let stale_evdev: Vec<String> = self
                .evdev_devices
                .keys()
                .filter(|k| !seen_paths.contains(*k))
                .cloned()
                .collect();
            for key in stale_evdev {
                if let Some(dev) = self.evdev_devices.remove(&key) {
                    updates.push(RawGamepadUpdate::Disconnected(dev.device.id.clone()));
                }
            }
            self.sony_touchpads.retain(|k, _| seen_paths.contains(k));
        }

        // 2. Scan /dev/hidraw* for Sony DualSense / Valve Steam Deck when not already covered by evdev.
        let evdev_vid_pids: HashSet<(u16, u16)> = self
            .evdev_devices
            .values()
            .map(|d| (d.device.vendor_id, d.device.product_id))
            .collect();

        if let Ok(entries) = fs::read_dir("/dev") {
            let mut seen_hidraw = HashSet::new();
            for entry in entries.flatten() {
                let fname = entry.file_name();
                let Some(s) = fname.to_str() else {
                    continue;
                };
                if !s.starts_with("hidraw") {
                    continue;
                }
                let path = entry.path();
                let key = path.to_string_lossy().to_string();
                seen_hidraw.insert(key.clone());
                if self.hidraw_devices.contains_key(&key) {
                    continue;
                }
                let Some(fd) = open_nonblocking_ro(&path) else {
                    continue;
                };
                let mut info = HidrawDevinfo::default();
                if unsafe { libc::ioctl(fd, hidiocgrawinfo(), &mut info) } < 0 {
                    unsafe { libc::close(fd) };
                    continue;
                }
                let vid = info.vendor as u16;
                let pid = info.product as u16;

                let kind = if vid == VID_SONY && matches!(pid, 0x0ce6 | 0x0df2) {
                    Some(HidrawKind::DualSense)
                } else if vid == VID_VALVE && matches!(pid, 0x1205 | 0x1206) {
                    Some(HidrawKind::SteamDeck)
                } else {
                    None
                };

                let Some(kind) = kind else {
                    unsafe { libc::close(fd) };
                    continue;
                };

                if evdev_vid_pids.contains(&(vid, pid)) {
                    unsafe { libc::close(fd) };
                    continue;
                }

                let mut name_buf = [0u8; 256];
                let name = if unsafe {
                    libc::ioctl(fd, hidiocgrawname(name_buf.len()), name_buf.as_mut_ptr())
                } >= 0
                {
                    c_buf_to_string(&name_buf)
                } else {
                    match kind {
                        HidrawKind::DualSense => "DualSense Wireless Controller".to_string(),
                        HidrawKind::SteamDeck => "Steam Deck Controller".to_string(),
                    }
                };
                let family = detect_gamepad_family(vid, pid, &name);
                let device = PlayGamepadDevice {
                    id: format!("hidraw:{}", path.display()),
                    name,
                    vendor_id: vid,
                    product_id: pid,
                    family,
                    backend: "hidraw".to_string(),
                    connected: true,
                };
                updates.push(RawGamepadUpdate::Connected(device.clone()));
                self.hidraw_devices.insert(
                    key,
                    HidrawDevice {
                        fd,
                        kind,
                        device,
                        last_state: ParsedGamepadState::default(),
                    },
                );
            }
            let stale_hidraw: Vec<String> = self
                .hidraw_devices
                .keys()
                .filter(|k| !seen_hidraw.contains(*k))
                .cloned()
                .collect();
            for key in stale_hidraw {
                if let Some(dev) = self.hidraw_devices.remove(&key) {
                    updates.push(RawGamepadUpdate::Disconnected(dev.device.id.clone()));
                }
            }
        }
    }

    fn drain_sony_touchpads(&mut self) {
        let mut disconnected = Vec::new();
        for (key, tp) in &mut self.sony_touchpads {
            let mut ev: libc::input_event = unsafe { std::mem::zeroed() };
            let ev_size = std::mem::size_of::<libc::input_event>();
            loop {
                let n = unsafe {
                    libc::read(
                        tp.fd,
                        (&mut ev as *mut libc::input_event).cast::<libc::c_void>(),
                        ev_size,
                    )
                };
                if n == ev_size as isize {
                    if ev.type_ == EV_KEY && ev.code == BTN_LEFT {
                        tp.clicked = ev.value != 0;
                    }
                } else if n < 0 {
                    let err = std::io::Error::last_os_error();
                    let raw = err.raw_os_error().unwrap_or(0);
                    if raw == libc::EAGAIN || raw == libc::EWOULDBLOCK {
                        break;
                    }
                    disconnected.push(key.clone());
                    break;
                } else {
                    break;
                }
            }
        }
        for key in disconnected {
            self.sony_touchpads.remove(&key);
        }
    }
}

enum EvdevProbe {
    Gamepad(EvdevDevice),
    SonyTouchpad(SonyTouchpadNode),
}

impl GamepadBackend for LinuxGamepadBackend {
    fn is_supported(&self) -> bool {
        true
    }

    fn poll(&mut self, deadzone: f32) -> Vec<RawGamepadUpdate> {
        let mut updates = Vec::new();
        if self.last_scan.elapsed() >= Duration::from_millis(1500) {
            self.scan_devices(&mut updates);
            self.last_scan = Instant::now();
        }

        self.drain_sony_touchpads();

        let mut disconnected_evdev = Vec::new();
        for (key, dev) in &mut self.evdev_devices {
            let mut ev: libc::input_event = unsafe { std::mem::zeroed() };
            let ev_size = std::mem::size_of::<libc::input_event>();
            let mut had_events = false;

            loop {
                let n = unsafe {
                    libc::read(
                        dev.fd,
                        (&mut ev as *mut libc::input_event).cast::<libc::c_void>(),
                        ev_size,
                    )
                };
                if n == ev_size as isize {
                    had_events = true;
                    match ev.type_ {
                        EV_KEY => {
                            if let Some(btn) = map_evdev_key(ev.code, dev.device.family) {
                                if ev.value != 0 {
                                    dev.digital_buttons.insert(btn);
                                } else {
                                    dev.digital_buttons.remove(&btn);
                                }
                            }
                        }
                        EV_ABS => {
                            if ev.code == ABS_HAT0X {
                                dev.hat_x = ev.value;
                            } else if ev.code == ABS_HAT0Y {
                                dev.hat_y = ev.value;
                            } else if let Some(bounds) = dev.axes.get_mut(&ev.code) {
                                bounds.value = ev.value;
                            }
                        }
                        _ => {}
                    }
                } else if n < 0 {
                    let err = std::io::Error::last_os_error();
                    let raw = err.raw_os_error().unwrap_or(0);
                    if raw == libc::EAGAIN || raw == libc::EWOULDBLOCK {
                        break;
                    }
                    disconnected_evdev.push(key.clone());
                    break;
                } else {
                    break;
                }
            }

            // Correlate paired Sony DualSense/DualShock touchpad clicks.
            let prev_tp = dev.touchpad_clicked;
            if dev.device.vendor_id == VID_SONY {
                dev.touchpad_clicked = self
                    .sony_touchpads
                    .values()
                    .any(|tp| tp.product_id == dev.device.product_id && tp.clicked);
            }

            if had_events || dev.touchpad_clicked != prev_tp {
                let next_state = dev.build_state(deadzone);
                if next_state != dev.last_state {
                    dev.last_state = next_state.clone();
                    updates.push(RawGamepadUpdate::State {
                        device_id: dev.device.id.clone(),
                        state: next_state,
                    });
                }
            }
        }
        for key in disconnected_evdev {
            if let Some(dev) = self.evdev_devices.remove(&key) {
                updates.push(RawGamepadUpdate::Disconnected(dev.device.id.clone()));
            }
        }

        let mut disconnected_hidraw = Vec::new();
        for (key, dev) in &mut self.hidraw_devices {
            let mut buf = [0u8; 128];
            let mut latest_parsed: Option<ParsedGamepadState> = None;
            loop {
                let n = unsafe {
                    libc::read(
                        dev.fd,
                        buf.as_mut_ptr().cast::<libc::c_void>(),
                        buf.len(),
                    )
                };
                if n > 0 {
                    let slice = &buf[..n as usize];
                    let parsed = match dev.kind {
                        HidrawKind::DualSense => parse_dualsense_hid_report(slice, deadzone),
                        HidrawKind::SteamDeck => parse_steam_deck_hid_report(slice, deadzone),
                    };
                    if let Some(st) = parsed {
                        latest_parsed = Some(st);
                    }
                } else if n < 0 {
                    let err = std::io::Error::last_os_error();
                    let raw = err.raw_os_error().unwrap_or(0);
                    if raw == libc::EAGAIN || raw == libc::EWOULDBLOCK {
                        break;
                    }
                    disconnected_hidraw.push(key.clone());
                    break;
                } else {
                    break;
                }
            }
            if let Some(next_state) = latest_parsed {
                if next_state != dev.last_state {
                    dev.last_state = next_state.clone();
                    updates.push(RawGamepadUpdate::State {
                        device_id: dev.device.id.clone(),
                        state: next_state,
                    });
                }
            }
        }
        for key in disconnected_hidraw {
            if let Some(dev) = self.hidraw_devices.remove(&key) {
                updates.push(RawGamepadUpdate::Disconnected(dev.device.id.clone()));
            }
        }

        updates
    }
}
