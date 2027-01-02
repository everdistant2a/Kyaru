//! Dynamic `dlopen` wrapper around `libgtk-layer-shell.so.0` for Linux Wayland
//! compositors implementing `zwlr_layer_shell_v1` (Hyprland, Sway, Niri, etc.).

use std::ffi::{c_char, c_int, c_void, CString};

use libloading::Library;

use super::super::capture_bridge::CaptureRect;

const GTK_LAYER_SHELL_LAYER_OVERLAY: c_int = 3;
const GTK_LAYER_SHELL_KEYBOARD_MODE_NONE: c_int = 0;

const GTK_LAYER_SHELL_EDGE_LEFT: c_int = 0;
const GTK_LAYER_SHELL_EDGE_RIGHT: c_int = 1;
const GTK_LAYER_SHELL_EDGE_TOP: c_int = 2;
const GTK_LAYER_SHELL_EDGE_BOTTOM: c_int = 3;

const CANDIDATE_PATHS: &[&str] = &[
    "/usr/lib/libgtk-layer-shell.so.0",
    "/usr/lib64/libgtk-layer-shell.so.0",
    "/usr/lib/x86_64-linux-gnu/libgtk-layer-shell.so.0",
    "/usr/lib/aarch64-linux-gnu/libgtk-layer-shell.so.0",
    "libgtk-layer-shell.so.0",
];

type FnIsSupported = unsafe extern "C" fn() -> c_int;
type FnInitForWindow = unsafe extern "C" fn(*mut c_void);
type FnSetLayer = unsafe extern "C" fn(*mut c_void, c_int);
type FnSetKeyboardMode = unsafe extern "C" fn(*mut c_void, c_int);
type FnSetExclusiveZone = unsafe extern "C" fn(*mut c_void, c_int);
type FnSetAnchor = unsafe extern "C" fn(*mut c_void, c_int, c_int);
type FnSetMargin = unsafe extern "C" fn(*mut c_void, c_int, c_int);
type FnSetNamespace = unsafe extern "C" fn(*mut c_void, *const c_char);
type FnIsLayerWindow = unsafe extern "C" fn(*mut c_void) -> c_int;

pub struct LayerShellLib {
    _lib: Library,
    is_supported: FnIsSupported,
    init_for_window: FnInitForWindow,
    set_layer: FnSetLayer,
    set_keyboard_mode: FnSetKeyboardMode,
    set_exclusive_zone: FnSetExclusiveZone,
    set_anchor: FnSetAnchor,
    set_margin: FnSetMargin,
    set_namespace: FnSetNamespace,
    is_layer_window: FnIsLayerWindow,
}

// Safety: gtk-layer-shell symbols are only invoked on the GTK main thread.
unsafe impl Send for LayerShellLib {}

impl LayerShellLib {
    /// Attempts to dynamically load `libgtk-layer-shell.so.0` without panicking
    /// on minimal systems or non-Wayland sessions.
    pub fn try_load() -> Option<Self> {
        for path in CANDIDATE_PATHS {
            let Ok(lib) = (unsafe { Library::new(*path) }) else {
                continue;
            };
            unsafe {
                let (
                    Ok(is_supported),
                    Ok(init_for_window),
                    Ok(set_layer),
                    Ok(set_keyboard_mode),
                    Ok(set_exclusive_zone),
                    Ok(set_anchor),
                    Ok(set_margin),
                    Ok(set_namespace),
                    Ok(is_layer_window),
                ) = (
                    lib.get::<FnIsSupported>(b"gtk_layer_is_supported\0"),
                    lib.get::<FnInitForWindow>(b"gtk_layer_init_for_window\0"),
                    lib.get::<FnSetLayer>(b"gtk_layer_set_layer\0"),
                    lib.get::<FnSetKeyboardMode>(b"gtk_layer_set_keyboard_mode\0"),
                    lib.get::<FnSetExclusiveZone>(b"gtk_layer_set_exclusive_zone\0"),
                    lib.get::<FnSetAnchor>(b"gtk_layer_set_anchor\0"),
                    lib.get::<FnSetMargin>(b"gtk_layer_set_margin\0"),
                    lib.get::<FnSetNamespace>(b"gtk_layer_set_namespace\0"),
                    lib.get::<FnIsLayerWindow>(b"gtk_layer_is_layer_window\0"),
                )
                else {
                    continue;
                };

                let is_supported = *is_supported;
                let init_for_window = *init_for_window;
                let set_layer = *set_layer;
                let set_keyboard_mode = *set_keyboard_mode;
                let set_exclusive_zone = *set_exclusive_zone;
                let set_anchor = *set_anchor;
                let set_margin = *set_margin;
                let set_namespace = *set_namespace;
                let is_layer_window = *is_layer_window;

                return Some(Self {
                    _lib: lib,
                    is_supported,
                    init_for_window,
                    set_layer,
                    set_keyboard_mode,
                    set_exclusive_zone,
                    set_anchor,
                    set_margin,
                    set_namespace,
                    is_layer_window,
                });
            }
        }
        None
    }

    pub fn is_supported(&self) -> bool {
        unsafe { (self.is_supported)() != 0 }
    }

    /// Initializes and configures a GTK window pointer as a non-activating
    /// overlay layer-shell surface anchored to the target bounds.
    ///
    /// # Safety
    /// `gtk_window_ptr` must be a valid `GtkWindow*` on the GTK main thread.
    pub unsafe fn configure_overlay_window(
        &self,
        gtk_window_ptr: *mut c_void,
        bounds: Option<CaptureRect>,
    ) {
        if gtk_window_ptr.is_null() {
            return;
        }
        if (self.is_layer_window)(gtk_window_ptr) == 0 {
            (self.init_for_window)(gtk_window_ptr);
        }
        (self.set_layer)(gtk_window_ptr, GTK_LAYER_SHELL_LAYER_OVERLAY);
        (self.set_keyboard_mode)(gtk_window_ptr, GTK_LAYER_SHELL_KEYBOARD_MODE_NONE);
        (self.set_exclusive_zone)(gtk_window_ptr, -1);

        if let Ok(ns) = CString::new("kyaru-overlay") {
            (self.set_namespace)(gtk_window_ptr, ns.as_ptr());
        }

        for edge in [
            GTK_LAYER_SHELL_EDGE_LEFT,
            GTK_LAYER_SHELL_EDGE_RIGHT,
            GTK_LAYER_SHELL_EDGE_TOP,
            GTK_LAYER_SHELL_EDGE_BOTTOM,
        ] {
            (self.set_anchor)(gtk_window_ptr, edge, 1);
        }

        if let Some(b) = bounds {
            (self.set_margin)(gtk_window_ptr, GTK_LAYER_SHELL_EDGE_LEFT, b.x.max(0.0) as c_int);
            (self.set_margin)(gtk_window_ptr, GTK_LAYER_SHELL_EDGE_TOP, b.y.max(0.0) as c_int);
        }
    }
}
