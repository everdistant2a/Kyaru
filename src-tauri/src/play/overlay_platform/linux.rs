//! Linux overlay backend supporting Wayland (`libgtk-layer-shell.so.0` via
//! `dlopen`), Gamescope lease tracking, and X11 fallback (`DOCK` + keep-above).

use std::ffi::c_void;
use std::process::Command;

use gtk::glib::translate::ToGlibPtr;
use gtk::prelude::GtkWindowExt;
use tauri::{LogicalPosition, LogicalSize, Manager};

use super::super::capture_bridge::CaptureRect;
use super::super::overlay::{OverlayPlatformStatus, OVERLAY_WINDOW_TITLE};
use super::linux_layer::LayerShellLib;
use super::{
    ensure_overlay_window, OverlayPlatformBackend, OverlayPlatformState, OverlaySurfaceRequest,
    OVERLAY_WINDOW_LABEL,
};

pub struct LinuxOverlayBackend {
    compositor: String,
    is_wayland: bool,
    gamescope_detected: bool,
    layer_shell: Option<LayerShellLib>,
}

impl Default for LinuxOverlayBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxOverlayBackend {
    pub fn new() -> Self {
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

        let layer_shell = if wayland { LayerShellLib::try_load() } else { None };
        Self {
            compositor,
            is_wayland: wayland,
            gamescope_detected: gamescope,
            layer_shell,
        }
    }

    /// Best-effort query of the active source window geometry via compositor
    /// IPC (`hyprctl`, `niri`) when `kimochi-capture` did not supply bounds.
    pub fn query_compositor_active_bounds(&self) -> Option<CaptureRect> {
        match self.compositor.as_str() {
            "hyprland" => {
                let out = Command::new("hyprctl")
                    .args(["activewindow", "-j"])
                    .output()
                    .ok()?;
                if !out.status.success() {
                    return None;
                }
                let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
                let at = val.get("at")?.as_array()?;
                let size = val.get("size")?.as_array()?;
                Some(CaptureRect {
                    x: at.first()?.as_f64()?,
                    y: at.get(1)?.as_f64()?,
                    width: size.first()?.as_f64()?,
                    height: size.get(1)?.as_f64()?,
                })
            }
            "niri" => {
                let out = Command::new("niri")
                    .args(["msg", "-j", "focused-window"])
                    .output()
                    .ok()?;
                if !out.status.success() {
                    return None;
                }
                let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
                let size = val.get("layout")?.get("window_size")?.as_array()?;
                Some(CaptureRect {
                    x: 0.0,
                    y: 0.0,
                    width: size.first()?.as_f64()?,
                    height: size.get(1)?.as_f64()?,
                })
            }
            _ => None,
        }
    }
}

impl OverlayPlatformBackend for LinuxOverlayBackend {
    fn platform_status(&self) -> OverlayPlatformStatus {
        let layer_shell_available = self.layer_shell.is_some();
        let overlay_supported =
            !self.is_wayland || layer_shell_available || self.gamescope_detected;
        let os = std::env::consts::OS.to_string();
        let (shift_gate_supported, mouse_button_gate_supported) =
            super::super::overlay::resolve_input_gate_capabilities(&os, &self.compositor);
        OverlayPlatformStatus {
            os,
            compositor: self.compositor.clone(),
            layer_shell_available,
            gamescope_detected: self.gamescope_detected,
            non_activating_supported: layer_shell_available
                || self.compositor == "hyprland"
                || !self.is_wayland,
            shift_gate_supported,
            mouse_button_gate_supported,
            window_title: OVERLAY_WINDOW_TITLE.to_string(),
            overlay_supported,
            native_window_active: false,
            exclude_from_capture: false,
            bounds: None,
        }
    }

    fn apply_state(
        &mut self,
        req: &OverlaySurfaceRequest,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<OverlayPlatformState, String> {
        let resolved_bounds = self
            .query_compositor_active_bounds()
            .unwrap_or(req.target_bounds);

        if !req.visible {
            self.hide(app_handle);
            return Ok(OverlayPlatformState {
                native_window_active: false,
                exclude_from_capture: false,
                bounds: Some(resolved_bounds),
            });
        }

        let Some(app) = app_handle else {
            return Ok(OverlayPlatformState {
                native_window_active: true,
                exclude_from_capture: false,
                bounds: Some(resolved_bounds),
            });
        };

        let win = ensure_overlay_window(app, resolved_bounds)?;
        let is_wayland = self.is_wayland;
        let has_layer_shell = self.layer_shell.is_some();
        let bounds = resolved_bounds;
        let click_through = req.click_through;

        let win_for_main = win.clone();
        let _ = app.run_on_main_thread(move || {
            if let Ok(gtk_win) = win_for_main.gtk_window() {
                gtk_win.set_accept_focus(false);
                if is_wayland && has_layer_shell {
                    if let Some(lib) = LayerShellLib::try_load() {
                        if lib.is_supported() {
                            let ptr: *mut gtk::ffi::GtkApplicationWindow = gtk_win.to_glib_none().0;
                            unsafe {
                                lib.configure_overlay_window(ptr.cast::<c_void>(), Some(bounds));
                            }
                        }
                    }
                } else {
                    // X11 fallback: dock window type hint + always on top
                    gtk_win.set_type_hint(gdk::WindowTypeHint::Dock);
                    gtk_win.set_keep_above(true);
                }
            }
            let _ = win_for_main.set_position(LogicalPosition::new(bounds.x, bounds.y));
            let _ = win_for_main.set_size(LogicalSize::new(bounds.width, bounds.height));
            let _ = win_for_main.set_ignore_cursor_events(click_through);
            let _ = win_for_main.show();
        });

        Ok(OverlayPlatformState {
            native_window_active: true,
            exclude_from_capture: false,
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
