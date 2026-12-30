//! Desktop system tray icon and configurable minimize-to-tray-on-close state.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(not(target_os = "android"))]
use tauri::menu::{MenuBuilder, MenuItemBuilder};
#[cfg(not(target_os = "android"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::AppHandle;
#[cfg(not(target_os = "android"))]
use tauri::Manager;

#[derive(Clone, Default)]
pub struct TrayMinimizeState {
    enabled: Arc<AtomicBool>,
}

impl TrayMinimizeState {
    pub fn new(initial: bool) -> Self {
        Self {
            enabled: Arc::new(AtomicBool::new(initial)),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_enabled(&self, value: bool) {
        self.enabled.store(value, Ordering::Relaxed);
    }
}

#[cfg(not(target_os = "android"))]
pub fn setup_system_tray(app: &AppHandle) -> Result<(), String> {
    let show_item = MenuItemBuilder::with_id("tray_show", "Show Kyaru")
        .build(app)
        .map_err(|e| format!("Build tray show item: {e}"))?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "Quit Kyaru")
        .build(app)
        .map_err(|e| format!("Build tray quit item: {e}"))?;
    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|e| format!("Build tray menu: {e}"))?;

    let mut builder = TrayIconBuilder::with_id("kyaru-tray")
        .tooltip("Kyaru")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "tray_quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder
        .build(app)
        .map_err(|e| format!("Build system tray: {e}"))?;
    Ok(())
}

#[cfg(target_os = "android")]
pub fn setup_system_tray(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}
