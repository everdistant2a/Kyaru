//! Unsupported OS overlay input backend stub (macOS, Android, non-desktop targets).

use super::super::overlay::OverlayPointerEvent;
use super::{OverlayInputBackend, OverlayInputState};

pub struct UnsupportedOverlayInputBackend;

impl Default for UnsupportedOverlayInputBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl UnsupportedOverlayInputBackend {
    pub fn new() -> Self {
        Self
    }
}

impl OverlayInputBackend for UnsupportedOverlayInputBackend {
    fn apply_hit_regions(
        &mut self,
        _state: &OverlayInputState,
        _app_handle: Option<&tauri::AppHandle>,
    ) -> Result<(), String> {
        Ok(())
    }

    fn poll_pointer(&mut self, _state: &OverlayInputState) -> Option<OverlayPointerEvent> {
        None
    }
}
