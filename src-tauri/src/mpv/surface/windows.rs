//! Windows native GPU underlay: child `HWND` + dedicated WGL OpenGL context +
//! `mpv_render_context` positioned underneath the transparent WebView2 surface
//! inside the Tauri v2 window.
//!
//! * Keeps native Windows DWM shadows and window decorations intact by toggling
//!   WebView2's `ICoreWebView2Controller2::SetDefaultBackgroundColor` to
//!   transparent (`A = 0`) while mounted and restoring an opaque dark surface
//!   (`A = 255, R = 18, G = 18, B = 24`) on unmount.
//! * Runs WGL context creation, `mpv_render_context_create`, and frame swaps on
//!   a dedicated render thread so the Win32 UI message loop stays responsive.
//! * Waits for the render thread's initialization handshake in `mount()` and
//!   cleans up both the child `HWND` and WebView2 background on failure so
//!   headless / software-GPU environments cleanly fall back to HTML5 `<video>`.

#![cfg(target_os = "windows")]

use std::ffi::{c_char, c_int, c_void};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread::{JoinHandle, ThreadId};
use std::time::Duration;

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller2, COREWEBVIEW2_COLOR,
};
use windows::core::{w, Interface, PCSTR, PCWSTR};
use windows::Win32::Foundation::{FreeLibrary, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC, HBRUSH, HDC};
use windows::Win32::Graphics::OpenGL::{
    wglCreateContext, wglDeleteContext, wglGetProcAddress, wglMakeCurrent, ChoosePixelFormat,
    SetPixelFormat, SwapBuffers, HGLRC, PFD_DOUBLEBUFFER, PFD_DRAW_TO_WINDOW, PFD_MAIN_PLANE,
    PFD_SUPPORT_OPENGL, PFD_TYPE_RGBA, PIXELFORMATDESCRIPTOR,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassExW, SetWindowPos, CS_OWNDC,
    HCURSOR, HICON, HWND_BOTTOM, SWP_NOACTIVATE, SWP_SHOWWINDOW, WINDOW_EX_STYLE, WNDCLASSEXW,
    WS_CHILD, WS_CLIPSIBLINGS, WS_DISABLED,
};

use crate::db::error::DbError;
use crate::mpv::ffi::{
    mpv_handle, mpv_opengl_fbo, mpv_opengl_init_params, mpv_render_context, mpv_render_param,
    LibMpv, MPV_RENDER_API_TYPE_OPENGL, MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_PARAM_FLIP_Y,
    MPV_RENDER_PARAM_INVALID, MPV_RENDER_PARAM_OPENGL_FBO, MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
    MPV_RENDER_UPDATE_FRAME,
};
use crate::mpv::surface::{NativeVideoSurface, SendMpvPtr, SurfaceRect};

const TRANSPARENT_WEBVIEW_BG: COREWEBVIEW2_COLOR = COREWEBVIEW2_COLOR {
    A: 0,
    R: 0,
    G: 0,
    B: 0,
};

const OPAQUE_WEBVIEW_BG: COREWEBVIEW2_COLOR = COREWEBVIEW2_COLOR {
    A: 255,
    R: 18,
    G: 18,
    B: 24,
};

static MAIN_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();

struct RenderSignal {
    needs_render: bool,
    resized: bool,
    shutdown: bool,
    phys_w: i32,
    phys_h: i32,
}

struct MountedState {
    child_hwnd: isize,
    signal: Arc<(Mutex<RenderSignal>, Condvar)>,
    render_thread: Option<JoinHandle<()>>,
}

pub struct WindowsWglSurface {
    mounted: Arc<AtomicBool>,
    state: Mutex<Option<MountedState>>,
}

impl WindowsWglSurface {
    pub fn new() -> Self {
        Self {
            mounted: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(None),
        }
    }
}

fn physical_coords(rect: SurfaceRect) -> (i32, i32, i32, i32) {
    let scale = if rect.dpr.is_finite() && rect.dpr > 0.0 {
        rect.dpr
    } else {
        1.0
    };
    let x = (rect.x.max(0.0) * scale).round() as i32;
    let y = (rect.y.max(0.0) * scale).round() as i32;
    let w = rect.physical_width().max(1);
    let h = rect.physical_height().max(1);
    (x, y, w, h)
}

fn validate_rect(rect: SurfaceRect) -> Result<(), DbError> {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
        || !rect.dpr.is_finite()
    {
        return Err(DbError::Validation(
            "Invalid non-finite surface rect for Windows WGL underlay".into(),
        ));
    }
    Ok(())
}

fn run_on_main_sync<T, F>(window: &WebviewWindow, f: F) -> Result<T, DbError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    if MAIN_THREAD_ID
        .get()
        .is_some_and(|id| *id == std::thread::current().id())
    {
        return Ok(f());
    }
    let (tx, rx) = mpsc::channel();
    window
        .run_on_main_thread(move || {
            let _ = MAIN_THREAD_ID.set(std::thread::current().id());
            let _ = tx.send(f());
        })
        .map_err(|e| {
            DbError::Validation(format!("Failed to dispatch to Windows main thread: {e}"))
        })?;
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| DbError::Validation("Windows main thread did not complete surface request".into()))
}

fn set_webview2_background_color_sync(
    window: &WebviewWindow,
    color: COREWEBVIEW2_COLOR,
) -> Result<(), DbError> {
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |wv| {
            let res = unsafe {
                wv.controller()
                    .cast::<ICoreWebView2Controller2>()
                    .and_then(|c2| c2.SetDefaultBackgroundColor(color))
                    .map_err(|e| format!("WebView2 SetDefaultBackgroundColor failed: {e}"))
            };
            let _ = tx.send(res);
        })
        .map_err(|e| DbError::Validation(format!("with_webview failed: {e}")))?;
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(msg)) => Err(DbError::Validation(msg)),
        Err(_) => Err(DbError::Validation(
            "Timed out waiting for WebView2 SetDefaultBackgroundColor".into(),
        )),
    }
}

fn restore_webview2_opaque_bg(window: &WebviewWindow) {
    let _ = window.with_webview(move |wv| {
        let _ = unsafe {
            wv.controller()
                .cast::<ICoreWebView2Controller2>()
                .and_then(|c2| c2.SetDefaultBackgroundColor(OPAQUE_WEBVIEW_BG))
        };
    });
}

fn destroy_child_hwnd(window: &WebviewWindow, child_hwnd_raw: isize) {
    if child_hwnd_raw == 0 {
        return;
    }
    let _ = run_on_main_sync(window, move || {
        let hwnd = HWND(child_hwnd_raw as *mut c_void);
        let _ = unsafe { DestroyWindow(hwnd) };
    });
}

unsafe extern "system" fn underlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

unsafe extern "C" fn resolve_wgl_proc_address(
    ctx: *mut c_void,
    name: *const c_char,
) -> *mut c_void {
    if name.is_null() {
        return std::ptr::null_mut();
    }
    if let Some(proc_fn) = wglGetProcAddress(PCSTR(name.cast())) {
        let addr = proc_fn as usize;
        // WGL returns sentinel values 0, 1, 2, 3, or -1 (usize::MAX) when a symbol
        // is not an extension (e.g., OpenGL 1.1 core functions in opengl32.dll).
        if addr > 3 && addr != usize::MAX {
            return addr as *mut c_void;
        }
    }
    if !ctx.is_null() {
        let module = HMODULE(ctx);
        if let Some(proc_fn) = GetProcAddress(module, PCSTR(name.cast())) {
            return proc_fn as usize as *mut c_void;
        }
    }
    std::ptr::null_mut()
}

unsafe extern "C" fn mpv_wgl_update_cb(cb_ctx: *mut c_void) {
    if cb_ctx.is_null() {
        return;
    }
    // SAFETY: `cb_ctx` was created from `Arc::into_raw` on the render thread and
    // stays alive until `render_context_set_update_callback(ctx, None, null)` and
    // `render_context_free(ctx)` complete.
    let pair = &*(cb_ctx as *const (Mutex<RenderSignal>, Condvar));
    if let Ok(mut guard) = pair.0.lock() {
        guard.needs_render = true;
        pair.1.notify_one();
    }
}

fn create_underlay_child_hwnd(
    window: &WebviewWindow,
    phys_x: i32,
    phys_y: i32,
    phys_w: i32,
    phys_h: i32,
) -> Result<isize, DbError> {
    let win_clone = window.clone();
    run_on_main_sync(window, move || {
        let parent_hwnd = win_clone
            .hwnd()
            .map_err(|e| DbError::Validation(format!("Win32 parent HWND unavailable: {e}")))?;
        let hmodule = unsafe { GetModuleHandleW(PCWSTR::null()) }
            .map_err(|e| DbError::Validation(format!("GetModuleHandleW failed: {e}")))?;
        let hinstance: HINSTANCE = hmodule.into();
        let class_name = w!("KyaruMpvUnderlayClass");

        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: CS_OWNDC,
            lpfnWndProc: Some(underlay_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinstance,
            hIcon: HICON::default(),
            hCursor: HCURSOR::default(),
            hbrBackground: HBRUSH::default(),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: class_name,
            hIconSm: HICON::default(),
        };
        // Ignore non-zero/already-registered errors; CreateWindowExW validates the class.
        let _ = unsafe { RegisterClassExW(&wc) };

        let child_hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                class_name,
                PCWSTR::null(),
                WS_CHILD | WS_CLIPSIBLINGS | WS_DISABLED,
                phys_x,
                phys_y,
                phys_w,
                phys_h,
                Some(parent_hwnd),
                None,
                Some(hinstance),
                None,
            )
        }
        .map_err(|e| {
            DbError::Validation(format!("CreateWindowExW for mpv WGL underlay failed: {e}"))
        })?;

        let _ = unsafe {
            SetWindowPos(
                child_hwnd,
                Some(HWND_BOTTOM),
                phys_x,
                phys_y,
                phys_w,
                phys_h,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
        };

        Ok(child_hwnd.0 as isize)
    })?
}

fn run_wgl_render_loop(
    child_hwnd_raw: isize,
    lib: Arc<LibMpv>,
    mpv_ptr: SendMpvPtr,
    signal: Arc<(Mutex<RenderSignal>, Condvar)>,
    init_tx: mpsc::Sender<Result<(), String>>,
) {
    let hwnd = HWND(child_hwnd_raw as *mut c_void);
    let hdc = unsafe { GetDC(Some(hwnd)) };
    if hdc.is_invalid() {
        let _ = init_tx.send(Err("GetDC failed for Windows WGL underlay HWND".into()));
        return;
    }

    let pfd = PIXELFORMATDESCRIPTOR {
        nSize: std::mem::size_of::<PIXELFORMATDESCRIPTOR>() as u16,
        nVersion: 1,
        dwFlags: PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER,
        iPixelType: PFD_TYPE_RGBA,
        cColorBits: 32,
        cDepthBits: 24,
        cStencilBits: 0,
        iLayerType: PFD_MAIN_PLANE.0 as u8,
        ..Default::default()
    };

    let pixel_format = unsafe { ChoosePixelFormat(hdc, &pfd) };
    if pixel_format == 0 {
        unsafe { ReleaseDC(Some(hwnd), hdc) };
        let _ = init_tx.send(Err("ChoosePixelFormat failed for Windows WGL underlay".into()));
        return;
    }
    if let Err(e) = unsafe { SetPixelFormat(hdc, pixel_format, &pfd) } {
        unsafe { ReleaseDC(Some(hwnd), hdc) };
        let _ = init_tx.send(Err(format!("SetPixelFormat failed: {e}")));
        return;
    }

    let hglrc = match unsafe { wglCreateContext(hdc) } {
        Ok(ctx) if !ctx.is_invalid() => ctx,
        Ok(_) => {
            unsafe { ReleaseDC(Some(hwnd), hdc) };
            let _ = init_tx.send(Err("wglCreateContext returned invalid HGLRC".into()));
            return;
        }
        Err(e) => {
            unsafe { ReleaseDC(Some(hwnd), hdc) };
            let _ = init_tx.send(Err(format!("wglCreateContext failed: {e}")));
            return;
        }
    };

    if let Err(e) = unsafe { wglMakeCurrent(hdc, hglrc) } {
        let _ = unsafe { wglDeleteContext(hglrc) };
        unsafe { ReleaseDC(Some(hwnd), hdc) };
        let _ = init_tx.send(Err(format!("wglMakeCurrent failed: {e}")));
        return;
    }

    let opengl32_name = w!("opengl32.dll");
    let (opengl32_mod, opengl32_owned) = match unsafe { GetModuleHandleW(opengl32_name) } {
        Ok(m) if !m.is_invalid() => (m, false),
        _ => match unsafe { LoadLibraryW(opengl32_name) } {
            Ok(m) if !m.is_invalid() => (m, true),
            _ => (HMODULE::default(), false),
        },
    };

    let mut gl_init = mpv_opengl_init_params {
        get_proc_address: Some(resolve_wgl_proc_address),
        get_proc_address_ctx: opengl32_mod.0,
    };
    let mut create_params = [
        mpv_render_param {
            type_: MPV_RENDER_PARAM_API_TYPE,
            data: MPV_RENDER_API_TYPE_OPENGL.as_ptr() as *mut c_void,
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
            data: (&mut gl_init as *mut mpv_opengl_init_params).cast(),
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_INVALID,
            data: std::ptr::null_mut(),
        },
    ];

    let mut render_ctx: *mut mpv_render_context = std::ptr::null_mut();
    let rc = unsafe {
        (lib.render_context_create)(&mut render_ctx, mpv_ptr.0, create_params.as_mut_ptr())
    };
    if rc < 0 || render_ctx.is_null() {
        let err_msg = format!(
            "mpv_render_context_create (WGL) failed ({rc}): {}",
            lib.err_to_string(rc)
        );
        let _ = unsafe { wglMakeCurrent(HDC::default(), HGLRC::default()) };
        let _ = unsafe { wglDeleteContext(hglrc) };
        unsafe { ReleaseDC(Some(hwnd), hdc) };
        if opengl32_owned && !opengl32_mod.is_invalid() {
            let _ = unsafe { FreeLibrary(opengl32_mod) };
        }
        let _ = init_tx.send(Err(err_msg));
        return;
    }

    let cb_raw = Arc::into_raw(Arc::clone(&signal)) as *mut c_void;
    unsafe {
        (lib.render_context_set_update_callback)(render_ctx, Some(mpv_wgl_update_cb), cb_raw);
    }

    let _ = init_tx.send(Ok(()));

    loop {
        let (should_render, w, h) = {
            let Ok(mut guard) = signal.0.lock() else {
                break;
            };
            while !guard.shutdown && !guard.needs_render && !guard.resized {
                match signal.1.wait(guard) {
                    Ok(g) => guard = g,
                    Err(poisoned) => {
                        guard = poisoned.into_inner();
                        guard.shutdown = true;
                        break;
                    }
                }
            }
            if guard.shutdown {
                break;
            }
            let do_render = guard.needs_render || guard.resized;
            guard.needs_render = false;
            guard.resized = false;
            (do_render, guard.phys_w.max(1), guard.phys_h.max(1))
        };

        if !should_render {
            continue;
        }

        let flags = unsafe { (lib.render_context_update)(render_ctx) };
        let _ = flags & MPV_RENDER_UPDATE_FRAME;

        let mut fbo = mpv_opengl_fbo {
            fbo: 0,
            w,
            h,
            internal_format: 0,
        };
        let mut flip_y: c_int = 1;
        let mut render_params = [
            mpv_render_param {
                type_: MPV_RENDER_PARAM_OPENGL_FBO,
                data: (&mut fbo as *mut mpv_opengl_fbo).cast(),
            },
            mpv_render_param {
                type_: MPV_RENDER_PARAM_FLIP_Y,
                data: (&mut flip_y as *mut c_int).cast(),
            },
            mpv_render_param {
                type_: MPV_RENDER_PARAM_INVALID,
                data: std::ptr::null_mut(),
            },
        ];

        let _ = unsafe { (lib.render_context_render)(render_ctx, render_params.as_mut_ptr()) };
        let _ = unsafe { SwapBuffers(hdc) };
        unsafe { (lib.render_context_report_swap)(render_ctx) };
    }

    // Shutdown: unregister callback before freeing render_ctx, then reclaim callback Arc
    // and release WGL/GDI/module handles.
    unsafe {
        (lib.render_context_set_update_callback)(render_ctx, None, std::ptr::null_mut());
        (lib.render_context_free)(render_ctx);
        let _ = Arc::from_raw(cb_raw as *const (Mutex<RenderSignal>, Condvar));
        let _ = wglMakeCurrent(HDC::default(), HGLRC::default());
        let _ = wglDeleteContext(hglrc);
        ReleaseDC(Some(hwnd), hdc);
        if opengl32_owned && !opengl32_mod.is_invalid() {
            let _ = FreeLibrary(opengl32_mod);
        }
    }
}

impl NativeVideoSurface for WindowsWglSurface {
    fn mount(
        &self,
        window: &WebviewWindow,
        lib: Arc<LibMpv>,
        mpv: *mut mpv_handle,
        rect: SurfaceRect,
    ) -> Result<(), DbError> {
        validate_rect(rect)?;
        if mpv.is_null() {
            return Err(DbError::Validation(
                "Cannot mount Windows WGL underlay with null mpv handle".into(),
            ));
        }

        let mut state_guard = self
            .state
            .lock()
            .map_err(|_| DbError::Validation("Windows WGL surface lock poisoned".into()))?;
        if state_guard.is_some() || self.mounted.load(Ordering::Acquire) {
            return Err(DbError::Validation(
                "Windows WGL underlay is already mounted".into(),
            ));
        }

        let (phys_x, phys_y, phys_w, phys_h) = physical_coords(rect);
        let child_hwnd = create_underlay_child_hwnd(window, phys_x, phys_y, phys_w, phys_h)?;

        if let Err(err) = set_webview2_background_color_sync(window, TRANSPARENT_WEBVIEW_BG) {
            destroy_child_hwnd(window, child_hwnd);
            return Err(err);
        }

        let signal = Arc::new((
            Mutex::new(RenderSignal {
                needs_render: true,
                resized: false,
                shutdown: false,
                phys_w,
                phys_h,
            }),
            Condvar::new(),
        ));
        let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
        let thread_signal = Arc::clone(&signal);
        let mpv_ptr = SendMpvPtr(mpv);

        let render_thread = match std::thread::Builder::new()
            .name("kyaru-mpv-wgl".into())
            .spawn(move || {
                run_wgl_render_loop(child_hwnd, lib, mpv_ptr, thread_signal, init_tx);
            }) {
            Ok(jh) => jh,
            Err(e) => {
                destroy_child_hwnd(window, child_hwnd);
                restore_webview2_opaque_bg(window);
                return Err(DbError::Validation(format!(
                    "Failed to spawn Windows WGL render thread: {e}"
                )));
            }
        };

        let init_result = match init_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(res) => res,
            Err(_) => Err("Timed out waiting for Windows WGL render thread initialization".into()),
        };

        if let Err(err_msg) = init_result {
            if let Ok(mut guard) = signal.0.lock() {
                guard.shutdown = true;
                signal.1.notify_all();
            }
            let _ = render_thread.join();
            destroy_child_hwnd(window, child_hwnd);
            restore_webview2_opaque_bg(window);
            return Err(DbError::Validation(err_msg));
        }

        *state_guard = Some(MountedState {
            child_hwnd,
            signal,
            render_thread: Some(render_thread),
        });
        self.mounted.store(true, Ordering::Release);
        Ok(())
    }

    fn set_rect(&self, window: &WebviewWindow, rect: SurfaceRect) -> Result<(), DbError> {
        validate_rect(rect)?;
        let (phys_x, phys_y, phys_w, phys_h) = physical_coords(rect);

        let child_hwnd_raw = {
            let guard = self
                .state
                .lock()
                .map_err(|_| DbError::Validation("Windows WGL surface lock poisoned".into()))?;
            let Some(st) = guard.as_ref() else {
                return Ok(());
            };
            if let Ok(mut sig) = st.signal.0.lock() {
                sig.phys_w = phys_w;
                sig.phys_h = phys_h;
                sig.resized = true;
                sig.needs_render = true;
                st.signal.1.notify_one();
            }
            st.child_hwnd
        };

        let _ = window.run_on_main_thread(move || {
            let hwnd = HWND(child_hwnd_raw as *mut c_void);
            let _ = unsafe {
                SetWindowPos(
                    hwnd,
                    Some(HWND_BOTTOM),
                    phys_x,
                    phys_y,
                    phys_w,
                    phys_h,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )
            };
        });
        Ok(())
    }

    fn unmount(&self, window: &WebviewWindow) -> Result<(), DbError> {
        self.mounted.store(false, Ordering::Release);
        let taken = self
            .state
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());

        if let Some(mut st) = taken {
            if let Ok(mut sig) = st.signal.0.lock() {
                sig.shutdown = true;
                st.signal.1.notify_all();
            }
            if let Some(jh) = st.render_thread.take() {
                let _ = jh.join();
            }
            destroy_child_hwnd(window, st.child_hwnd);
            restore_webview2_opaque_bg(window);
        }
        Ok(())
    }

    fn is_mounted(&self) -> bool {
        self.mounted.load(Ordering::Acquire)
    }

    fn is_supported(&self) -> bool {
        true
    }

    fn backend_name(&self) -> &'static str {
        "windows-wgl"
    }
}
