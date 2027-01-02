//! Native Linux & Windows OS overlay window manager.
//!
//! Lazily spawns and manages a single transparent, frameless, non-activating
//! `WebviewWindow` labeled `"play-overlay"` pointing at `overlay.html` and
//! titled `"Kyaru — Overlay"` (Hyprland invariant: never starts with `"Library"`
//! or contains `"dialog"`).

use super::capture_bridge::CaptureRect;
use super::overlay::{OverlayConfig, OverlayPlatformStatus, OVERLAY_WINDOW_TITLE};

pub const OVERLAY_WINDOW_LABEL: &str = "play-overlay";
pub const OVERLAY_PAGE_PATH: &str = "overlay.html";

pub const DEFAULT_OVERLAY_BOUNDS: CaptureRect = CaptureRect {
    x: 0.0,
    y: 0.0,
    width: 1280.0,
    height: 720.0,
};

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
pub mod linux_layer;
#[cfg(target_os = "windows")]
pub mod windows;
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
pub mod unsupported;

/// Request passed to the OS overlay backend whenever overlay visibility,
/// config, source window bounds, or focus changes.
#[derive(Debug, Clone, PartialEq)]
pub struct OverlaySurfaceRequest {
    pub visible: bool,
    pub exclude_from_capture: bool,
    pub click_through: bool,
    pub target_bounds: CaptureRect,
    pub target_source_id: Option<String>,
    pub game_focused: bool,
    pub gamescope_lease_until_ms: Option<i64>,
    pub now_ms: i64,
}

/// Resulting native window state reported back by an OS backend.
#[derive(Debug, Clone, PartialEq)]
pub struct OverlayPlatformState {
    pub native_window_active: bool,
    pub exclude_from_capture: bool,
    pub bounds: Option<CaptureRect>,
}

/// Platform-specific backend contract implemented for Linux, Windows, and
/// unsupported targets (macOS/Android/non-desktop).
pub trait OverlayPlatformBackend: Send {
    fn platform_status(&self) -> OverlayPlatformStatus;
    fn apply_state(
        &mut self,
        req: &OverlaySurfaceRequest,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<OverlayPlatformState, String>;
    fn hide(&mut self, app_handle: Option<&tauri::AppHandle>);
}

/// Validates the Hyprland non-floating window title invariant.
pub fn validate_overlay_title(title: &str) -> bool {
    title.starts_with("Kyaru")
        && !title.starts_with("Library")
        && !title.to_ascii_lowercase().contains("dialog")
}

/// Returns true if a Gamescope overlay lease is still valid at `now_ms`.
pub fn is_gamescope_lease_active(lease_until_ms: Option<i64>, now_ms: i64) -> bool {
    matches!(lease_until_ms, Some(until) if until > now_ms)
}

/// Projects source window bounds into finite, positive logical coordinates,
/// falling back to `fallback` if source bounds are missing or degenerate.
pub fn project_overlay_bounds(
    source_bounds: Option<CaptureRect>,
    fallback: CaptureRect,
) -> CaptureRect {
    let pick = source_bounds.unwrap_or(fallback);
    if !pick.x.is_finite()
        || !pick.y.is_finite()
        || !pick.width.is_finite()
        || !pick.height.is_finite()
        || pick.width < 1.0
        || pick.height < 1.0
    {
        return fallback;
    }
    CaptureRect {
        x: pick.x.round(),
        y: pick.y.round(),
        width: pick.width.round().max(1.0),
        height: pick.height.round().max(1.0),
    }
}

/// Pure visibility policy matching Kimochi:
/// - Hidden when not requested or platform unsupported.
/// - On Gamescope, shown only while a valid lease is active.
/// - On Wayland, hidden whenever the target game loses focus.
pub fn should_display_overlay(
    requested_visible: bool,
    overlay_supported: bool,
    is_wayland: bool,
    game_focused: bool,
    gamescope_active: bool,
    lease_until_ms: Option<i64>,
    now_ms: i64,
) -> bool {
    if !requested_visible || !overlay_supported {
        return false;
    }
    if gamescope_active {
        return is_gamescope_lease_active(lease_until_ms, now_ms);
    }
    if is_wayland && !game_focused {
        return false;
    }
    true
}

/// Lazily builds or retrieves the single `"play-overlay"` `WebviewWindow`
/// configured with all non-activating transparent overlay flags.
#[cfg(any(target_os = "linux", target_os = "windows"))]
pub(crate) fn ensure_overlay_window(
    app: &tauri::AppHandle,
    bounds: CaptureRect,
) -> Result<tauri::WebviewWindow, String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    if let Some(existing) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        return Ok(existing);
    }

    let safe_bounds = project_overlay_bounds(Some(bounds), DEFAULT_OVERLAY_BOUNDS);
    WebviewWindowBuilder::new(
        app,
        OVERLAY_WINDOW_LABEL,
        WebviewUrl::App(OVERLAY_PAGE_PATH.into()),
    )
    .title(OVERLAY_WINDOW_TITLE)
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .focusable(false)
    .visible(false)
    .position(safe_bounds.x, safe_bounds.y)
    .inner_size(safe_bounds.width, safe_bounds.height)
    .build()
    .map_err(|e| format!("Failed to create play-overlay window: {e}"))
}

/// Stateful coordinator owning the active OS overlay backend and optional
/// `tauri::AppHandle`.
pub struct OverlayPlatformManager {
    app_handle: Option<tauri::AppHandle>,
    backend: Box<dyn OverlayPlatformBackend>,
    last_bounds: Option<CaptureRect>,
    native_window_active: bool,
    exclude_from_capture: bool,
    game_focused: bool,
    last_source_id: Option<String>,
}

impl Default for OverlayPlatformManager {
    fn default() -> Self {
        Self::new()
    }
}

impl OverlayPlatformManager {
    pub fn new() -> Self {
        let backend: Box<dyn OverlayPlatformBackend> = {
            #[cfg(target_os = "linux")]
            {
                Box::new(linux::LinuxOverlayBackend::new())
            }
            #[cfg(target_os = "windows")]
            {
                Box::new(windows::WindowsOverlayBackend::new())
            }
            #[cfg(not(any(target_os = "linux", target_os = "windows")))]
            {
                Box::new(unsupported::UnsupportedOverlayBackend::new())
            }
        };
        let initial = backend.platform_status();
        Self {
            app_handle: None,
            backend,
            last_bounds: initial.bounds,
            native_window_active: false,
            exclude_from_capture: initial.exclude_from_capture,
            game_focused: true,
            last_source_id: None,
        }
    }

    #[cfg(test)]
    pub fn with_backend(backend: Box<dyn OverlayPlatformBackend>) -> Self {
        let initial = backend.platform_status();
        Self {
            app_handle: None,
            backend,
            last_bounds: initial.bounds,
            native_window_active: false,
            exclude_from_capture: initial.exclude_from_capture,
            game_focused: true,
            last_source_id: None,
        }
    }

    pub fn set_app_handle(&mut self, handle: tauri::AppHandle) {
        self.app_handle = Some(handle);
    }

    pub fn set_target_bounds(&mut self, bounds: Option<CaptureRect>) {
        if let Some(b) = bounds {
            self.last_bounds = Some(project_overlay_bounds(Some(b), DEFAULT_OVERLAY_BOUNDS));
        }
    }

    pub fn set_game_focused(&mut self, focused: bool) {
        self.game_focused = focused;
    }

    pub fn sync(
        &mut self,
        visible: bool,
        config: &OverlayConfig,
        target_source_id: Option<&str>,
        target_bounds: Option<CaptureRect>,
        gamescope_lease_until_ms: Option<i64>,
        now_ms: i64,
    ) -> OverlayPlatformStatus {
        let base = self.backend.platform_status();
        if let Some(sid) = target_source_id {
            self.last_source_id = Some(sid.to_string());
        }
        if let Some(b) = target_bounds {
            self.last_bounds = Some(project_overlay_bounds(Some(b), DEFAULT_OVERLAY_BOUNDS));
        }
        let resolved_bounds = project_overlay_bounds(self.last_bounds, DEFAULT_OVERLAY_BOUNDS);
        let is_wayland = matches!(
            base.compositor.as_str(),
            "wayland" | "hyprland" | "kwin" | "niri" | "gamescope"
        );
        let effective_visible = should_display_overlay(
            visible,
            base.overlay_supported,
            is_wayland,
            self.game_focused,
            base.gamescope_detected,
            gamescope_lease_until_ms,
            now_ms,
        );

        let req = OverlaySurfaceRequest {
            visible: effective_visible,
            exclude_from_capture: config.exclude_from_capture,
            click_through: config.effective_click_through(),
            target_bounds: resolved_bounds,
            target_source_id: self.last_source_id.clone(),
            game_focused: self.game_focused,
            gamescope_lease_until_ms,
            now_ms,
        };

        if let Ok(state) = self.backend.apply_state(&req, self.app_handle.as_ref()) {
            self.native_window_active = state.native_window_active;
            self.exclude_from_capture = state.exclude_from_capture;
            if let Some(b) = state.bounds {
                self.last_bounds = Some(b);
            }
        } else {
            self.native_window_active = false;
        }

        self.status()
    }

    pub fn status(&self) -> OverlayPlatformStatus {
        let mut status = self.backend.platform_status();
        status.native_window_active = self.native_window_active;
        status.exclude_from_capture = self.exclude_from_capture;
        status.bounds = self.last_bounds;
        status
    }

    pub fn shutdown(&mut self) {
        self.backend.hide(self.app_handle.as_ref());
        self.native_window_active = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct FakeBackend {
        status: OverlayPlatformStatus,
        requests: Arc<Mutex<Vec<OverlaySurfaceRequest>>>,
        hide_count: Arc<Mutex<usize>>,
    }

    type FakeRequests = Arc<Mutex<Vec<OverlaySurfaceRequest>>>;
    type FakeHideCount = Arc<Mutex<usize>>;

    impl FakeBackend {
        fn new(
            compositor: &str,
            overlay_supported: bool,
            gamescope_detected: bool,
        ) -> (Self, FakeRequests, FakeHideCount) {
            let requests = Arc::new(Mutex::new(Vec::new()));
            let hide_count = Arc::new(Mutex::new(0));
            let status = OverlayPlatformStatus {
                os: "linux".into(),
                compositor: compositor.into(),
                layer_shell_available: compositor == "hyprland",
                gamescope_detected,
                non_activating_supported: overlay_supported,
                shift_gate_supported: overlay_supported && !gamescope_detected,
                mouse_button_gate_supported: compositor == "x11",
                window_title: OVERLAY_WINDOW_TITLE.into(),
                overlay_supported,
                native_window_active: false,
                exclude_from_capture: false,
                bounds: None,
            };
            (
                Self {
                    status,
                    requests: Arc::clone(&requests),
                    hide_count: Arc::clone(&hide_count),
                },
                requests,
                hide_count,
            )
        }
    }

    impl OverlayPlatformBackend for FakeBackend {
        fn platform_status(&self) -> OverlayPlatformStatus {
            self.status.clone()
        }

        fn apply_state(
            &mut self,
            req: &OverlaySurfaceRequest,
            _app_handle: Option<&tauri::AppHandle>,
        ) -> Result<OverlayPlatformState, String> {
            self.requests.lock().unwrap().push(req.clone());
            Ok(OverlayPlatformState {
                native_window_active: req.visible,
                exclude_from_capture: req.exclude_from_capture,
                bounds: Some(req.target_bounds),
            })
        }

        fn hide(&mut self, _app_handle: Option<&tauri::AppHandle>) {
            *self.hide_count.lock().unwrap() += 1;
        }
    }

    #[test]
    fn title_invariant_rejects_library_and_dialog() {
        assert!(validate_overlay_title(OVERLAY_WINDOW_TITLE));
        assert!(!validate_overlay_title("Library — Overlay"));
        assert!(!validate_overlay_title("Kyaru — Overlay Dialog"));
        assert!(!validate_overlay_title("Overlay"));
    }

    #[test]
    fn project_overlay_bounds_sanitizes_invalid_and_rounds() {
        let fallback = DEFAULT_OVERLAY_BOUNDS;
        assert_eq!(project_overlay_bounds(None, fallback), fallback);
        assert_eq!(
            project_overlay_bounds(
                Some(CaptureRect {
                    x: f64::NAN,
                    y: 0.0,
                    width: 800.0,
                    height: 600.0
                }),
                fallback
            ),
            fallback
        );
        assert_eq!(
            project_overlay_bounds(
                Some(CaptureRect {
                    x: 10.4,
                    y: 20.6,
                    width: 1920.2,
                    height: 1080.8
                }),
                fallback
            ),
            CaptureRect {
                x: 10.0,
                y: 21.0,
                width: 1920.0,
                height: 1081.0,
            }
        );
    }

    #[test]
    fn manager_hides_wayland_overlay_when_game_loses_focus_and_enforces_gamescope_lease() {
        let (backend, reqs, hides) = FakeBackend::new("hyprland", true, false);
        let mut mgr = OverlayPlatformManager::with_backend(Box::new(backend));
        let cfg = OverlayConfig::default();

        let status = mgr.sync(
            true,
            &cfg,
            Some("wayland:window:1:100"),
            Some(CaptureRect {
                x: 100.0,
                y: 50.0,
                width: 1600.0,
                height: 900.0,
            }),
            None,
            1_000,
        );
        assert!(status.native_window_active);
        assert_eq!(status.bounds.unwrap().width, 1600.0);

        mgr.set_game_focused(false);
        let unfocused = mgr.sync(true, &cfg, None, None, None, 1_100);
        assert!(!unfocused.native_window_active);
        assert!(!reqs.lock().unwrap().last().unwrap().visible);

        mgr.shutdown();
        assert_eq!(*hides.lock().unwrap(), 1);

        // Gamescope requires an active lease timestamp > now_ms
        let (gs_backend, _, _) = FakeBackend::new("gamescope", true, true);
        let mut gs_mgr = OverlayPlatformManager::with_backend(Box::new(gs_backend));
        let expired = gs_mgr.sync(true, &cfg, None, None, Some(2_000), 2_500);
        assert!(!expired.native_window_active);
        let active = gs_mgr.sync(true, &cfg, None, None, Some(5_000), 2_500);
        assert!(active.native_window_active);
    }

    #[test]
    fn unsupported_backend_never_activates_native_window() {
        let (backend, reqs, _) = FakeBackend::new("unsupported", false, false);
        let mut mgr = OverlayPlatformManager::with_backend(Box::new(backend));
        let cfg = OverlayConfig::default();
        let status = mgr.sync(true, &cfg, None, None, None, 1_000);
        assert!(!status.overlay_supported);
        assert!(!status.native_window_active);
        assert!(!reqs.lock().unwrap()[0].visible);
    }
}
