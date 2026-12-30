//! Linux X11 / XWayland capture driver using pure-Rust `x11rb`.
//!
//! Enumerates top-level windows via `_NET_CLIENT_LIST_STACKING` (skipping our
//! own PID and tiny `< 80x60` helper windows) and RandR outputs, capturing
//! RGBA8 frames via `GetImage` with zero C/libxcb build dependencies.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use super::ids::{format_source_id, parse_source_id, CapturePlatform, CaptureSourceKind};
use super::pixels::{convert_stride_to_rgba, CaptureRect, PixelOrder};
use super::{
    build_frame, CaptureBackend, CaptureCapabilities, CaptureError, CaptureFrame,
    CapturePermission, CaptureRequest, CaptureResult, CaptureSource,
};

pub const MIN_WINDOW_W: u32 = 80;
pub const MIN_WINDOW_H: u32 = 60;

#[cfg(target_os = "linux")]
pub use backend::X11Capture;

#[cfg(target_os = "linux")]
mod backend {
    use super::*;
    use std::time::Instant;
    use x11rb::connection::Connection;
    use x11rb::protocol::randr::ConnectionExt as RandrExt;
    use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt, ImageFormat, Window};
    use x11rb::rust_connection::RustConnection;

    pub struct X11Capture {
        conn: RustConnection,
        screen_num: usize,
        root: Window,
        atom_client_list: Atom,
        atom_wm_name: Atom,
        atom_net_wm_name: Atom,
        atom_net_wm_pid: Atom,
        atom_utf8_string: Atom,
        self_pid: u32,
    }

    impl X11Capture {
        pub fn connect() -> Result<Self, String> {
            let (conn, screen_num) =
                RustConnection::connect(None).map_err(|e| format!("X11 connect failed: {e}"))?;
            let root = conn.setup().roots[screen_num].root;
            let intern = |name: &[u8]| -> Result<Atom, String> {
                conn.intern_atom(false, name)
                    .map_err(|e| e.to_string())?
                    .reply()
                    .map(|r| r.atom)
                    .map_err(|e| e.to_string())
            };
            Ok(Self {
                atom_client_list: intern(b"_NET_CLIENT_LIST_STACKING")?,
                atom_wm_name: AtomEnum::WM_NAME.into(),
                atom_net_wm_name: intern(b"_NET_WM_NAME")?,
                atom_net_wm_pid: intern(b"_NET_WM_PID")?,
                atom_utf8_string: intern(b"UTF8_STRING")?,
                conn,
                screen_num,
                root,
                self_pid: std::process::id(),
            })
        }

        fn read_string_prop(&self, win: Window, prop: Atom, ty: Atom) -> Option<String> {
            let reply = self
                .conn
                .get_property(false, win, prop, ty, 0, 1024)
                .ok()?
                .reply()
                .ok()?;
            if reply.value.is_empty() {
                return None;
            }
            let text = String::from_utf8_lossy(&reply.value)
                .trim_matches('\0')
                .trim()
                .to_string();
            (!text.is_empty()).then_some(text)
        }

        fn read_wm_class(&self, win: Window) -> Option<String> {
            let reply = self
                .conn
                .get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 256)
                .ok()?
                .reply()
                .ok()?;
            let parts: Vec<&[u8]> = reply.value.split(|&b| b == 0).filter(|s| !s.is_empty()).collect();
            let chosen = parts.last().or_else(|| parts.first())?;
            let s = String::from_utf8_lossy(chosen).trim().to_string();
            (!s.is_empty()).then_some(s)
        }

        fn read_pid(&self, win: Window) -> Option<u32> {
            let reply = self
                .conn
                .get_property(false, win, self.atom_net_wm_pid, AtomEnum::CARDINAL, 0, 1)
                .ok()?
                .reply()
                .ok()?;
            let pid = reply.value32()?.next().filter(|&p| p > 0);
            pid
        }

        fn window_bounds(&self, win: Window) -> Option<CaptureRect> {
            let geom = self.conn.get_geometry(win).ok()?.reply().ok()?;
            let trans = self
                .conn
                .translate_coordinates(win, self.root, 0, 0)
                .ok()?
                .reply()
                .ok()?;
            Some(CaptureRect {
                x: f64::from(trans.dst_x),
                y: f64::from(trans.dst_y),
                width: f64::from(geom.width),
                height: f64::from(geom.height),
            })
        }

        fn capture_drawable(
            &self,
            drawable: Window,
            x: i16,
            y: i16,
            width: u16,
            height: u16,
        ) -> CaptureResult<(u32, u32, Vec<u8>)> {
            let img = self
                .conn
                .get_image(ImageFormat::Z_PIXMAP, drawable, x, y, width, height, u32::MAX)
                .map_err(|e| CaptureError::new("x11", format!("GetImage request failed: {e}")))?
                .reply()
                .map_err(|e| CaptureError::new("x11", format!("GetImage reply failed: {e}")))?;
            let w = u32::from(width);
            let h = u32::from(height);
            let stride = (w as usize) * 4;
            let (_, _, rgba) = convert_stride_to_rgba(
                &img.data,
                w,
                h,
                stride,
                PixelOrder::Bgrx,
                None,
            )
            .ok_or_else(|| CaptureError::new("x11", "Unexpected X11 pixel buffer dimensions"))?;
            Ok((w, h, rgba))
        }
    }

    impl CaptureBackend for X11Capture {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "x11".to_string(),
                enumeration: true,
                system_picker_required: false,
                retained_session: false,
            }
        }

        fn permission(&self) -> CapturePermission {
            CapturePermission::Granted
        }

        fn request_permission(&mut self) -> bool {
            true
        }

        fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
            let mut out = Vec::new();
            // 1. RandR monitors / displays
            if let Ok(res_cookie) = self.conn.randr_get_screen_resources_current(self.root) {
                if let Ok(res) = res_cookie.reply() {
                    for output in res.outputs {
                        let Some(info) = self
                            .conn
                            .randr_get_output_info(output, res.config_timestamp)
                            .ok()
                            .and_then(|c| c.reply().ok())
                        else {
                            continue;
                        };
                        if info.crtc == 0 {
                            continue;
                        }
                        let Some(crtc) = self
                            .conn
                            .randr_get_crtc_info(info.crtc, res.config_timestamp)
                            .ok()
                            .and_then(|c| c.reply().ok())
                        else {
                            continue;
                        };
                        if crtc.width == 0 || crtc.height == 0 {
                            continue;
                        }
                        let name = String::from_utf8_lossy(&info.name).to_string();
                        out.push(CaptureSource {
                            id: format_source_id(
                                CapturePlatform::X11,
                                CaptureSourceKind::Display,
                                &name,
                                None,
                            ),
                            kind: CaptureSourceKind::Display,
                            title: name.clone(),
                            app_name: Some("Display".to_string()),
                            pid: None,
                            bounds: Some(CaptureRect {
                                x: f64::from(crtc.x),
                                y: f64::from(crtc.y),
                                width: f64::from(crtc.width),
                                height: f64::from(crtc.height),
                            }),
                            on_screen: Some(true),
                            backend: "x11".to_string(),
                        });
                    }
                }
            }

            // 2. Top-level windows via _NET_CLIENT_LIST_STACKING (frontmost first)
            if let Some(prop) = self
                .conn
                .get_property(
                    false,
                    self.root,
                    self.atom_client_list,
                    AtomEnum::WINDOW,
                    0,
                    2048,
                )
                .ok()
                .and_then(|c| c.reply().ok())
            {
                let mut windows: Vec<Window> = prop
                    .value32()
                    .map(|iter| iter.collect())
                    .unwrap_or_default();
                windows.reverse();
                for win in windows {
                    let pid = self.read_pid(win);
                    if pid == Some(self.self_pid) {
                        continue;
                    }
                    let Some(bounds) = self.window_bounds(win) else {
                        continue;
                    };
                    if (bounds.width as u32) < MIN_WINDOW_W || (bounds.height as u32) < MIN_WINDOW_H
                    {
                        continue;
                    }
                    let title = self
                        .read_string_prop(win, self.atom_net_wm_name, self.atom_utf8_string)
                        .or_else(|| {
                            self.read_string_prop(win, self.atom_wm_name, AtomEnum::STRING.into())
                        })
                        .unwrap_or_default();
                    let app_name = self.read_wm_class(win);
                    if title.is_empty() && app_name.is_none() {
                        continue;
                    }
                    let handle = format!("{win:x}");
                    out.push(CaptureSource {
                        id: format_source_id(
                            CapturePlatform::X11,
                            CaptureSourceKind::Window,
                            &handle,
                            pid,
                        ),
                        kind: CaptureSourceKind::Window,
                        title: if title.is_empty() {
                            app_name.clone().unwrap_or_else(|| format!("Window 0x{win:x}"))
                        } else {
                            title
                        },
                        app_name,
                        pid,
                        bounds: Some(bounds),
                        on_screen: Some(true),
                        backend: "x11".to_string(),
                    });
                }
            }
            Ok(out)
        }

        fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
            let t0 = Instant::now();
            let parsed = parse_source_id(&request.source_id)
                .filter(|p| p.platform == CapturePlatform::X11)
                .ok_or_else(|| {
                    CaptureError::new("invalid_source", format!("Invalid X11 source: {}", request.source_id))
                })?;

            match parsed.kind {
                CaptureSourceKind::Window => {
                    let win = u32::from_str_radix(&parsed.handle, 16).map_err(|_| {
                        CaptureError::new("invalid_source", "Malformed X11 window handle")
                    })?;
                    let bounds = self.window_bounds(win).ok_or_else(|| {
                        CaptureError::new("stale_source", "X11 window no longer exists")
                    })?;
                    let w = (bounds.width as u16).max(1);
                    let h = (bounds.height as u16).max(1);
                    let t_acq = Instant::now();
                    let (fw, fh, rgba) = self.capture_drawable(win, 0, 0, w, h)?;
                    Ok(build_frame(
                        &request.source_id,
                        fw,
                        fh,
                        rgba,
                        request.crop,
                        1.0,
                        Some(bounds),
                        t0,
                        t_acq,
                    ))
                }
                CaptureSourceKind::Display => {
                    let sources = self.enumerate()?;
                    let display = sources
                        .into_iter()
                        .find(|s| s.id == request.source_id)
                        .and_then(|s| s.bounds)
                        .unwrap_or_else(|| {
                            let scr = &self.conn.setup().roots[self.screen_num];
                            CaptureRect {
                                x: 0.0,
                                y: 0.0,
                                width: f64::from(scr.width_in_pixels),
                                height: f64::from(scr.height_in_pixels),
                            }
                        });
                    let t_acq = Instant::now();
                    let (fw, fh, rgba) = self.capture_drawable(
                        self.root,
                        display.x as i16,
                        display.y as i16,
                        (display.width as u16).max(1),
                        (display.height as u16).max(1),
                    )?;
                    Ok(build_frame(
                        &request.source_id,
                        fw,
                        fh,
                        rgba,
                        request.crop,
                        1.0,
                        Some(display),
                        t0,
                        t_acq,
                    ))
                }
            }
        }
    }
}
