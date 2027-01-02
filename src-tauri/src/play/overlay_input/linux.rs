//! Linux overlay input masking (`gdk_window_input_shape_combine_region` via
//! `dlopen` of `libgdk-3.so.0` + `libcairo.so.2`) and pointer/modifier polling
//! across Hyprland, Plasma/KWin, Niri, and X11.

use std::ffi::{c_int, c_uint, c_void};
use std::process::Command;

use gtk::glib::translate::ToGlibPtr;
use gtk::prelude::WidgetExt;
use libloading::Library;
use tauri::Manager;

use super::super::overlay::{LookupKey, OverlayPointerEvent};
use super::super::overlay_platform::OVERLAY_WINDOW_LABEL;
use super::{IntRect, OverlayInputBackend, OverlayInputState};

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct CairoRectangleInt {
    x: c_int,
    y: c_int,
    width: c_int,
    height: c_int,
}

type FnCairoRegionCreate = unsafe extern "C" fn() -> *mut c_void;
type FnCairoRegionUnionRectangle =
    unsafe extern "C" fn(*mut c_void, *const CairoRectangleInt) -> c_int;
type FnCairoRegionDestroy = unsafe extern "C" fn(*mut c_void);
type FnGdkWindowInputShapeCombineRegion =
    unsafe extern "C" fn(*mut c_void, *const c_void, c_int, c_int);

struct GdkInputShapeLib {
    _cairo: Library,
    _gdk: Library,
    region_create: FnCairoRegionCreate,
    region_union_rect: FnCairoRegionUnionRectangle,
    region_destroy: FnCairoRegionDestroy,
    combine_region: FnGdkWindowInputShapeCombineRegion,
}

unsafe impl Send for GdkInputShapeLib {}

impl GdkInputShapeLib {
    fn try_load() -> Option<Self> {
        let cairo = unsafe {
            Library::new("libcairo.so.2")
                .or_else(|_| Library::new("/usr/lib/libcairo.so.2"))
                .or_else(|_| Library::new("/usr/lib/x86_64-linux-gnu/libcairo.so.2"))
                .ok()?
        };
        let gdk = unsafe {
            Library::new("libgdk-3.so.0")
                .or_else(|_| Library::new("/usr/lib/libgdk-3.so.0"))
                .or_else(|_| Library::new("/usr/lib/x86_64-linux-gnu/libgdk-3.so.0"))
                .ok()?
        };
        unsafe {
            let region_create = *cairo
                .get::<FnCairoRegionCreate>(b"cairo_region_create\0")
                .ok()?;
            let region_union_rect = *cairo
                .get::<FnCairoRegionUnionRectangle>(b"cairo_region_union_rectangle\0")
                .ok()?;
            let region_destroy = *cairo
                .get::<FnCairoRegionDestroy>(b"cairo_region_destroy\0")
                .ok()?;
            let combine_region = *gdk
                .get::<FnGdkWindowInputShapeCombineRegion>(
                    b"gdk_window_input_shape_combine_region\0",
                )
                .ok()?;
            Some(Self {
                _cairo: cairo,
                _gdk: gdk,
                region_create,
                region_union_rect,
                region_destroy,
                combine_region,
            })
        }
    }

    unsafe fn apply(&self, gdk_window: *mut c_void, rects: &[IntRect]) {
        if gdk_window.is_null() {
            return;
        }
        let region = (self.region_create)();
        if region.is_null() {
            return;
        }
        for r in rects {
            let cr = CairoRectangleInt {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
            };
            let _ = (self.region_union_rect)(region, &cr);
        }
        // Passing an empty cairo_region_t makes the window fully click-through.
        (self.combine_region)(gdk_window, region, 0, 0);
        (self.region_destroy)(region);
    }
}

type FnXOpenDisplay = unsafe extern "C" fn(*const i8) -> *mut c_void;
type FnXCloseDisplay = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnXDefaultRootWindow = unsafe extern "C" fn(*mut c_void) -> usize;
type FnXQueryPointer = unsafe extern "C" fn(
    *mut c_void,
    usize,
    *mut usize,
    *mut usize,
    *mut c_int,
    *mut c_int,
    *mut c_int,
    *mut c_int,
    *mut c_uint,
) -> c_int;

// X11 pointer/modifier mask constants (from X11/X.h)
const X11_SHIFT_MASK: c_uint = 1 << 0;
const X11_CONTROL_MASK: c_uint = 1 << 2;
const X11_MOD1_MASK: c_uint = 1 << 3; // Alt
const X11_MOD4_MASK: c_uint = 1 << 6; // Super/Meta
const X11_BUTTON1_MASK: c_uint = 1 << 8;
const X11_BUTTON2_MASK: c_uint = 1 << 9; // Middle click

struct X11PointerFeed {
    _lib: Library,
    display: *mut c_void,
    root: usize,
    close_display: FnXCloseDisplay,
    query_pointer: FnXQueryPointer,
}

unsafe impl Send for X11PointerFeed {}

impl Drop for X11PointerFeed {
    fn drop(&mut self) {
        if !self.display.is_null() {
            unsafe {
                (self.close_display)(self.display);
            }
        }
    }
}

impl X11PointerFeed {
    fn try_open() -> Option<Self> {
        let lib = unsafe {
            Library::new("libX11.so.6")
                .or_else(|_| Library::new("/usr/lib/libX11.so.6"))
                .or_else(|_| Library::new("/usr/lib/x86_64-linux-gnu/libX11.so.6"))
                .ok()?
        };
        unsafe {
            let open_display = *lib.get::<FnXOpenDisplay>(b"XOpenDisplay\0").ok()?;
            let close_display = *lib.get::<FnXCloseDisplay>(b"XCloseDisplay\0").ok()?;
            let default_root = *lib
                .get::<FnXDefaultRootWindow>(b"XDefaultRootWindow\0")
                .ok()?;
            let query_pointer = *lib.get::<FnXQueryPointer>(b"XQueryPointer\0").ok()?;
            let display = open_display(std::ptr::null());
            if display.is_null() {
                return None;
            }
            let root = default_root(display);
            Some(Self {
                _lib: lib,
                display,
                root,
                close_display,
                query_pointer,
            })
        }
    }

    fn query(&self, lookup_key: LookupKey) -> Option<(f64, f64, bool, bool)> {
        let mut root_ret: usize = 0;
        let mut child_ret: usize = 0;
        let mut root_x: c_int = 0;
        let mut root_y: c_int = 0;
        let mut win_x: c_int = 0;
        let mut win_y: c_int = 0;
        let mut mask: c_uint = 0;
        let ok = unsafe {
            (self.query_pointer)(
                self.display,
                self.root,
                &mut root_ret,
                &mut child_ret,
                &mut root_x,
                &mut root_y,
                &mut win_x,
                &mut win_y,
                &mut mask,
            )
        };
        if ok == 0 {
            return None;
        }
        let lookup_held = match lookup_key {
            LookupKey::Shift => (mask & X11_SHIFT_MASK) != 0,
            LookupKey::Ctrl => (mask & X11_CONTROL_MASK) != 0,
            LookupKey::Alt => (mask & X11_MOD1_MASK) != 0,
            LookupKey::Meta => (mask & X11_MOD4_MASK) != 0,
            LookupKey::MouseMiddle => (mask & X11_BUTTON2_MASK) != 0,
            // X11 core mask only exposes buttons 1..=5; back/forward (8/9) require XI2.
            LookupKey::MouseBack | LookupKey::MouseForward => false,
        };
        let button_down = (mask & X11_BUTTON1_MASK) != 0 || (lookup_key.is_mouse_button() && lookup_held);
        Some((f64::from(root_x), f64::from(root_y), lookup_held, button_down))
    }
}

pub struct LinuxOverlayInputBackend {
    compositor: String,
    is_wayland: bool,
    x11: Option<X11PointerFeed>,
    last_x: f64,
    last_y: f64,
}

impl Default for LinuxOverlayInputBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxOverlayInputBackend {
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

        // X11 pointer query works directly on X11 and as a best-effort XWayland feed on Wayland.
        let x11 = if std::env::var_os("DISPLAY").is_some() {
            X11PointerFeed::try_open()
        } else {
            None
        };

        Self {
            compositor,
            is_wayland: wayland,
            x11,
            last_x: 0.0,
            last_y: 0.0,
        }
    }

    fn query_hyprland_cursorpos(&self) -> Option<(f64, f64)> {
        let out = Command::new("hyprctl")
            .args(["cursorpos", "-j"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
        Some((val.get("x")?.as_f64()?, val.get("y")?.as_f64()?))
    }

    fn to_local(&self, abs_x: f64, abs_y: f64, state: &OverlayInputState) -> (f64, f64) {
        if let Some(b) = state.bounds {
            (abs_x - b.x, abs_y - b.y)
        } else {
            (abs_x, abs_y)
        }
    }
}

impl OverlayInputBackend for LinuxOverlayInputBackend {
    fn apply_hit_regions(
        &mut self,
        state: &OverlayInputState,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<(), String> {
        let Some(app) = app_handle else {
            return Ok(());
        };
        let Some(win) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
            return Ok(());
        };
        let rects = if state.visible {
            state.effective_rects.clone()
        } else {
            Vec::new()
        };
        let allow_full = state.visible && !state.allow_click_through;
        let win_for_main = win.clone();
        let _ = app.run_on_main_thread(move || {
            if let Ok(gtk_win) = win_for_main.gtk_window() {
                if let Some(gdk_win) = gtk_win.window() {
                    if let Some(lib) = GdkInputShapeLib::try_load() {
                        let ptr: *mut gdk::ffi::GdkWindow = gdk_win.to_glib_none().0;
                        unsafe {
                            lib.apply(ptr.cast::<c_void>(), &rects);
                        }
                    }
                }
            }
            let _ = win_for_main.set_ignore_cursor_events(!allow_full && rects.is_empty());
        });
        Ok(())
    }

    fn poll_pointer(&mut self, state: &OverlayInputState) -> Option<OverlayPointerEvent> {
        // Mouse button lookup gating is unavailable on Wayland.
        let effective_key = if self.is_wayland && state.lookup_key.is_mouse_button() {
            LookupKey::Shift
        } else {
            state.lookup_key
        };

        let (abs_x, abs_y, lookup_key_held, button_down) = if self.compositor == "hyprland" {
            let pos = self
                .query_hyprland_cursorpos()
                .or_else(|| self.x11.as_ref()?.query(effective_key).map(|(x, y, _, _)| (x, y)));
            let (_, _, held, btn) = self
                .x11
                .as_ref()
                .and_then(|x| x.query(effective_key))
                .unwrap_or((0.0, 0.0, false, false));
            match pos {
                Some((x, y)) => (x, y, held, btn),
                None => (self.last_x, self.last_y, held, btn),
            }
        } else if let Some(x11) = &self.x11 {
            x11.query(effective_key)?
        } else {
            return None;
        };

        self.last_x = abs_x;
        self.last_y = abs_y;
        let (x, y) = self.to_local(abs_x, abs_y, state);
        Some(OverlayPointerEvent {
            x,
            y,
            lookup_key_held,
            hovering: false,
            button_down,
        })
    }
}
