//! Compile-safe no-op gamepad backend stub for unsupported platforms (macOS, Android, etc.).

use super::{GamepadBackend, RawGamepadUpdate};

pub struct UnsupportedGamepadBackend;

impl Default for UnsupportedGamepadBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl UnsupportedGamepadBackend {
    pub fn new() -> Self {
        Self
    }
}

impl GamepadBackend for UnsupportedGamepadBackend {
    fn is_supported(&self) -> bool {
        false
    }

    fn poll(&mut self, _deadzone: f32) -> Vec<RawGamepadUpdate> {
        Vec::new()
    }
}
