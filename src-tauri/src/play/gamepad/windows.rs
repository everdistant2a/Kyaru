//! Windows native background gamepad backend:
//! - XInput (`xinput1_4.dll` -> `xinput1_3.dll` -> `xinput9_1_0.dll`) via
//!   dynamic `libloading` for Xbox / XInput controllers in the background.
//! - Direct HID (`hid.dll` + `setupapi.dll` + `kernel32.dll` via `libloading`)
//!   for Sony DualSense USB/Bluetooth (including touchpad click) and Valve Steam
//!   Deck HID reports, delegating report decoding to the shared pure parsers in
//!   `super::parse_dualsense_hid_report` and `super::parse_steam_deck_hid_report`.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::c_void;
use std::time::{Duration, Instant};

use libloading::Library;

use super::{
    detect_gamepad_family, parse_dualsense_hid_report, parse_steam_deck_hid_report,
    GamepadBackend, GamepadButton, GamepadFamily, ParsedGamepadState, PlayGamepadDevice,
    RawGamepadUpdate, StickAxis,
};

const ERROR_SUCCESS: u32 = 0;
const XINPUT_MAX_SLOTS: u32 = 4;

const XINPUT_GAMEPAD_DPAD_UP: u16 = 0x0001;
const XINPUT_GAMEPAD_DPAD_DOWN: u16 = 0x0002;
const XINPUT_GAMEPAD_DPAD_LEFT: u16 = 0x0004;
const XINPUT_GAMEPAD_DPAD_RIGHT: u16 = 0x0008;
const XINPUT_GAMEPAD_START: u16 = 0x0010;
const XINPUT_GAMEPAD_BACK: u16 = 0x0020;
const XINPUT_GAMEPAD_LEFT_THUMB: u16 = 0x0040;
const XINPUT_GAMEPAD_RIGHT_THUMB: u16 = 0x0080;
const XINPUT_GAMEPAD_LEFT_SHOULDER: u16 = 0x0100;
const XINPUT_GAMEPAD_RIGHT_SHOULDER: u16 = 0x0200;
const XINPUT_GAMEPAD_A: u16 = 0x1000;
const XINPUT_GAMEPAD_B: u16 = 0x2000;
const XINPUT_GAMEPAD_X: u16 = 0x4000;
const XINPUT_GAMEPAD_Y: u16 = 0x8000;

const VID_SONY: u16 = 0x054c;
const VID_VALVE: u16 = 0x28de;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct XInputGamepad {
    w_buttons: u16,
    b_left_trigger: u8,
    b_right_trigger: u8,
    s_thumb_lx: i16,
    s_thumb_ly: i16,
    s_thumb_rx: i16,
    s_thumb_ry: i16,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct XInputState {
    dw_packet_number: u32,
    gamepad: XInputGamepad,
}

type FnXInputGetState = unsafe extern "system" fn(u32, *mut XInputState) -> u32;

struct XInputLib {
    _lib: Library,
    get_state: FnXInputGetState,
}

unsafe impl Send for XInputLib {}

impl XInputLib {
    fn try_load() -> Option<Self> {
        for dll in ["xinput1_4.dll", "xinput1_3.dll", "xinput9_1_0.dll"] {
            if let Ok(lib) = unsafe { Library::new(dll) } {
                if let Ok(sym) = unsafe { lib.get::<FnXInputGetState>(b"XInputGetState\0") } {
                    let get_state = *sym;
                    return Some(Self {
                        _lib: lib,
                        get_state,
                    });
                }
            }
        }
        None
    }
}

fn normalize_xinput_axis(raw: i16) -> f32 {
    if raw >= 0 {
        (f32::from(raw) / 32767.0).clamp(0.0, 1.0)
    } else {
        (f32::from(raw) / 32768.0).clamp(-1.0, 0.0)
    }
}

fn parse_xinput_gamepad(gp: &XInputGamepad, deadzone: f32) -> ParsedGamepadState {
    let mut buttons = BTreeSet::new();
    let b = gp.w_buttons;
    if (b & XINPUT_GAMEPAD_A) != 0 {
        buttons.insert(GamepadButton::A);
    }
    if (b & XINPUT_GAMEPAD_B) != 0 {
        buttons.insert(GamepadButton::B);
    }
    if (b & XINPUT_GAMEPAD_X) != 0 {
        buttons.insert(GamepadButton::X);
    }
    if (b & XINPUT_GAMEPAD_Y) != 0 {
        buttons.insert(GamepadButton::Y);
    }
    if (b & XINPUT_GAMEPAD_LEFT_SHOULDER) != 0 {
        buttons.insert(GamepadButton::Lb);
    }
    if (b & XINPUT_GAMEPAD_RIGHT_SHOULDER) != 0 {
        buttons.insert(GamepadButton::Rb);
    }
    if gp.b_left_trigger >= 110 {
        buttons.insert(GamepadButton::Lt);
    }
    if gp.b_right_trigger >= 110 {
        buttons.insert(GamepadButton::Rt);
    }
    if (b & XINPUT_GAMEPAD_LEFT_THUMB) != 0 {
        buttons.insert(GamepadButton::Ls);
    }
    if (b & XINPUT_GAMEPAD_RIGHT_THUMB) != 0 {
        buttons.insert(GamepadButton::Rs);
    }
    if (b & XINPUT_GAMEPAD_DPAD_UP) != 0 {
        buttons.insert(GamepadButton::DpadUp);
    }
    if (b & XINPUT_GAMEPAD_DPAD_DOWN) != 0 {
        buttons.insert(GamepadButton::DpadDown);
    }
    if (b & XINPUT_GAMEPAD_DPAD_LEFT) != 0 {
        buttons.insert(GamepadButton::DpadLeft);
    }
    if (b & XINPUT_GAMEPAD_DPAD_RIGHT) != 0 {
        buttons.insert(GamepadButton::DpadRight);
    }
    if (b & XINPUT_GAMEPAD_BACK) != 0 {
        buttons.insert(GamepadButton::View);
    }
    if (b & XINPUT_GAMEPAD_START) != 0 {
        buttons.insert(GamepadButton::Menu);
    }

    // Invert XInput Y (+up) to screen-space / W3C Gamepad API (-1 = up, +1 = down).
    let left_stick = StickAxis::apply_deadzone(
        normalize_xinput_axis(gp.s_thumb_lx),
        -normalize_xinput_axis(gp.s_thumb_ly),
        deadzone,
    );
    let right_stick = StickAxis::apply_deadzone(
        normalize_xinput_axis(gp.s_thumb_rx),
        -normalize_xinput_axis(gp.s_thumb_ry),
        deadzone,
    );

    ParsedGamepadState {
        buttons,
        left_stick,
        right_stick,
    }
}

// --- Dynamic Windows HID (DualSense USB/BT & Steam Deck) ---

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SpDeviceInterfaceData {
    cb_size: u32,
    interface_class_guid: Guid,
    flags: u32,
    reserved: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct HiddAttributes {
    size: u32,
    vendor_id: u16,
    product_id: u16,
    version_number: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    h_event: *mut c_void,
}

const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
const GENERIC_READ: u32 = 0x8000_0000;
const FILE_SHARE_READ: u32 = 0x0000_0001;
const FILE_SHARE_WRITE: u32 = 0x0000_0002;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const DIGCF_PRESENT: u32 = 0x0000_0002;
const DIGCF_DEVICEINTERFACE: u32 = 0x0000_0010;
const ERROR_IO_PENDING: u32 = 997;

type FnHidDGetHidGuid = unsafe extern "system" fn(*mut Guid);
type FnHidDGetAttributes = unsafe extern "system" fn(*mut c_void, *mut HiddAttributes) -> u8;
type FnHidDGetProductString = unsafe extern "system" fn(*mut c_void, *mut c_void, u32) -> u8;
type FnSetupDiGetClassDevsW =
    unsafe extern "system" fn(*const Guid, *const u16, *mut c_void, u32) -> *mut c_void;
type FnSetupDiEnumDeviceInterfaces = unsafe extern "system" fn(
    *mut c_void,
    *mut c_void,
    *const Guid,
    u32,
    *mut SpDeviceInterfaceData,
) -> i32;
type FnSetupDiGetDeviceInterfaceDetailW = unsafe extern "system" fn(
    *mut c_void,
    *mut SpDeviceInterfaceData,
    *mut c_void,
    u32,
    *mut u32,
    *mut c_void,
) -> i32;
type FnSetupDiDestroyDeviceInfoList = unsafe extern "system" fn(*mut c_void) -> i32;

type FnCreateFileW = unsafe extern "system" fn(
    *const u16,
    u32,
    u32,
    *mut c_void,
    u32,
    u32,
    *mut c_void,
) -> *mut c_void;
type FnReadFile =
    unsafe extern "system" fn(*mut c_void, *mut c_void, u32, *mut u32, *mut Overlapped) -> i32;
type FnGetOverlappedResult =
    unsafe extern "system" fn(*mut c_void, *mut Overlapped, *mut u32, i32) -> i32;
type FnCancelIo = unsafe extern "system" fn(*mut c_void) -> i32;
type FnCloseHandle = unsafe extern "system" fn(*mut c_void) -> i32;
type FnGetLastError = unsafe extern "system" fn() -> u32;

struct WinHidApi {
    _hid: Library,
    _setupapi: Library,
    _kernel32: Library,
    get_hid_guid: FnHidDGetHidGuid,
    get_attributes: FnHidDGetAttributes,
    get_product_string: FnHidDGetProductString,
    get_class_devs: FnSetupDiGetClassDevsW,
    enum_interfaces: FnSetupDiEnumDeviceInterfaces,
    get_interface_detail: FnSetupDiGetDeviceInterfaceDetailW,
    destroy_dev_info: FnSetupDiDestroyDeviceInfoList,
    create_file: FnCreateFileW,
    read_file: FnReadFile,
    get_overlapped_result: FnGetOverlappedResult,
    cancel_io: FnCancelIo,
    close_handle: FnCloseHandle,
    get_last_error: FnGetLastError,
}

unsafe impl Send for WinHidApi {}

impl WinHidApi {
    fn try_load() -> Option<Self> {
        unsafe {
            let hid = Library::new("hid.dll").ok()?;
            let setupapi = Library::new("setupapi.dll").ok()?;
            let kernel32 = Library::new("kernel32.dll").ok()?;

            let get_hid_guid = *hid.get::<FnHidDGetHidGuid>(b"HidD_GetHidGuid\0").ok()?;
            let get_attributes = *hid
                .get::<FnHidDGetAttributes>(b"HidD_GetAttributes\0")
                .ok()?;
            let get_product_string = *hid
                .get::<FnHidDGetProductString>(b"HidD_GetProductString\0")
                .ok()?;
            let get_class_devs = *setupapi
                .get::<FnSetupDiGetClassDevsW>(b"SetupDiGetClassDevsW\0")
                .ok()?;
            let enum_interfaces = *setupapi
                .get::<FnSetupDiEnumDeviceInterfaces>(b"SetupDiEnumDeviceInterfaces\0")
                .ok()?;
            let get_interface_detail = *setupapi
                .get::<FnSetupDiGetDeviceInterfaceDetailW>(b"SetupDiGetDeviceInterfaceDetailW\0")
                .ok()?;
            let destroy_dev_info = *setupapi
                .get::<FnSetupDiDestroyDeviceInfoList>(b"SetupDiDestroyDeviceInfoList\0")
                .ok()?;
            let create_file = *kernel32.get::<FnCreateFileW>(b"CreateFileW\0").ok()?;
            let read_file = *kernel32.get::<FnReadFile>(b"ReadFile\0").ok()?;
            let get_overlapped_result = *kernel32
                .get::<FnGetOverlappedResult>(b"GetOverlappedResult\0")
                .ok()?;
            let cancel_io = *kernel32.get::<FnCancelIo>(b"CancelIo\0").ok()?;
            let close_handle = *kernel32.get::<FnCloseHandle>(b"CloseHandle\0").ok()?;
            let get_last_error = *kernel32.get::<FnGetLastError>(b"GetLastError\0").ok()?;

            Some(Self {
                _hid: hid,
                _setupapi: setupapi,
                _kernel32: kernel32,
                get_hid_guid,
                get_attributes,
                get_product_string,
                get_class_devs,
                enum_interfaces,
                get_interface_detail,
                destroy_dev_info,
                create_file,
                read_file,
                get_overlapped_result,
                cancel_io,
                close_handle,
                get_last_error,
            })
        }
    }
}

enum WinHidKind {
    DualSense,
    SteamDeck,
}

struct WinHidDevice {
    handle: *mut c_void,
    kind: WinHidKind,
    device: PlayGamepadDevice,
    buf: Box<[u8; 128]>,
    overlapped: Box<Overlapped>,
    read_pending: bool,
    last_state: ParsedGamepadState,
}

unsafe impl Send for WinHidDevice {}

pub struct WindowsGamepadBackend {
    xinput: Option<XInputLib>,
    xinput_connected: [bool; 4],
    xinput_last_states: [ParsedGamepadState; 4],
    hid_api: Option<WinHidApi>,
    hid_devices: BTreeMap<String, WinHidDevice>,
    last_hid_scan: Instant,
}

impl Default for WindowsGamepadBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for WindowsGamepadBackend {
    fn drop(&mut self) {
        if let Some(ref api) = self.hid_api {
            for dev in self.hid_devices.values_mut() {
                unsafe {
                    if dev.read_pending {
                        (api.cancel_io)(dev.handle);
                    }
                    (api.close_handle)(dev.handle);
                }
            }
        }
        self.hid_devices.clear();
    }
}

impl WindowsGamepadBackend {
    pub fn new() -> Self {
        Self {
            xinput: XInputLib::try_load(),
            xinput_connected: [false; 4],
            xinput_last_states: Default::default(),
            hid_api: WinHidApi::try_load(),
            hid_devices: BTreeMap::new(),
            last_hid_scan: Instant::now() - Duration::from_secs(10),
        }
    }

    fn scan_hid_devices(&mut self, updates: &mut Vec<RawGamepadUpdate>) {
        let Some(ref api) = self.hid_api else {
            return;
        };
        let mut guid = Guid::default();
        unsafe {
            (api.get_hid_guid)(&mut guid);
        }
        let dev_info = unsafe {
            (api.get_class_devs)(
                &guid,
                std::ptr::null(),
                std::ptr::null_mut(),
                DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
            )
        };
        if dev_info.is_null() || dev_info == INVALID_HANDLE_VALUE {
            return;
        }

        let mut seen = HashSet::new();
        let mut idx: u32 = 0;
        loop {
            let mut iface_data = SpDeviceInterfaceData {
                cb_size: std::mem::size_of::<SpDeviceInterfaceData>() as u32,
                ..Default::default()
            };
            let ok = unsafe {
                (api.enum_interfaces)(
                    dev_info,
                    std::ptr::null_mut(),
                    &guid,
                    idx,
                    &mut iface_data,
                )
            };
            if ok == 0 {
                break;
            }
            idx += 1;

            let mut required_size: u32 = 0;
            unsafe {
                (api.get_interface_detail)(
                    dev_info,
                    &mut iface_data,
                    std::ptr::null_mut(),
                    0,
                    &mut required_size,
                    std::ptr::null_mut(),
                );
            }
            if required_size < 8 || required_size > 4096 {
                continue;
            }
            let mut detail_buf = vec![0u8; required_size as usize];
            // cbSize for SP_DEVICE_INTERFACE_DETAIL_DATA_W is 8 on 64-bit Windows, 6 on 32-bit.
            let detail_cb_size: u32 = if std::mem::size_of::<usize>() == 8 {
                8
            } else {
                6
            };
            detail_buf[0..4].copy_from_slice(&detail_cb_size.to_le_bytes());

            let got = unsafe {
                (api.get_interface_detail)(
                    dev_info,
                    &mut iface_data,
                    detail_buf.as_mut_ptr().cast::<c_void>(),
                    required_size,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if got == 0 {
                continue;
            }
            let wide_slice = unsafe {
                std::slice::from_raw_parts(
                    detail_buf.as_ptr().add(4).cast::<u16>(),
                    (detail_buf.len() - 4) / 2,
                )
            };
            let nul_pos = wide_slice.iter().position(|&c| c == 0).unwrap_or(wide_slice.len());
            let path_str = String::from_utf16_lossy(&wide_slice[..nul_pos]);
            if path_str.is_empty() {
                continue;
            }
            seen.insert(path_str.clone());
            if self.hid_devices.contains_key(&path_str) {
                continue;
            }

            let handle = unsafe {
                (api.create_file)(
                    wide_slice.as_ptr(),
                    GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            };
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                continue;
            }

            let mut attrs = HiddAttributes {
                size: std::mem::size_of::<HiddAttributes>() as u32,
                ..Default::default()
            };
            if unsafe { (api.get_attributes)(handle, &mut attrs) } == 0 {
                unsafe { (api.close_handle)(handle) };
                continue;
            }

            let kind = if attrs.vendor_id == VID_SONY
                && matches!(attrs.product_id, 0x0ce6 | 0x0df2)
            {
                Some(WinHidKind::DualSense)
            } else if attrs.vendor_id == VID_VALVE
                && matches!(attrs.product_id, 0x1205 | 0x1206)
            {
                Some(WinHidKind::SteamDeck)
            } else {
                None
            };

            let Some(kind) = kind else {
                unsafe { (api.close_handle)(handle) };
                continue;
            };

            let mut prod_wide = [0u16; 128];
            let name = if unsafe {
                (api.get_product_string)(
                    handle,
                    prod_wide.as_mut_ptr().cast::<c_void>(),
                    (prod_wide.len() * 2) as u32,
                )
            } != 0
            {
                let len = prod_wide.iter().position(|&c| c == 0).unwrap_or(prod_wide.len());
                let s = String::from_utf16_lossy(&prod_wide[..len]).trim().to_string();
                if s.is_empty() {
                    "DualSense Wireless Controller".to_string()
                } else {
                    s
                }
            } else {
                match kind {
                    WinHidKind::DualSense => "DualSense Wireless Controller".to_string(),
                    WinHidKind::SteamDeck => "Steam Deck Controller".to_string(),
                }
            };

            let family = detect_gamepad_family(attrs.vendor_id, attrs.product_id, &name);
            let device = PlayGamepadDevice {
                id: format!("win_hid:{path_str}"),
                name,
                vendor_id: attrs.vendor_id,
                product_id: attrs.product_id,
                family,
                backend: "win_hid".to_string(),
                connected: true,
            };
            updates.push(RawGamepadUpdate::Connected(device.clone()));
            self.hid_devices.insert(
                path_str,
                WinHidDevice {
                    handle,
                    kind,
                    device,
                    buf: Box::new([0u8; 128]),
                    overlapped: Box::new(Overlapped::default()),
                    read_pending: false,
                    last_state: ParsedGamepadState::default(),
                },
            );
        }

        unsafe {
            (api.destroy_dev_info)(dev_info);
        }

        let stale: Vec<String> = self
            .hid_devices
            .keys()
            .filter(|k| !seen.contains(*k))
            .cloned()
            .collect();
        for key in stale {
            if let Some(mut dev) = self.hid_devices.remove(&key) {
                unsafe {
                    if dev.read_pending {
                        (api.cancel_io)(dev.handle);
                    }
                    (api.close_handle)(dev.handle);
                }
                updates.push(RawGamepadUpdate::Disconnected(dev.device.id));
            }
        }
    }

    fn poll_hid_devices(&mut self, deadzone: f32, updates: &mut Vec<RawGamepadUpdate>) {
        let Some(ref api) = self.hid_api else {
            return;
        };
        let mut disconnected = Vec::new();
        for (key, dev) in &mut self.hid_devices {
            for _ in 0..8 {
                let mut bytes_read: u32 = 0;
                if dev.read_pending {
                    let ready = unsafe {
                        (api.get_overlapped_result)(
                            dev.handle,
                            dev.overlapped.as_mut(),
                            &mut bytes_read,
                            0,
                        )
                    };
                    if ready == 0 {
                        let err = unsafe { (api.get_last_error)() };
                        if err == ERROR_IO_PENDING || err == 996 {
                            break;
                        }
                        dev.read_pending = false;
                        disconnected.push(key.clone());
                        break;
                    }
                    dev.read_pending = false;
                } else {
                    *dev.overlapped = Overlapped::default();
                    let ok = unsafe {
                        (api.read_file)(
                            dev.handle,
                            dev.buf.as_mut_ptr().cast::<c_void>(),
                            dev.buf.len() as u32,
                            &mut bytes_read,
                            dev.overlapped.as_mut(),
                        )
                    };
                    if ok == 0 {
                        let err = unsafe { (api.get_last_error)() };
                        if err == ERROR_IO_PENDING {
                            dev.read_pending = true;
                            break;
                        }
                        disconnected.push(key.clone());
                        break;
                    }
                }

                if bytes_read > 0 {
                    let slice = &dev.buf[..bytes_read as usize];
                    let parsed = match dev.kind {
                        WinHidKind::DualSense => parse_dualsense_hid_report(slice, deadzone),
                        WinHidKind::SteamDeck => parse_steam_deck_hid_report(slice, deadzone),
                    };
                    if let Some(next_state) = parsed {
                        if next_state != dev.last_state {
                            dev.last_state = next_state.clone();
                            updates.push(RawGamepadUpdate::State {
                                device_id: dev.device.id.clone(),
                                state: next_state,
                            });
                        }
                    }
                }
            }
        }
        for key in disconnected {
            if let Some(mut dev) = self.hid_devices.remove(&key) {
                unsafe {
                    if dev.read_pending {
                        (api.cancel_io)(dev.handle);
                    }
                    (api.close_handle)(dev.handle);
                }
                updates.push(RawGamepadUpdate::Disconnected(dev.device.id));
            }
        }
    }
}

impl GamepadBackend for WindowsGamepadBackend {
    fn is_supported(&self) -> bool {
        self.xinput.is_some() || self.hid_api.is_some()
    }

    fn poll(&mut self, deadzone: f32) -> Vec<RawGamepadUpdate> {
        let mut updates = Vec::new();

        // 1. Poll XInput slots 0..4
        if let Some(ref xi) = self.xinput {
            for slot in 0..XINPUT_MAX_SLOTS {
                let mut state = XInputState::default();
                let res = unsafe { (xi.get_state)(slot, &mut state) };
                let idx = slot as usize;
                let device_id = format!("xinput:{slot}");
                if res == ERROR_SUCCESS {
                    if !self.xinput_connected[idx] {
                        self.xinput_connected[idx] = true;
                        updates.push(RawGamepadUpdate::Connected(PlayGamepadDevice {
                            id: device_id.clone(),
                            name: format!("XInput Controller {}", slot + 1),
                            vendor_id: 0x045e,
                            product_id: 0x028e,
                            family: GamepadFamily::Xbox,
                            backend: "xinput".to_string(),
                            connected: true,
                        }));
                    }
                    let parsed = parse_xinput_gamepad(&state.gamepad, deadzone);
                    if parsed != self.xinput_last_states[idx] {
                        self.xinput_last_states[idx] = parsed.clone();
                        updates.push(RawGamepadUpdate::State {
                            device_id,
                            state: parsed,
                        });
                    }
                } else if self.xinput_connected[idx] {
                    self.xinput_connected[idx] = false;
                    self.xinput_last_states[idx] = ParsedGamepadState::default();
                    updates.push(RawGamepadUpdate::Disconnected(device_id));
                }
            }
        }

        // 2. Scan and poll Direct HID (DualSense USB/BT & Steam Deck)
        if self.last_hid_scan.elapsed() >= Duration::from_millis(1500) {
            self.scan_hid_devices(&mut updates);
            self.last_hid_scan = Instant::now();
        }
        self.poll_hid_devices(deadzone, &mut updates);

        updates
    }
}
