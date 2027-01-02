//! Windows overlay input backend:
//! - Installs a lightweight `WH_MOUSE_LL` hook that swallows the configured
//!   mouse lookup button ONLY when over active overlay rects (passing through
//!   everywhere else).
//! - Polls modifier state and cursor position via `GetAsyncKeyState` / `GetCursorPos`.
//! - Dynamically toggles `WS_EX_TRANSPARENT` based on pointer-in-rect + lookup-key state.
//! - Supports the `keepCursorVisible` opt-in guard for games that hide the cursor.

use std::sync::{Arc, Mutex};
use std::thread;

use tauri::Manager;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MBUTTON, VK_MENU, VK_RMENU,
    VK_RSHIFT, VK_RWIN, VK_SHIFT, VK_XBUTTON1, VK_XBUTTON2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetCursorPos, GetMessageW, GetWindowLongPtrW,
    PostThreadMessageW, SetWindowsHookExW, ShowCursor, SetWindowLongPtrW, TranslateMessage,
    UnhookWindowsHookEx, GWL_EXSTYLE, HHOOK, MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_MBUTTONDOWN,
    WM_QUIT, WM_XBUTTONDOWN, WS_EX_TRANSPARENT,
};

use super::super::overlay::{LookupKey, OverlayPointerEvent};
use super::super::overlay_platform::OVERLAY_WINDOW_LABEL;
use super::{should_swallow_mouse_button, IntRect, OverlayInputBackend, OverlayInputState};

#[derive(Default)]
struct SharedHookState {
    visible: bool,
    lookup_key: LookupKey,
    bounds_x: f64,
    bounds_y: f64,
    hit_rects: Vec<IntRect>,
}

static GLOBAL_HOOK_STATE: std::sync::OnceLock<Arc<Mutex<SharedHookState>>> =
    std::sync::OnceLock::new();

fn shared_hook_state() -> &'static Arc<Mutex<SharedHookState>> {
    GLOBAL_HOOK_STATE.get_or_init(|| Arc::new(Mutex::new(SharedHookState::default())))
}

unsafe extern "system" fn mouse_ll_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let msg = wparam.0 as u32;
        let pressed = match msg {
            WM_MBUTTONDOWN => Some(LookupKey::MouseMiddle),
            WM_XBUTTONDOWN => {
                let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                let xbtn = ((info.mouseData >> 16) & 0xffff) as u16;
                if xbtn == 1 {
                    Some(LookupKey::MouseBack)
                } else if xbtn == 2 {
                    Some(LookupKey::MouseForward)
                } else {
                    None
                }
            }
            _ => None,
        };

        if let Some(btn) = pressed {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let guard = shared_hook_state()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.visible {
                let lx = f64::from(info.pt.x) - guard.bounds_x;
                let ly = f64::from(info.pt.y) - guard.bounds_y;
                if should_swallow_mouse_button(guard.lookup_key, btn, lx, ly, &guard.hit_rects) {
                    return LRESULT(1);
                }
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn is_vk_down(vk: u16) -> bool {
    unsafe { (GetAsyncKeyState(i32::from(vk)) as u16 & 0x8000) != 0 }
}

fn is_lookup_key_held(key: LookupKey) -> bool {
    match key {
        LookupKey::Shift => is_vk_down(VK_SHIFT.0) || is_vk_down(VK_LSHIFT.0) || is_vk_down(VK_RSHIFT.0),
        LookupKey::Ctrl => is_vk_down(VK_CONTROL.0),
        LookupKey::Alt => is_vk_down(VK_MENU.0) || is_vk_down(VK_LMENU.0) || is_vk_down(VK_RMENU.0),
        LookupKey::Meta => is_vk_down(VK_LWIN.0) || is_vk_down(VK_RWIN.0),
        LookupKey::MouseMiddle => is_vk_down(VK_MBUTTON.0),
        LookupKey::MouseBack => is_vk_down(VK_XBUTTON1.0),
        LookupKey::MouseForward => is_vk_down(VK_XBUTTON2.0),
    }
}

pub struct WindowsOverlayInputBackend {
    hook_thread_id: Option<u32>,
    hook_thread: Option<thread::JoinHandle<()>>,
    cursor_forced_visible: bool,
}

impl Default for WindowsOverlayInputBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsOverlayInputBackend {
    pub fn new() -> Self {
        Self {
            hook_thread_id: None,
            hook_thread: None,
            cursor_forced_visible: false,
        }
    }

    fn ensure_hook_started(&mut self) {
        if self.hook_thread.is_some() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = thread::spawn(move || unsafe {
            let tid = windows::Win32::System::Threading::GetCurrentThreadId();
            let hook: Result<HHOOK, _> = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_ll_proc), None, 0);
            let _ = tx.send(tid);
            if let Ok(h) = hook {
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWindowsHookEx(h);
            }
        });
        if let Ok(tid) = rx.recv() {
            self.hook_thread_id = Some(tid);
        }
        self.hook_thread = Some(handle);
    }

    fn stop_hook(&mut self) {
        if let Some(tid) = self.hook_thread_id.take() {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
        if let Some(handle) = self.hook_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for WindowsOverlayInputBackend {
    fn drop(&mut self) {
        self.stop_hook();
    }
}

impl OverlayInputBackend for WindowsOverlayInputBackend {
    fn apply_hit_regions(
        &mut self,
        state: &OverlayInputState,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<(), String> {
        {
            let mut guard = shared_hook_state()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.visible = state.visible;
            guard.lookup_key = state.lookup_key;
            guard.bounds_x = state.bounds.map(|b| b.x).unwrap_or(0.0);
            guard.bounds_y = state.bounds.map(|b| b.y).unwrap_or(0.0);
            guard.hit_rects = state.effective_rects.clone();
        }

        if state.visible {
            self.ensure_hook_started();
        }

        if state.visible && state.keep_cursor_visible && !self.cursor_forced_visible {
            unsafe {
                ShowCursor(true);
            }
            self.cursor_forced_visible = true;
        } else if (!state.visible || !state.keep_cursor_visible) && self.cursor_forced_visible {
            unsafe {
                ShowCursor(false);
            }
            self.cursor_forced_visible = false;
        }

        let Some(app) = app_handle else {
            return Ok(());
        };
        let Some(win) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
            return Ok(());
        };

        let transparent = state.allow_click_through && state.effective_rects.is_empty();
        if let Ok(raw_hwnd) = win.hwnd() {
            let hwnd = HWND(raw_hwnd.0);
            unsafe {
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let next_ex = if transparent {
                    ex | (WS_EX_TRANSPARENT.0 as isize)
                } else {
                    ex & !(WS_EX_TRANSPARENT.0 as isize)
                };
                if next_ex != ex {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
                }
            }
        }
        let _ = win.set_ignore_cursor_events(transparent);
        Ok(())
    }

    fn poll_pointer(&mut self, state: &OverlayInputState) -> Option<OverlayPointerEvent> {
        let mut pt = POINT::default();
        unsafe {
            GetCursorPos(&mut pt).ok()?;
        }
        let bounds_x = state.bounds.map(|b| b.x).unwrap_or(0.0);
        let bounds_y = state.bounds.map(|b| b.y).unwrap_or(0.0);
        let x = f64::from(pt.x) - bounds_x;
        let y = f64::from(pt.y) - bounds_y;
        let lookup_key_held = is_lookup_key_held(state.lookup_key);
        let button_down = is_vk_down(0x01 /* VK_LBUTTON */)
            || (state.lookup_key.is_mouse_button() && lookup_key_held);

        Some(OverlayPointerEvent {
            x,
            y,
            lookup_key_held,
            hovering: false,
            button_down,
        })
    }

    fn shutdown(&mut self) {
        self.stop_hook();
        if self.cursor_forced_visible {
            unsafe {
                ShowCursor(false);
            }
            self.cursor_forced_visible = false;
        }
    }
}
