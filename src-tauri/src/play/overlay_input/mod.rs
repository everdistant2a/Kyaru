//! Native OS overlay click-through hit masking, modifier/mouse-button gating,
//! and pointer event feed.
//!
//! - **Linux:** applies per-rect input masks via `gdk_window_input_shape_combine_region`
//!   (empty region = full click-through; union of active rects when lookup key is held
//!   or a popup/menu is open) and reads pointer/modifier state from Hyprland/Plasma/Niri/X11.
//! - **Windows:** installs a lightweight `WH_MOUSE_LL` / modifier monitor that swallows
//!   configured mouse lookup button presses ONLY over overlay hit rects, toggles
//!   `WS_EX_TRANSPARENT` dynamically, and supports the `keepCursorVisible` opt-in guard.
//! - **macOS / Android / other:** compile-safe no-op stub (`unsupported.rs`).

use tokio::sync::broadcast;

use super::capture_bridge::CaptureRect;
use super::overlay::{LookupKey, OverlayPixelRect, OverlayPointerEvent};

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
pub mod unsupported;
#[cfg(target_os = "windows")]
pub mod windows;

/// Integer pixel rectangle used by native region APIs (`cairo_rectangle_int_t` / Win32 `RECT`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl IntRect {
    pub fn right(self) -> i32 {
        self.x.saturating_add(self.width)
    }

    pub fn bottom(self) -> i32 {
        self.y.saturating_add(self.height)
    }

    pub fn contains_point(self, x: f64, y: f64) -> bool {
        x.is_finite()
            && y.is_finite()
            && x >= f64::from(self.x)
            && y >= f64::from(self.y)
            && x < f64::from(self.right())
            && y < f64::from(self.bottom())
    }

    pub fn intersects_or_touches(self, other: Self) -> bool {
        self.x <= other.right()
            && other.x <= self.right()
            && self.y <= other.bottom()
            && other.y <= self.bottom()
    }

    pub fn bounding_union(self, other: Self) -> Self {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = self.right().max(other.right());
        let y1 = self.bottom().max(other.bottom());
        Self {
            x: x0,
            y: y0,
            width: x1.saturating_sub(x0),
            height: y1.saturating_sub(y0),
        }
    }

    pub fn contains_rect(self, other: Self) -> bool {
        self.x <= other.x
            && self.y <= other.y
            && self.right() >= other.right()
            && self.bottom() >= other.bottom()
    }
}

/// Filters invalid/non-positive rectangles, rounds outward to integer pixels,
/// optionally clips against `bounds`, and drops rects fully contained by another.
pub fn sanitize_and_clip_rects(
    rects: &[OverlayPixelRect],
    bounds: Option<CaptureRect>,
) -> Vec<IntRect> {
    let clip = bounds.and_then(|b| {
        if !b.x.is_finite()
            || !b.y.is_finite()
            || !b.width.is_finite()
            || !b.height.is_finite()
            || b.width < 1.0
            || b.height < 1.0
        {
            return None;
        }
        Some(IntRect {
            x: 0,
            y: 0,
            width: b.width.ceil() as i32,
            height: b.height.ceil() as i32,
        })
    });

    let mut out: Vec<IntRect> = Vec::with_capacity(rects.len());
    for r in rects {
        if !r.x.is_finite() || !r.y.is_finite() || !r.width.is_finite() || !r.height.is_finite() {
            continue;
        }
        if r.width <= 0.0 || r.height <= 0.0 {
            continue;
        }
        let x0 = r.x.floor() as i32;
        let y0 = r.y.floor() as i32;
        let x1 = (r.x + r.width).ceil() as i32;
        let y1 = (r.y + r.height).ceil() as i32;

        let (cx0, cy0, cx1, cy1) = if let Some(c) = clip {
            (
                x0.max(c.x),
                y0.max(c.y),
                x1.min(c.right()),
                y1.min(c.bottom()),
            )
        } else {
            (x0, y0, x1, y1)
        };

        let width = cx1.saturating_sub(cx0);
        let height = cy1.saturating_sub(cy0);
        if width <= 0 || height <= 0 {
            continue;
        }

        let candidate = IntRect {
            x: cx0,
            y: cy0,
            width,
            height,
        };
        if out.iter().any(|existing| existing.contains_rect(candidate)) {
            continue;
        }
        out.retain(|existing| !candidate.contains_rect(*existing));
        out.push(candidate);
    }

    out
}

/// Computes the exact active hit-region rectangles to apply to the native OS
/// overlay window.
///
/// - When `allow_click_through == false`, the entire overlay bounds (or sanitized
///   rects if bounds are unknown) accept input.
/// - When `allow_click_through == true` and either `lookup_key_held` or `popup_open`,
///   only the sanitized/clipped union of active rects accepts input.
/// - Otherwise returns an empty list (full click-through to the game underneath).
pub fn compute_effective_hit_rects(
    rects: &[OverlayPixelRect],
    allow_click_through: bool,
    lookup_key_held: bool,
    popup_open: bool,
    bounds: Option<CaptureRect>,
) -> Vec<IntRect> {
    if !allow_click_through {
        if let Some(b) = bounds {
            if b.width.is_finite() && b.height.is_finite() && b.width >= 1.0 && b.height >= 1.0 {
                return vec![IntRect {
                    x: 0,
                    y: 0,
                    width: b.width.ceil() as i32,
                    height: b.height.ceil() as i32,
                }];
            }
        }
        return sanitize_and_clip_rects(rects, bounds);
    }

    if lookup_key_held || popup_open {
        return sanitize_and_clip_rects(rects, bounds);
    }

    Vec::new()
}

/// Returns `true` when `(x, y)` lies inside any of `rects`.
pub fn point_in_rects(x: f64, y: f64, rects: &[IntRect]) -> bool {
    rects.iter().any(|r| r.contains_point(x, y))
}

/// Returns `true` when a low-level mouse button hook (Windows `WH_MOUSE_LL`)
/// should swallow `pressed_button`. Only swallows when it matches the
/// configured mouse lookup key AND the pointer is over an active overlay rect.
pub fn should_swallow_mouse_button(
    configured_key: LookupKey,
    pressed_button: LookupKey,
    x: f64,
    y: f64,
    hit_rects: &[IntRect],
) -> bool {
    configured_key.is_mouse_button()
        && configured_key == pressed_button
        && point_in_rects(x, y, hit_rects)
}

/// Snapshot passed to the native input backend whenever hit regions, lookup key,
/// or window visibility changes.
#[derive(Debug, Clone, PartialEq)]
pub struct OverlayInputState {
    pub visible: bool,
    pub allow_click_through: bool,
    pub lookup_key: LookupKey,
    pub keep_cursor_visible: bool,
    pub bounds: Option<CaptureRect>,
    pub raw_rects: Vec<OverlayPixelRect>,
    pub effective_rects: Vec<IntRect>,
}

/// Platform-specific backend for applying click-through hit masks and polling
/// modifier/pointer input.
pub trait OverlayInputBackend: Send {
    fn apply_hit_regions(
        &mut self,
        state: &OverlayInputState,
        app_handle: Option<&tauri::AppHandle>,
    ) -> Result<(), String>;

    fn poll_pointer(&mut self, state: &OverlayInputState) -> Option<OverlayPointerEvent>;

    fn shutdown(&mut self) {}
}

/// Stateful coordinator managing active overlay hit rects, lookup-key state,
/// and the `kyaru://play-overlay-pointer` broadcast stream.
pub struct OverlayInputManager {
    app_handle: Option<tauri::AppHandle>,
    backend: Box<dyn OverlayInputBackend>,
    visible: bool,
    allow_click_through: bool,
    lookup_key: LookupKey,
    keep_cursor_visible: bool,
    os_lookup_key_held: bool,
    gamepad_lookup_held: bool,
    bounds: Option<CaptureRect>,
    raw_rects: Vec<OverlayPixelRect>,
    last_pointer: OverlayPointerEvent,
    pointer_tx: broadcast::Sender<OverlayPointerEvent>,
}

impl Default for OverlayInputManager {
    fn default() -> Self {
        Self::new()
    }
}

impl OverlayInputManager {
    pub fn new() -> Self {
        let backend: Box<dyn OverlayInputBackend> = {
            #[cfg(target_os = "linux")]
            {
                Box::new(linux::LinuxOverlayInputBackend::new())
            }
            #[cfg(target_os = "windows")]
            {
                Box::new(windows::WindowsOverlayInputBackend::new())
            }
            #[cfg(not(any(target_os = "linux", target_os = "windows")))]
            {
                Box::new(unsupported::UnsupportedOverlayInputBackend::new())
            }
        };
        Self::with_backend(backend)
    }

    pub fn with_backend(backend: Box<dyn OverlayInputBackend>) -> Self {
        let (pointer_tx, _) = broadcast::channel(64);
        Self {
            app_handle: None,
            backend,
            visible: false,
            allow_click_through: true,
            lookup_key: LookupKey::Shift,
            keep_cursor_visible: false,
            os_lookup_key_held: false,
            gamepad_lookup_held: false,
            bounds: None,
            raw_rects: Vec::new(),
            last_pointer: OverlayPointerEvent {
                x: 0.0,
                y: 0.0,
                lookup_key_held: false,
                hovering: false,
                button_down: false,
            },
            pointer_tx,
        }
    }

    pub fn set_app_handle(&mut self, handle: tauri::AppHandle) {
        self.app_handle = Some(handle);
    }

    pub fn subscribe_pointer(&self) -> broadcast::Receiver<OverlayPointerEvent> {
        self.pointer_tx.subscribe()
    }

    pub fn last_pointer(&self) -> OverlayPointerEvent {
        self.last_pointer
    }

    pub fn set_visible(&mut self, visible: bool, bounds: Option<CaptureRect>) {
        self.visible = visible;
        if bounds.is_some() {
            self.bounds = bounds;
        }
        let _ = self.apply_now();
    }

    pub fn configure(&mut self, lookup_key: LookupKey, keep_cursor_visible: bool) {
        self.lookup_key = lookup_key;
        self.keep_cursor_visible = keep_cursor_visible;
        let _ = self.apply_now();
    }

    /// Updates the gamepad lookup-button hold state (e.g. holding `L4` on Steam Deck),
    /// combining it with the OS keyboard/mouse lookup key, re-applying OS hit masks,
    /// and broadcasting an [`OverlayPointerEvent`] on change.
    pub fn set_gamepad_lookup_held(&mut self, held: bool) -> Option<OverlayPointerEvent> {
        self.gamepad_lookup_held = held;
        let effective_held = self.os_lookup_key_held || self.gamepad_lookup_held;
        if effective_held == self.last_pointer.lookup_key_held {
            return None;
        }
        self.last_pointer.lookup_key_held = effective_held;
        if self.visible {
            let _ = self.apply_now();
        }
        let _ = self.pointer_tx.send(self.last_pointer);
        Some(self.last_pointer)
    }

    pub fn set_hit_regions(
        &mut self,
        rects: Vec<OverlayPixelRect>,
        allow_click_through: bool,
    ) -> Result<Vec<IntRect>, String> {
        self.raw_rects = rects;
        self.allow_click_through = allow_click_through;
        self.apply_now()
    }

    pub fn current_state(&self) -> OverlayInputState {
        let effective_rects = compute_effective_hit_rects(
            &self.raw_rects,
            self.allow_click_through,
            self.last_pointer.lookup_key_held,
            !self.allow_click_through,
            self.bounds,
        );
        OverlayInputState {
            visible: self.visible,
            allow_click_through: self.allow_click_through,
            lookup_key: self.lookup_key,
            keep_cursor_visible: self.keep_cursor_visible,
            bounds: self.bounds,
            raw_rects: self.raw_rects.clone(),
            effective_rects,
        }
    }

    fn apply_now(&mut self) -> Result<Vec<IntRect>, String> {
        let state = self.current_state();
        self.backend
            .apply_hit_regions(&state, self.app_handle.as_ref())?;
        Ok(state.effective_rects)
    }

    /// Polls the OS backend for pointer/modifier updates, re-applies hit masks
    /// if `lookup_key_held` changed, and emits `OverlayPointerEvent` on change.
    pub fn poll_and_emit(&mut self) -> Option<OverlayPointerEvent> {
        if !self.visible {
            return None;
        }
        let state = self.current_state();
        let ev = self.backend.poll_pointer(&state)?;
        self.os_lookup_key_held = ev.lookup_key_held;
        let sanitized_rects = sanitize_and_clip_rects(&self.raw_rects, self.bounds);
        let hovering = point_in_rects(ev.x, ev.y, &sanitized_rects);
        let next = OverlayPointerEvent {
            hovering,
            lookup_key_held: self.os_lookup_key_held || self.gamepad_lookup_held,
            ..ev
        };
        let key_changed = next.lookup_key_held != self.last_pointer.lookup_key_held;
        let changed = next != self.last_pointer;
        self.last_pointer = next;

        if key_changed {
            let _ = self.apply_now();
        }
        if changed {
            let _ = self.pointer_tx.send(next);
            return Some(next);
        }
        None
    }

    pub fn shutdown(&mut self) {
        self.visible = false;
        self.backend.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct FakeInputBackend {
        applied: Arc<Mutex<Vec<OverlayInputState>>>,
        next_pointer: Arc<Mutex<Option<OverlayPointerEvent>>>,
    }

    impl OverlayInputBackend for FakeInputBackend {
        fn apply_hit_regions(
            &mut self,
            state: &OverlayInputState,
            _app_handle: Option<&tauri::AppHandle>,
        ) -> Result<(), String> {
            self.applied.lock().unwrap().push(state.clone());
            Ok(())
        }

        fn poll_pointer(&mut self, _state: &OverlayInputState) -> Option<OverlayPointerEvent> {
            *self.next_pointer.lock().unwrap()
        }
    }

    #[test]
    fn sanitize_and_clip_rects_drops_invalid_clips_to_bounds_and_dedups_contained() {
        let bounds = Some(CaptureRect {
            x: 100.0,
            y: 50.0,
            width: 1000.0,
            height: 600.0,
        });
        let rects = vec![
            OverlayPixelRect {
                x: f64::NAN,
                y: 0.0,
                width: 100.0,
                height: 50.0,
            },
            OverlayPixelRect {
                x: -20.0,
                y: 580.0,
                width: 220.0,
                height: 100.0,
            },
            // Fully contained inside the rect above after clipping
            OverlayPixelRect {
                x: 10.0,
                y: 585.0,
                width: 50.0,
                height: 10.0,
            },
            // Completely outside bounds
            OverlayPixelRect {
                x: 1200.0,
                y: 10.0,
                width: 100.0,
                height: 50.0,
            },
        ];

        let result = sanitize_and_clip_rects(&rects, bounds);
        assert_eq!(
            result,
            vec![IntRect {
                x: 0,
                y: 580,
                width: 200,
                height: 20,
            }]
        );
    }

    #[test]
    fn effective_hit_rects_respects_click_through_lookup_key_and_popup_state() {
        let bounds = Some(CaptureRect {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 720.0,
        });
        let rects = vec![OverlayPixelRect {
            x: 100.0,
            y: 500.0,
            width: 400.0,
            height: 120.0,
        }];

        // Click-through on, no key held, no popup -> empty (full click-through)
        assert!(compute_effective_hit_rects(&rects, true, false, false, bounds).is_empty());

        // Click-through on, lookup key held -> active rect union
        let held = compute_effective_hit_rects(&rects, true, true, false, bounds);
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].width, 400);

        // Click-through on, popup open -> active rect union
        let popup = compute_effective_hit_rects(&rects, true, false, true, bounds);
        assert_eq!(popup, held);

        // Click-through disabled -> full window rect
        let full = compute_effective_hit_rects(&rects, false, false, false, bounds);
        assert_eq!(
            full,
            vec![IntRect {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            }]
        );
    }

    #[test]
    fn swallow_mouse_button_only_triggers_for_matching_button_inside_hit_rect() {
        let rects = vec![IntRect {
            x: 100,
            y: 500,
            width: 300,
            height: 80,
        }];
        assert!(should_swallow_mouse_button(
            LookupKey::MouseMiddle,
            LookupKey::MouseMiddle,
            150.0,
            520.0,
            &rects
        ));
        assert!(!should_swallow_mouse_button(
            LookupKey::MouseMiddle,
            LookupKey::MouseMiddle,
            50.0,
            50.0,
            &rects
        ));
        assert!(!should_swallow_mouse_button(
            LookupKey::MouseMiddle,
            LookupKey::MouseBack,
            150.0,
            520.0,
            &rects
        ));
        assert!(!should_swallow_mouse_button(
            LookupKey::Shift,
            LookupKey::MouseMiddle,
            150.0,
            520.0,
            &rects
        ));
    }

    #[test]
    fn manager_reapplies_hit_regions_and_emits_pointer_when_lookup_key_changes() {
        let applied = Arc::new(Mutex::new(Vec::new()));
        let next_pointer = Arc::new(Mutex::new(None));
        let mut mgr = OverlayInputManager::with_backend(Box::new(FakeInputBackend {
            applied: Arc::clone(&applied),
            next_pointer: Arc::clone(&next_pointer),
        }));
        mgr.set_visible(
            true,
            Some(CaptureRect {
                x: 0.0,
                y: 0.0,
                width: 1280.0,
                height: 720.0,
            }),
        );
        mgr.set_hit_regions(
            vec![OverlayPixelRect {
                x: 200.0,
                y: 400.0,
                width: 300.0,
                height: 100.0,
            }],
            true,
        )
        .unwrap();
        assert!(applied.lock().unwrap().last().unwrap().effective_rects.is_empty());

        *next_pointer.lock().unwrap() = Some(OverlayPointerEvent {
            x: 250.0,
            y: 450.0,
            lookup_key_held: true,
            hovering: false,
            button_down: false,
        });
        let emitted = mgr.poll_and_emit().expect("should emit pointer update");
        assert!(emitted.hovering);
        assert!(emitted.lookup_key_held);
        assert_eq!(applied.lock().unwrap().last().unwrap().effective_rects.len(), 1);
    }

    #[test]
    fn gamepad_lookup_hold_opens_hit_regions_and_emits_pointer_updates() {
        let applied = Arc::new(Mutex::new(Vec::new()));
        let next_pointer = Arc::new(Mutex::new(Some(OverlayPointerEvent {
            x: 250.0,
            y: 450.0,
            lookup_key_held: false,
            hovering: false,
            button_down: false,
        })));
        let mut mgr = OverlayInputManager::with_backend(Box::new(FakeInputBackend {
            applied: Arc::clone(&applied),
            next_pointer: Arc::clone(&next_pointer),
        }));
        mgr.set_visible(
            true,
            Some(CaptureRect {
                x: 0.0,
                y: 0.0,
                width: 1280.0,
                height: 720.0,
            }),
        );
        mgr.set_hit_regions(
            vec![OverlayPixelRect {
                x: 200.0,
                y: 400.0,
                width: 300.0,
                height: 100.0,
            }],
            true,
        )
        .unwrap();
        assert!(applied.lock().unwrap().last().unwrap().effective_rects.is_empty());

        let held_ev = mgr
            .set_gamepad_lookup_held(true)
            .expect("gamepad lookup press should emit pointer event");
        assert!(held_ev.lookup_key_held);
        assert_eq!(applied.lock().unwrap().last().unwrap().effective_rects.len(), 1);

        // OS poll with keyboard Shift not held must preserve gamepad lookup hold
        let polled = mgr.poll_and_emit().expect("pointer coordinates updated");
        assert!(polled.lookup_key_held);

        let released_ev = mgr
            .set_gamepad_lookup_held(false)
            .expect("gamepad lookup release should emit pointer event");
        assert!(!released_ev.lookup_key_held);
        assert!(applied.lock().unwrap().last().unwrap().effective_rects.is_empty());
    }
}
