//! Linux Wayland fallback capture driver using `xdg-desktop-portal` ScreenCast
//! (`ashpd` 0.13) + PipeWire (`pipewire` 0.10) SHM streams.
//!
//! Used automatically on Wayland compositors without `ext-image-copy-capture-v1`
//! (GNOME Mutter, KDE Plasma, generic wlroots). Supports 120s picker timeout,
//! single-use restore token persistence (`TokenStore`), and `stale_source`
//! detection when the compositor revokes or closes the shared stream.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub const PICKER_TIMEOUT: Duration = Duration::from_secs(120);
pub const PORTAL_FIRST_FRAME_WAIT: Duration = Duration::from_millis(800);

/// Persists the xdg-desktop-portal ScreenCast restore token across launches.
pub trait PortalTokenStore: Send + Sync {
    fn get(&self) -> Option<String>;
    fn set(&self, token: Option<&str>);
}

#[derive(Default)]
pub struct MemoryTokenStore(Mutex<Option<String>>);

impl PortalTokenStore for MemoryTokenStore {
    fn get(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set(&self, token: Option<&str>) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = token.map(str::to_string);
    }
}

static TOKEN_STORE: OnceLock<Box<dyn PortalTokenStore>> = OnceLock::new();

pub fn set_portal_token_store(store: Box<dyn PortalTokenStore>) {
    let _ = TOKEN_STORE.set(store);
}

fn token_store() -> &'static dyn PortalTokenStore {
    TOKEN_STORE
        .get_or_init(|| Box::new(MemoryTokenStore::default()))
        .as_ref()
}

#[cfg(target_os = "linux")]
pub use backend::PortalCapture;

#[cfg(target_os = "linux")]
mod backend {
    use super::*;
    use std::os::fd::OwnedFd;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    use ashpd::desktop::screencast::{
        CursorMode, OpenPipeWireRemoteOptions, Screencast, SelectSourcesOptions, SourceType,
        StartCastOptions,
    };
    use ashpd::desktop::{CreateSessionOptions, PersistMode};
    use pipewire as pw;
    use pw::spa;

    use super::super::ids::{
        format_source_id, parse_source_id, CapturePlatform, CaptureSourceKind,
    };
    use super::super::pixels::{convert_stride_to_rgba, CaptureRect, PixelOrder};
    use super::super::slot::FrameSlot;
    use super::super::{
        build_frame, CaptureBackend, CaptureCapabilities, CaptureError, CaptureFrame,
        CapturePermission, CaptureRequest, CaptureResult, CaptureSource,
    };

    struct PortalStreamMeta {
        node_id: u32,
        kind: CaptureSourceKind,
        bounds: Option<CaptureRect>,
    }

    struct ActivePortalSession {
        streams: Vec<PortalStreamMeta>,
        slots: Vec<(u32, Arc<FrameSlot>)>,
        stop: Arc<AtomicBool>,
        pw_thread: Option<std::thread::JoinHandle<()>>,
        closed: Arc<AtomicBool>,
    }

    impl Drop for ActivePortalSession {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            for (_, s) in &self.slots {
                s.end();
            }
            if let Some(t) = self.pw_thread.take() {
                let _ = t.join();
            }
        }
    }

    pub struct PortalCapture {
        session: Option<ActivePortalSession>,
        last_error: Option<String>,
    }

    impl PortalCapture {
        pub fn new() -> Self {
            Self {
                session: None,
                last_error: None,
            }
        }

        pub fn last_error(&self) -> Option<&str> {
            self.last_error.as_deref()
        }

        fn is_alive(&self) -> bool {
            self.session.as_ref().is_some_and(|s| {
                !s.closed.load(Ordering::SeqCst)
                    && s.slots
                        .iter()
                        .any(|(_, sl)| !sl.ended.load(Ordering::SeqCst))
            })
        }
    }

    impl Default for PortalCapture {
        fn default() -> Self {
            Self::new()
        }
    }

    fn spa_format_to_pixel_order(fmt: spa::param::video::VideoFormat) -> Option<PixelOrder> {
        use spa::param::video::VideoFormat;
        match fmt {
            VideoFormat::BGRx => Some(PixelOrder::Bgrx),
            VideoFormat::BGRA => Some(PixelOrder::Bgra),
            VideoFormat::RGBx => Some(PixelOrder::Rgbx),
            VideoFormat::RGBA => Some(PixelOrder::Rgba),
            _ => None,
        }
    }

    fn run_pipewire_loop(
        fd: OwnedFd,
        streams: Vec<(u32, Arc<FrameSlot>)>,
        stop: Arc<AtomicBool>,
        closed: Arc<AtomicBool>,
    ) {
        pw::init();
        let Ok(mainloop) = pw::main_loop::MainLoopBox::new(None) else {
            closed.store(true, Ordering::SeqCst);
            return;
        };
        let Ok(context) = pw::context::ContextBox::new(mainloop.loop_(), None) else {
            closed.store(true, Ordering::SeqCst);
            return;
        };
        let Ok(core) = context.connect_fd(fd, None) else {
            closed.store(true, Ordering::SeqCst);
            return;
        };

        let mut active_streams = Vec::new();
        let mut active_listeners = Vec::new();

        for (node_id, slot) in &streams {
            let props = pw::properties::properties! {
                *pw::keys::MEDIA_TYPE => "Video",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Screen",
            };
            let Ok(stream) = pw::stream::StreamBox::new(&core, "kyaru-portal", props) else {
                continue;
            };
            let format_state: Arc<Mutex<(u32, u32, PixelOrder)>> =
                Arc::new(Mutex::new((0, 0, PixelOrder::Bgrx)));
            let fmt_for_param = Arc::clone(&format_state);
            let fmt_for_process = Arc::clone(&format_state);
            let slot_for_process = Arc::clone(slot);
            let slot_for_state = Arc::clone(slot);
            let closed_for_state = Arc::clone(&closed);

            let listener = stream
                .add_local_listener_with_user_data(())
                .state_changed(move |_, _, _, new| {
                    if matches!(new, pw::stream::StreamState::Error(_) | pw::stream::StreamState::Unconnected) {
                        slot_for_state.end();
                        closed_for_state.store(true, Ordering::SeqCst);
                    }
                })
                .param_changed(move |_, _, id, param| {
                    if id != spa::param::ParamType::Format.as_raw() {
                        return;
                    }
                    let Some(param) = param else { return };
                    let Ok((media_type, media_subtype)) =
                        spa::param::format_utils::parse_format(param)
                    else {
                        return;
                    };
                    if media_type != spa::param::format::MediaType::Video
                        || media_subtype != spa::param::format::MediaSubtype::Raw
                    {
                        return;
                    }
                    let mut info = spa::param::video::VideoInfoRaw::new();
                    if info.parse(param).is_ok() {
                        if let Some(order) = spa_format_to_pixel_order(info.format()) {
                            let sz = info.size();
                            if let Ok(mut g) = fmt_for_param.lock() {
                                *g = (sz.width, sz.height, order);
                            }
                        }
                    }
                })
                .process(move |stream, _| {
                    let Some(mut buffer) = stream.dequeue_buffer() else {
                        return;
                    };
                    let datas = buffer.datas_mut();
                    let Some(data) = datas.first_mut() else {
                        return;
                    };
                    let chunk = data.chunk();
                    let stride = chunk.stride().max(0) as usize;
                    let size = chunk.size() as usize;
                    let offset = chunk.offset() as usize;
                    let (w, h, order) = match fmt_for_process.lock() {
                        Ok(g) => *g,
                        Err(_) => return,
                    };
                    if w == 0 || h == 0 || size == 0 {
                        return;
                    }
                    if let Some(raw) = data.data() {
                        if offset + size <= raw.len() {
                            let slice = &raw[offset..offset + size];
                            let eff_stride = if stride >= (w as usize) * 4 {
                                stride
                            } else {
                                (w as usize) * 4
                            };
                            if let Some((ow, oh, rgba)) =
                                convert_stride_to_rgba(slice, w, h, eff_stride, order, None)
                            {
                                slot_for_process.publish(ow, oh, rgba);
                            }
                        }
                    }
                })
                .register();

            let Ok(listener) = listener else { continue };

            let obj = spa::pod::object!(
                spa::utils::SpaTypes::ObjectParamFormat,
                spa::param::ParamType::EnumFormat,
                spa::pod::property!(
                    spa::param::format::FormatProperties::MediaType,
                    Id,
                    spa::param::format::MediaType::Video
                ),
                spa::pod::property!(
                    spa::param::format::FormatProperties::MediaSubtype,
                    Id,
                    spa::param::format::MediaSubtype::Raw
                ),
                spa::pod::property!(
                    spa::param::format::FormatProperties::VideoFormat,
                    Choice,
                    Enum,
                    Id,
                    spa::param::video::VideoFormat::BGRx,
                    spa::param::video::VideoFormat::BGRA,
                    spa::param::video::VideoFormat::RGBx,
                    spa::param::video::VideoFormat::RGBA
                ),
            );
            let pod_bytes: Vec<u8> = spa::pod::serialize::PodSerializer::serialize(
                std::io::Cursor::new(Vec::new()),
                &spa::pod::Value::Object(obj),
            )
            .map(|(c, _)| c.into_inner())
            .unwrap_or_default();
            if let Some(pod) = spa::pod::Pod::from_bytes(&pod_bytes) {
                let mut params = [pod];
                let _ = stream.connect(
                    spa::utils::Direction::Input,
                    Some(*node_id),
                    pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
                    &mut params,
                );
            }
            active_streams.push(stream);
            active_listeners.push(listener);
        }

        let loop_ref = mainloop.loop_();
        while !stop.load(Ordering::Relaxed) && !closed.load(Ordering::Relaxed) {
            loop_ref.iterate(pw::loop_::Timeout::Finite(Duration::from_millis(50)));
        }
        drop(active_listeners);
        drop(active_streams);
        for (_, s) in &streams {
            s.end();
        }
    }

    impl CaptureBackend for PortalCapture {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "xdg-portal-pipewire".to_string(),
                enumeration: false,
                system_picker_required: true,
                retained_session: true,
            }
        }

        fn permission(&self) -> CapturePermission {
            if self.is_alive() {
                CapturePermission::Granted
            } else {
                CapturePermission::PromptOnSelect
            }
        }

        fn request_permission(&mut self) -> bool {
            self.session = None;
            self.last_error = None;
            let saved_token = token_store().get();

            let result: Result<(OwnedFd, Vec<PortalStreamMeta>, Option<String>), String> =
                async_io::block_on(async {
                    let proxy = Screencast::new()
                        .await
                        .map_err(|e| format!("Portal ScreenCast unavailable: {e}"))?;
                    let session = proxy
                        .create_session(CreateSessionOptions::default())
                        .await
                        .map_err(|e| format!("create_session: {e}"))?;
                    let select_opts = SelectSourcesOptions::default()
                        .set_cursor_mode(CursorMode::Hidden)
                        .set_sources(SourceType::Monitor | SourceType::Window)
                        .set_multiple(false)
                        .set_restore_token(saved_token.as_deref())
                        .set_persist_mode(PersistMode::ExplicitlyRevoked);
                    proxy
                        .select_sources(&session, select_opts)
                        .await
                        .map_err(|e| format!("select_sources: {e}"))?;
                    let response = proxy
                        .start(&session, None, StartCastOptions::default())
                        .await
                        .map_err(|e| format!("start picker: {e}"))?
                        .response()
                        .map_err(|e| format!("ScreenCast picker cancelled or denied: {e}"))?;
                    let new_token = response.restore_token().map(str::to_string);
                    let mut metas = Vec::new();
                    for st in response.streams() {
                        let kind = match st.source_type() {
                            Some(SourceType::Monitor) => CaptureSourceKind::Display,
                            _ => CaptureSourceKind::Window,
                        };
                        let bounds = match (st.position(), st.size()) {
                            (Some((x, y)), Some((w, h))) if w > 0 && h > 0 => Some(CaptureRect {
                                x: f64::from(x),
                                y: f64::from(y),
                                width: f64::from(w),
                                height: f64::from(h),
                            }),
                            (None, Some((w, h))) if w > 0 && h > 0 => Some(CaptureRect {
                                x: 0.0,
                                y: 0.0,
                                width: f64::from(w),
                                height: f64::from(h),
                            }),
                            _ => None,
                        };
                        metas.push(PortalStreamMeta {
                            node_id: st.pipe_wire_node_id(),
                            kind,
                            bounds,
                        });
                    }
                    if metas.is_empty() {
                        return Err("No screen or window was shared in the system picker".into());
                    }
                    let fd = proxy
                        .open_pipe_wire_remote(&session, OpenPipeWireRemoteOptions::default())
                        .await
                        .map_err(|e| format!("open_pipe_wire_remote: {e}"))?;
                    Ok((fd, metas, new_token))
                });

            match result {
                Ok((fd, metas, new_token)) => {
                    token_store().set(new_token.as_deref());
                    let slots: Vec<(u32, Arc<FrameSlot>)> = metas
                        .iter()
                        .map(|m| (m.node_id, Arc::new(FrameSlot::default())))
                        .collect();
                    let stop = Arc::new(AtomicBool::new(false));
                    let closed = Arc::new(AtomicBool::new(false));
                    let slots_bg = slots.clone();
                    let stop_bg = Arc::clone(&stop);
                    let closed_bg = Arc::clone(&closed);
                    let pw_thread = std::thread::Builder::new()
                        .name("kyaru-portal-pipewire".into())
                        .spawn(move || run_pipewire_loop(fd, slots_bg, stop_bg, closed_bg))
                        .ok();
                    self.session = Some(ActivePortalSession {
                        streams: metas,
                        slots,
                        stop,
                        pw_thread,
                        closed,
                    });
                    true
                }
                Err(msg) => {
                    token_store().set(None);
                    self.last_error = Some(msg);
                    false
                }
            }
        }

        fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
            if !self.is_alive() {
                self.session = None;
                return Ok(Vec::new());
            }
            let Some(session) = &self.session else {
                return Ok(Vec::new());
            };
            Ok(session
                .streams
                .iter()
                .map(|m| CaptureSource {
                    id: format_source_id(
                        CapturePlatform::Portal,
                        m.kind,
                        &m.node_id.to_string(),
                        None,
                    ),
                    kind: m.kind,
                    title: match m.kind {
                        CaptureSourceKind::Display => "Shared Screen".to_string(),
                        CaptureSourceKind::Window => "Shared Window".to_string(),
                    },
                    app_name: Some("Wayland Portal".to_string()),
                    pid: None,
                    bounds: m.bounds,
                    on_screen: Some(true),
                    backend: "xdg-portal-pipewire".to_string(),
                })
                .collect())
        }

        fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
            self.capture_inner(request, None)
        }

        fn capture_after(
            &mut self,
            request: &CaptureRequest,
            after: Instant,
        ) -> CaptureResult<CaptureFrame> {
            self.capture_inner(request, Some(after))
        }

        fn close(&mut self) {
            self.session = None;
        }
    }

    impl PortalCapture {
        fn capture_inner(
            &mut self,
            request: &CaptureRequest,
            after: Option<Instant>,
        ) -> CaptureResult<CaptureFrame> {
            let t0 = Instant::now();
            if !self.is_alive() {
                self.session = None;
                return Err(CaptureError::new(
                    "stale_source",
                    "Portal capture session ended; pick a window or screen again.",
                ));
            }
            let parsed = parse_source_id(&request.source_id)
                .filter(|p| p.platform == CapturePlatform::Portal)
                .ok_or_else(|| {
                    CaptureError::new(
                        "stale_source",
                        format!("Invalid portal source id: {}", request.source_id),
                    )
                })?;
            let node_id: u32 = parsed
                .handle
                .parse()
                .map_err(|_| CaptureError::new("stale_source", "Malformed portal node id"))?;
            let session = self.session.as_ref().unwrap();
            let (_, slot) = session
                .slots
                .iter()
                .find(|(id, _)| *id == node_id)
                .ok_or_else(|| {
                    CaptureError::new("stale_source", "Shared portal stream no longer active")
                })?;
            let bounds = session
                .streams
                .iter()
                .find(|m| m.node_id == node_id)
                .and_then(|m| m.bounds);
            let t_acq = Instant::now();
            let latest = slot.wait_frame(PORTAL_FIRST_FRAME_WAIT, after).ok_or_else(|| {
                CaptureError::new("stale_source", "Timed out waiting for PipeWire frame")
            })?;
            let scale = bounds
                .filter(|b| b.width > 0.0)
                .map(|b| f64::from(latest.width) / b.width)
                .unwrap_or(1.0);
            Ok(build_frame(
                &request.source_id,
                latest.width,
                latest.height,
                latest.rgba.clone(),
                request.crop,
                scale,
                bounds,
                t0,
                t_acq,
            ))
        }
    }
}
