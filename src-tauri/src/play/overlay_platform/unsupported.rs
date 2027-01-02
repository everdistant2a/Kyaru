//! Unsupported OS overlay backend stub (macOS, Android, non-desktop targets).

use super::super::overlay::{OverlayPlatformStatus, OVERLAY_WINDOW_TITLE};
use super::{OverlayPlatformBackend, OverlayPlatformState, OverlaySurfaceRequest};

pub struct UnsupportedOverlayBackend;

impl Default for UnsupportedOverlayBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl UnsupportedOverlayBackend {
    pub fn new() -> Self {
        Self
    }
}

impl OverlayPlatformBackend for UnsupportedOverlayBackend {
    fn platform_status(&self) -> OverlayPlatformStatus {
        OverlayPlatformStatus {
            os: std::env::consts::OS.to_string(),
            compositor: "unsupported".to_string(),
            layer_shell_available: false,
            gamescope_detected: false,
            non_activating_supported: false,
            shift_gate_supported: false,
            mouse_button_gate_supported: false,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported: false,
            native_window_active: false,
            exclude_from_capture: false,
            bounds: None,
        }
    }

    fn apply_state(
        &mut self,
        _req: &OverlaySurfaceRequest,
        _app_handle: Option<&tauri::AppHandle>,
    ) -> Result<OverlayPlatformState, String> {
        Ok(OverlayPlatformState {
            native_window_active: false,
            exclude_from_capture: false,
            bounds: None,
        })
    }

    fn hide(&mut self, _app_handle: Option<&tauri::AppHandle>) {}
}
