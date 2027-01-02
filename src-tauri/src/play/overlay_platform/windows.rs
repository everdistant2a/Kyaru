//! Windows overlay backend applying `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST`
//! and `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` with Magpie window tracking.

use tauri::Manager;
use windows::core::w;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetWindowLongPtrW, GetWindowRect, SetWindowDisplayAffinity, SetWindowLongPtrW,
    SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW, WDA_EXCLUDEFROMCAPTURE,
    WDA_NONE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
};

use super::super::capture_bridge::CaptureRect;
use super::super::overlay::{OverlayPlatformStatus, OVERLAY_WINDOW_TITLE};
use super::{
    ensure_overlay_window, OverlayPlatformBackend, OverlayPlatformState, OverlaySurfaceRequest,
    OVERLAY_WINDOW_LABEL,
};

pub struct WindowsOverlayBackend;

impl Default for WindowsOverlayBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsOverlayBackend {
    pub fn new() -> Self {
        Self
    }

    /// Detects an active Magpie-scaled output window and returns its screen rect.
    fn detect_magpie_bounds() -> Option<CaptureRect> {
        unsafe {
            let hwnd = FindWindowW(w!("Window_Magpie_967EB565-6F73-4E94-AE53-00CC42592A22"), None)
                .ok()?;
            if hwnd.0.is_null() {
                return None;
            }
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).ok()?;
            let width = f64::from(rect.right - rect.left);
            let height = f64::from(rect.bottom - rect.top);
            if width < 1.0 || height < 1.0 {
                return None;
            }
            Some(CaptureRect {
                x: f64::from(rect.left),
                y: f64::from(rect.top),
                width,
                height,
            })
        }
    }
}

impl OverlayPlatformBackend for WindowsOverlayBackend {
    fn platform_status(&self) -> OverlayPlatformStatus {
        OverlayPlatformStatus {
            os: std::env::consts::OS.to_string(),
            compositor: "dwm".to_string(),
            layer_shell_available: false,
            gamescope_detected: false,
            non_activating_supported: true,
            shift_gate_supported: true,
            mouse_button_gate_supported: true,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported: true,
            native_window_active: false,
            exclude_from_capture: true,
            bounds: None,
        }
    }

    fn apply_state(
        &mut self,
        req: &OverlaySurfaceRequest,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<OverlayPlatformState, String> {
        let resolved_bounds = Self::detect_magpie_bounds().unwrap_or(req.target_bounds);

        if !req.visible {
            self.hide(app_handle);
            return Ok(OverlayPlatformState {
                native_window_active: false,
                exclude_from_capture: req.exclude_from_capture,
                bounds: Some(resolved_bounds),
            });
        }

        let Some(app) = app_handle else {
            return Ok(OverlayPlatformState {
                native_window_active: true,
                exclude_from_capture: req.exclude_from_capture,
                bounds: Some(resolved_bounds),
            });
        };

        let win = ensure_overlay_window(app, resolved_bounds)?;
        if let Ok(raw_hwnd) = win.hwnd() {
            let hwnd = HWND(raw_hwnd.0);
            unsafe {
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let target_ex = ex
                    | (WS_EX_NOACTIVATE.0 as isize)
                    | (WS_EX_TOOLWINDOW.0 as isize)
                    | (WS_EX_TOPMOST.0 as isize);
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, target_ex);

                let affinity = if req.exclude_from_capture {
                    WDA_EXCLUDEFROMCAPTURE
                } else {
                    WDA_NONE
                };
                let _ = SetWindowDisplayAffinity(hwnd, affinity);

                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    resolved_bounds.x as i32,
                    resolved_bounds.y as i32,
                    resolved_bounds.width as i32,
                    resolved_bounds.height as i32,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }
        let _ = win.set_ignore_cursor_events(req.click_through);
        let _ = win.show();

        Ok(OverlayPlatformState {
            native_window_active: true,
            exclude_from_capture: req.exclude_from_capture,
            bounds: Some(resolved_bounds),
        })
    }

    fn hide(&mut self, app_handle: Option<&tauri::AppHandle>) {
        if let Some(app) = app_handle {
            if let Some(win) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
                let _ = win.hide();
            }
        }
    }
}
