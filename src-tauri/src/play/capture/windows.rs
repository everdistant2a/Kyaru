//! Windows Graphics Capture (`WgcCapture`) driver modeled on Kimochi's architecture.
//!
//! - Retains at most 2 persistent `windows-capture` sessions with LRU eviction
//!   and 30s idle auto-stop.
//! - Uses `DWMWA_EXTENDED_FRAME_BOUNDS` to clip away invisible Win10/11 resize
//!   borders so captured frames match visible window bounds 1:1.
//! - Wraps WGC session start/stop in bounded timeout threads (`finish_within` /
//!   `within`) so a wedged Windows capture server RPC never freezes Kyaru.
//! - Pure coordinate/timeout helpers compile and are unit-tested on all hosts.

#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::time::Duration;

use serde::Serialize;

use super::pixels::PixelRect;

pub const MAX_WGC_SESSIONS: usize = 2;
pub const WGC_IDLE_EVICT: Duration = Duration::from_secs(30);
pub const WGC_FIRST_FRAME_WAIT: Duration = Duration::from_millis(500);
pub const WGC_RPC_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureBorder {
    Hidden,
    Denied,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl WinRect {
    pub fn width(self) -> u32 {
        (self.right - self.left).max(0) as u32
    }

    pub fn height(self) -> u32 {
        (self.bottom - self.top).max(0) as u32
    }
}

/// Computes the visible sub-rectangle inside a WGC window frame (`window_rect`)
/// corresponding to `DWMWA_EXTENDED_FRAME_BOUNDS` (`extended_rect`), stripping
/// invisible Windows 10/11 resize borders.
pub fn visible_subrect(
    window_rect: WinRect,
    extended_rect: WinRect,
    frame_w: u32,
    frame_h: u32,
) -> Option<PixelRect> {
    if frame_w == 0 || frame_h == 0 {
        return None;
    }
    let dx = (extended_rect.left - window_rect.left).max(0) as u32;
    let dy = (extended_rect.top - window_rect.top).max(0) as u32;
    let vis_w = extended_rect.width();
    let vis_h = extended_rect.height();
    if vis_w == 0 || vis_h == 0 || dx >= frame_w || dy >= frame_h {
        return None;
    }
    let w = vis_w.min(frame_w - dx);
    let h = vis_h.min(frame_h - dy);
    if dx == 0 && dy == 0 && w == frame_w && h == frame_h {
        return None;
    }
    Some(PixelRect {
        x: dx,
        y: dy,
        width: w,
        height: h,
    })
}

/// Runs `work` on a dedicated thread and waits up to `limit` for completion.
/// Prevents a wedged Windows `GraphicsCaptureSession::Close` RPC from locking
/// Kyaru's capture backend indefinitely.
pub fn finish_within(limit: Duration, work: impl FnOnce() + Send + 'static) -> bool {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        work();
        drop(tx);
    });
    !matches!(
        rx.recv_timeout(limit),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    )
}

/// Runs `work` on a dedicated thread and waits up to `limit` for its value.
/// If the caller times out before `work` finishes, the late result is handed
/// to `abandoned` so resources are cleaned up rather than leaked.
pub fn within<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
    abandoned: impl FnOnce(T) + Send + 'static,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<T>(0);
    std::thread::spawn(move || {
        if let Err(std::sync::mpsc::SendError(val)) = tx.send(work()) {
            abandoned(val);
        }
    });
    rx.recv_timeout(limit).ok()
}

pub fn image_stem(path: &str) -> Option<String> {
    let file = path.rsplit(['\\', '/']).next()?;
    let stem = match file.rsplit_once('.') {
        Some((s, _)) if !s.is_empty() => s,
        _ => file,
    };
    (!stem.is_empty()).then(|| stem.to_string())
}

#[cfg(target_os = "windows")]
pub use wgc::WgcCapture;

#[cfg(target_os = "windows")]
mod wgc {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::Arc;
    use std::time::Instant;

    use windows::core::BOOL;
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };
    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame as WgcRawFrame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    use super::super::ids::{
        format_source_id, parse_source_id, CapturePlatform, CaptureSourceKind,
    };
    use super::super::pixels::{convert_stride_to_rgba, CaptureRect, PixelOrder};
    use super::super::slot::FrameSlot;
    use super::super::{
        build_frame, CaptureBackend, CaptureCapabilities, CaptureError, CaptureFrame,
        CapturePermission, CaptureRequest, CaptureResult, CaptureSource,
    };

    struct Handler {
        slot: Arc<FrameSlot>,
    }

    impl GraphicsCaptureApiHandler for Handler {
        type Flags = Arc<FrameSlot>;
        type Error = String;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self { slot: ctx.flags })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut WgcRawFrame,
            _control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            let width = frame.width();
            let height = frame.height();
            let mut buf = frame.buffer().map_err(|e| format!("WGC buffer: {e}"))?;
            let raw = buf.as_raw_buffer();
            let stride = (width as usize) * 4;
            if let Some((w, h, rgba)) =
                convert_stride_to_rgba(raw, width, height, stride, PixelOrder::Bgra, None)
            {
                self.slot.publish(w, h, rgba);
            }
            Ok(())
        }

        fn on_closed(&mut self) -> Result<(), Self::Error> {
            self.slot.end();
            Ok(())
        }
    }

    struct RetainedSession {
        slot: Arc<FrameSlot>,
        control: Option<windows_capture::capture::CaptureControl<Handler, String>>,
        last_used: Instant,
    }

    impl RetainedSession {
        fn stop_bounded(&mut self) {
            self.slot.end();
            if let Some(ctrl) = self.control.take() {
                let _ = finish_within(WGC_RPC_TIMEOUT, move || {
                    let _ = ctrl.stop();
                });
            }
        }
    }

    impl Drop for RetainedSession {
        fn drop(&mut self) {
            self.stop_bounded();
        }
    }

    pub struct WgcCapture {
        sessions: HashMap<String, RetainedSession>,
        self_pid: u32,
    }

    impl WgcCapture {
        pub fn new() -> Self {
            Self {
                sessions: HashMap::new(),
                self_pid: std::process::id(),
            }
        }

        fn evict_idle(&mut self) {
            let now = Instant::now();
            let stale: Vec<String> = self
                .sessions
                .iter()
                .filter(|(_, s)| {
                    s.slot.ended.load(std::sync::atomic::Ordering::SeqCst)
                        || now.saturating_duration_since(s.last_used) >= WGC_IDLE_EVICT
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in stale {
                if let Some(mut s) = self.sessions.remove(&k) {
                    s.stop_bounded();
                }
            }
        }

        fn ensure_session(&mut self, source_id: &str) -> CaptureResult<Arc<FrameSlot>> {
            self.evict_idle();
            if let Some(existing) = self.sessions.get_mut(source_id) {
                existing.last_used = Instant::now();
                return Ok(Arc::clone(&existing.slot));
            }
            if self.sessions.len() >= MAX_WGC_SESSIONS {
                if let Some(oldest) = self
                    .sessions
                    .iter()
                    .min_by_key(|(_, s)| s.last_used)
                    .map(|(k, _)| k.clone())
                {
                    if let Some(mut old) = self.sessions.remove(&oldest) {
                        old.stop_bounded();
                    }
                }
            }

            let parsed = parse_source_id(source_id)
                .filter(|p| p.platform == CapturePlatform::Windows)
                .ok_or_else(|| {
                    CaptureError::new("invalid_source", format!("Invalid Windows source: {source_id}"))
                })?;
            let raw_handle = usize::from_str_radix(&parsed.handle, 16)
                .map_err(|_| CaptureError::new("invalid_source", "Malformed Win32 handle"))?;
            let slot = Arc::new(FrameSlot::default());
            let slot_for_handler = Arc::clone(&slot);

            let control = match parsed.kind {
                CaptureSourceKind::Window => {
                    let item = Window::from_raw_hwnd(raw_handle as *mut c_void);
                    let settings = Settings::new(
                        item,
                        CursorCaptureSettings::WithoutCursor,
                        DrawBorderSettings::Default,
                        SecondaryWindowSettings::Default,
                        MinimumUpdateIntervalSettings::Default,
                        DirtyRegionSettings::Default,
                        ColorFormat::Bgra8,
                        slot_for_handler,
                    );
                    within(
                        WGC_RPC_TIMEOUT,
                        move || Handler::start_free_threaded(settings),
                        |late| {
                            if let Ok(ctrl) = late {
                                let _ = ctrl.stop();
                            }
                        },
                    )
                    .ok_or_else(|| CaptureError::new("wgc", "Timed out starting WGC window session"))?
                    .map_err(|e| CaptureError::new("wgc", format!("WGC window start failed: {e}")))?
                }
                CaptureSourceKind::Display => {
                    let item = Monitor::from_raw_hmonitor(raw_handle as *mut c_void);
                    let settings = Settings::new(
                        item,
                        CursorCaptureSettings::WithoutCursor,
                        DrawBorderSettings::Default,
                        SecondaryWindowSettings::Default,
                        MinimumUpdateIntervalSettings::Default,
                        DirtyRegionSettings::Default,
                        ColorFormat::Bgra8,
                        slot_for_handler,
                    );
                    within(
                        WGC_RPC_TIMEOUT,
                        move || Handler::start_free_threaded(settings),
                        |late| {
                            if let Ok(ctrl) = late {
                                let _ = ctrl.stop();
                            }
                        },
                    )
                    .ok_or_else(|| CaptureError::new("wgc", "Timed out starting WGC monitor session"))?
                    .map_err(|e| CaptureError::new("wgc", format!("WGC monitor start failed: {e}")))?
                }
            };

            self.sessions.insert(
                source_id.to_string(),
                RetainedSession {
                    slot: Arc::clone(&slot),
                    control: Some(control),
                    last_used: Instant::now(),
                },
            );
            Ok(slot)
        }
    }

    fn process_image_name(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = vec![0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(handle);
            ok.ok()?;
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            image_stem(&full)
        }
    }

    fn get_window_rects(hwnd: HWND) -> Option<(WinRect, WinRect)> {
        unsafe {
            let mut wr = RECT::default();
            GetWindowRect(hwnd, &mut wr).ok()?;
            let mut er = wr;
            let _ = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut er as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            );
            Some((
                WinRect {
                    left: wr.left,
                    top: wr.top,
                    right: wr.right,
                    bottom: wr.bottom,
                },
                WinRect {
                    left: er.left,
                    top: er.top,
                    right: er.right,
                    bottom: er.bottom,
                },
            ))
        }
    }

    impl CaptureBackend for WgcCapture {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "wgc".to_string(),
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
            let mut out: Vec<CaptureSource> = Vec::new();

            unsafe extern "system" fn mon_cb(
                hmon: HMONITOR,
                _hdc: HDC,
                _rect: *mut RECT,
                data: LPARAM,
            ) -> BOOL {
                let list = &mut *(data.0 as *mut Vec<CaptureSource>);
                let mut info = MONITORINFOEXW::default();
                info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
                if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
                    let r = info.monitorInfo.rcMonitor;
                    let w = (r.right - r.left).max(0) as f64;
                    let h = (r.bottom - r.top).max(0) as f64;
                    let raw_name = info
                        .szDevice
                        .iter()
                        .take_while(|&&c| c != 0)
                        .copied()
                        .collect::<Vec<u16>>();
                    let name = String::from_utf16_lossy(&raw_name);
                    let handle = format!("{:x}", hmon.0 as usize);
                    list.push(CaptureSource {
                        id: format_source_id(
                            CapturePlatform::Windows,
                            CaptureSourceKind::Display,
                            &handle,
                            None,
                        ),
                        kind: CaptureSourceKind::Display,
                        title: if name.is_empty() {
                            format!("Display {}", list.len() + 1)
                        } else {
                            name
                        },
                        app_name: Some("Display".to_string()),
                        pid: None,
                        bounds: Some(CaptureRect {
                            x: f64::from(r.left),
                            y: f64::from(r.top),
                            width: w,
                            height: h,
                        }),
                        on_screen: Some(true),
                        backend: "wgc".to_string(),
                    });
                }
                BOOL(1)
            }

            unsafe {
                let _ = EnumDisplayMonitors(
                    None,
                    None,
                    Some(mon_cb),
                    LPARAM(&mut out as *mut Vec<CaptureSource> as isize),
                );
            }

            struct WinCtx {
                self_pid: u32,
                out: Vec<CaptureSource>,
            }
            let mut ctx = WinCtx {
                self_pid: self.self_pid,
                out,
            };

            unsafe extern "system" fn win_cb(hwnd: HWND, data: LPARAM) -> BOOL {
                let ctx = &mut *(data.0 as *mut WinCtx);
                if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                    return BOOL(1);
                }
                let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
                if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
                    return BOOL(1);
                }
                let mut cloaked: u32 = 0;
                if DwmGetWindowAttribute(
                    hwnd,
                    DWMWA_CLOAKED,
                    (&mut cloaked as *mut u32).cast(),
                    std::mem::size_of::<u32>() as u32,
                )
                .is_ok()
                    && cloaked != 0
                {
                    return BOOL(1);
                }
                let mut pid: u32 = 0;
                let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid == 0 || pid == ctx.self_pid {
                    return BOOL(1);
                }
                let title_len = GetWindowTextLengthW(hwnd);
                if title_len <= 0 {
                    return BOOL(1);
                }
                let mut title_buf = vec![0u16; (title_len + 1) as usize];
                let copied = GetWindowTextW(hwnd, &mut title_buf);
                let title = String::from_utf16_lossy(&title_buf[..copied as usize])
                    .trim()
                    .to_string();
                if title.is_empty() {
                    return BOOL(1);
                }
                let Some((_, ext)) = get_window_rects(hwnd) else {
                    return BOOL(1);
                };
                if ext.width() < 80 || ext.height() < 60 {
                    return BOOL(1);
                }
                let app_name = process_image_name(pid);
                let handle = format!("{:x}", hwnd.0 as usize);
                ctx.out.push(CaptureSource {
                    id: format_source_id(
                        CapturePlatform::Windows,
                        CaptureSourceKind::Window,
                        &handle,
                        Some(pid),
                    ),
                    kind: CaptureSourceKind::Window,
                    title,
                    app_name,
                    pid: Some(pid),
                    bounds: Some(CaptureRect {
                        x: f64::from(ext.left),
                        y: f64::from(ext.top),
                        width: f64::from(ext.width()),
                        height: f64::from(ext.height()),
                    }),
                    on_screen: Some(true),
                    backend: "wgc".to_string(),
                });
                BOOL(1)
            }

            unsafe {
                let _ = EnumWindows(Some(win_cb), LPARAM(&mut ctx as *mut WinCtx as isize));
            }
            Ok(ctx.out)
        }

        fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
            let t0 = Instant::now();
            let slot = self.ensure_session(&request.source_id)?;
            let t_acq = Instant::now();
            let latest = slot
                .wait_frame(WGC_FIRST_FRAME_WAIT, None)
                .ok_or_else(|| CaptureError::new("wgc", "Timed out waiting for WGC frame"))?;

            let parsed = parse_source_id(&request.source_id);
            let mut fw = latest.width;
            let mut fh = latest.height;
            let mut rgba = latest.rgba.clone();
            let mut bounds = None;

            if let Some(p) = parsed.filter(|p| p.kind == CaptureSourceKind::Window) {
                if let Ok(raw) = usize::from_str_radix(&p.handle, 16) {
                    let hwnd = HWND(raw as *mut c_void);
                    if let Some((wr, er)) = get_window_rects(hwnd) {
                        bounds = Some(CaptureRect {
                            x: f64::from(er.left),
                            y: f64::from(er.top),
                            width: f64::from(er.width()),
                            height: f64::from(er.height()),
                        });
                        if let Some(sub) = visible_subrect(wr, er, fw, fh) {
                            let cropped = super::super::pixels::crop_pixel_rgba(&rgba, fw, fh, sub);
                            fw = sub.width;
                            fh = sub.height;
                            rgba = cropped;
                        }
                    }
                }
            }

            Ok(build_frame(
                &request.source_id,
                fw,
                fh,
                rgba,
                request.crop,
                1.0,
                bounds,
                t0,
                t_acq,
            ))
        }

        fn close(&mut self) {
            for (_, mut s) in self.sessions.drain() {
                s.stop_bounded();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_invisible_windows_resize_borders_with_extended_frame_bounds() {
        let wr = WinRect {
            left: 93,
            top: 100,
            right: 1387,
            bottom: 827,
        };
        let er = WinRect {
            left: 100,
            top: 100,
            right: 1380,
            bottom: 820,
        };
        let sub = visible_subrect(wr, er, 1294, 727).expect("visible subrect");
        assert_eq!(
            sub,
            PixelRect {
                x: 7,
                y: 0,
                width: 1280,
                height: 720,
            }
        );
    }

    #[test]
    fn bounded_rpc_helpers_enforce_timeouts_and_cleanup_abandoned_values() {
        assert!(finish_within(Duration::from_millis(200), || {}));
        assert!(!finish_within(Duration::from_millis(20), || {
            std::thread::sleep(Duration::from_millis(120));
        }));

        let abandoned = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let abandoned_bg = std::sync::Arc::clone(&abandoned);
        let res = within(
            Duration::from_millis(20),
            || {
                std::thread::sleep(Duration::from_millis(80));
                42u32
            },
            move |v| {
                assert_eq!(v, 42);
                abandoned_bg.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        assert!(res.is_none());
        std::thread::sleep(Duration::from_millis(100));
        assert!(abandoned.load(std::sync::atomic::Ordering::SeqCst));
    }
}
