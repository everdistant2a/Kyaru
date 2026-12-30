//! Native Linux Wayland capture driver using `ext-image-copy-capture-v1`,
//! `ext-foreign-toplevel-list-v1`, and `hyprland-toplevel-mapping-v1`, plus
//! direct UNIX socket IPC to Hyprland (`.socket.sock`) and Sway (`$SWAYSOCK`).
//!
//! Captures windows and outputs directly by compositor identity with zero
//! system picker dialogs, retaining at most 2 persistent SHM capture streams
//! with LRU eviction and 30s idle auto-stop.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use super::pixels::CaptureRect;

pub const MAX_EXT_STREAMS: usize = 2;
pub const EXT_IDLE_EVICT: Duration = Duration::from_secs(30);
pub const EXT_FIRST_FRAME_WAIT: Duration = Duration::from_millis(1500);
pub const EXT_RUNNING_FRAME_WAIT: Duration = Duration::from_millis(500);
pub const EXT_MIN_FRAME_INTERVAL: Duration = Duration::from_millis(66);

/// Facts obtained from compositor IPC (Hyprland or Sway) for a single window.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CompositorWindowFacts {
    pub pid: Option<u32>,
    pub bounds: Option<CaptureRect>,
    pub output: Option<String>,
    pub on_screen: Option<bool>,
    pub focused: bool,
    pub rank: Option<u32>,
    pub app_name: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CompositorIpc {
    Hyprland(PathBuf),
    Sway(PathBuf),
}

impl CompositorIpc {
    pub fn detect() -> Option<Self> {
        if let Some(p) = detect_hyprland_socket() {
            return Some(Self::Hyprland(p));
        }
        let sway = std::env::var_os("SWAYSOCK").map(PathBuf::from)?;
        sway.exists().then_some(Self::Sway(sway))
    }
}

fn detect_hyprland_socket() -> Option<PathBuf> {
    let sig = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok()?;
    if sig.is_empty() || sig.contains('/') || sig.contains("..") {
        return None;
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    runtime
        .into_iter()
        .chain([PathBuf::from("/tmp")])
        .map(|d| d.join("hypr").join(&sig).join(".socket.sock"))
        .find(|p| p.exists())
}

#[derive(Debug, Deserialize)]
struct HyprWorkspace {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    address: String,
}

impl HyprWorkspace {
    fn shows_special(&self, client: &HyprWorkspace) -> bool {
        (self.id != 0 && self.id == client.id)
            || (!self.address.is_empty() && self.address == client.address)
    }
}

#[derive(Debug, Deserialize)]
struct HyprMonitor {
    id: i64,
    name: String,
    #[serde(rename = "activeWorkspace")]
    active: HyprWorkspace,
    #[serde(default, rename = "specialWorkspace")]
    special: Option<HyprWorkspace>,
}

#[derive(Debug, Deserialize)]
struct HyprClient {
    address: String,
    #[serde(default)]
    pid: i64,
    #[serde(default)]
    class: String,
    #[serde(default)]
    title: String,
    at: [f64; 2],
    size: [f64; 2],
    #[serde(default = "default_true")]
    mapped: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    pinned: bool,
    workspace: HyprWorkspace,
    #[serde(default = "default_minus_one")]
    monitor: i64,
    #[serde(default, rename = "focusHistoryID")]
    focus_history: Option<i64>,
}

fn default_true() -> bool {
    true
}

fn default_minus_one() -> i64 {
    -1
}

/// Parses Hyprland `j/clients` + `j/monitors` JSON into a map keyed by numeric window address.
pub fn parse_hyprland_ipc(
    clients_json: &str,
    monitors_json: &str,
) -> HashMap<u64, CompositorWindowFacts> {
    let clients: Vec<HyprClient> = serde_json::from_str(clients_json).unwrap_or_default();
    let monitors: Vec<HyprMonitor> = serde_json::from_str(monitors_json).unwrap_or_default();
    let mon_by_id: HashMap<i64, &HyprMonitor> = monitors.iter().map(|m| (m.id, m)).collect();

    let mut out = HashMap::new();
    for c in clients {
        if !c.mapped || c.hidden {
            continue;
        }
        let hex_addr = c.address.trim().trim_start_matches("0x");
        let Ok(addr) = u64::from_str_radix(hex_addr, 16) else {
            continue;
        };
        let mon = mon_by_id.get(&c.monitor).copied();
        let on_screen = if c.pinned {
            Some(true)
        } else if let Some(m) = mon {
            let on_active = m.active.id != 0 && m.active.id == c.workspace.id;
            let on_special = m
                .special
                .as_ref()
                .is_some_and(|s| s.shows_special(&c.workspace));
            Some(on_active || on_special)
        } else {
            None
        };
        let bounds = (c.size[0] > 0.0 && c.size[1] > 0.0).then_some(CaptureRect {
            x: c.at[0],
            y: c.at[1],
            width: c.size[0],
            height: c.size[1],
        });
        let rank = c
            .focus_history
            .and_then(|v| u32::try_from(v).ok());
        out.insert(
            addr,
            CompositorWindowFacts {
                pid: u32::try_from(c.pid).ok().filter(|&p| p > 0),
                bounds,
                output: mon.map(|m| m.name.clone()),
                on_screen,
                focused: rank == Some(0),
                rank,
                app_name: (!c.class.is_empty()).then_some(c.class),
                title: (!c.title.is_empty()).then_some(c.title),
            },
        );
    }
    out
}

#[cfg(target_os = "linux")]
fn query_hyprland_socket(socket_path: &Path, command: &str) -> Option<String> {
    let mut stream = std::os::unix::net::UnixStream::connect(socket_path).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    stream.write_all(command.as_bytes()).ok()?;
    let mut buf = Vec::new();
    stream.take(16 << 20).read_to_end(&mut buf).ok()?;
    String::from_utf8(buf).ok()
}

#[cfg(target_os = "linux")]
pub use backend::ExtWaylandCapture;

#[cfg(target_os = "linux")]
mod backend {
    use super::*;
    use std::os::fd::{AsFd, OwnedFd};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Instant;

    use wayland_client::globals::{registry_queue_init, GlobalListContents};
    use wayland_client::protocol::{
        wl_buffer, wl_output, wl_registry, wl_shm, wl_shm_pool,
    };
    use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle};
    use wayland_protocols::ext::foreign_toplevel_list::v1::client::{
        ext_foreign_toplevel_handle_v1, ext_foreign_toplevel_list_v1,
    };
    use wayland_protocols::ext::image_capture_source::v1::client::{
        ext_foreign_toplevel_image_capture_source_manager_v1, ext_image_capture_source_v1,
        ext_output_image_capture_source_manager_v1,
    };
    use wayland_protocols::ext::image_copy_capture::v1::client::{
        ext_image_copy_capture_frame_v1, ext_image_copy_capture_manager_v1,
        ext_image_copy_capture_session_v1,
    };

    use super::super::ids::{
        format_source_id, parse_source_id, CapturePlatform, CaptureSourceKind,
    };
    use super::super::pixels::{convert_stride_to_rgba, PixelOrder};
    use super::super::slot::FrameSlot;
    use super::super::{
        build_frame, CaptureBackend, CaptureCapabilities, CaptureError, CaptureFrame,
        CapturePermission, CaptureRequest, CaptureResult, CaptureSource,
    };

    // Generated bindings for `hyprland-toplevel-mapping-v1.xml`
    #[allow(dead_code, non_camel_case_types, non_upper_case_globals, clippy::all)]
    mod hyprland_mapping {
        use wayland_client;
        use wayland_protocols::ext::foreign_toplevel_list::v1::client::ext_foreign_toplevel_handle_v1;
        use wayland_protocols_wlr::foreign_toplevel::v1::client::zwlr_foreign_toplevel_handle_v1;

        pub mod __interfaces {
            use wayland_protocols::ext::foreign_toplevel_list::v1::client::__interfaces::*;
            use wayland_protocols_wlr::foreign_toplevel::v1::client::__interfaces::*;
            wayland_scanner::generate_interfaces!(
                "src/play/capture/protocols/hyprland-toplevel-mapping-v1.xml"
            );
        }
        use self::__interfaces::*;
        wayland_scanner::generate_client_code!(
            "src/play/capture/protocols/hyprland-toplevel-mapping-v1.xml"
        );
    }

    use hyprland_mapping::{
        hyprland_toplevel_mapping_manager_v1, hyprland_toplevel_window_mapping_handle_v1,
    };

    #[derive(Clone, Debug)]
    struct ToplevelRecord {
        identifier: String,
        title: String,
        app_id: String,
        hypr_address: Option<u64>,
    }

    #[derive(Clone, Debug)]
    struct OutputRecord {
        name: String,
        description: String,
        bounds: Option<CaptureRect>,
        scale: f64,
    }

    #[derive(Default)]
    struct ListerState {
        toplevels: HashMap<u32, ToplevelRecord>,
        mapping_to_top: HashMap<u32, u32>,
        outputs: HashMap<u32, OutputRecord>,
        mapping_mgr: Option<hyprland_toplevel_mapping_manager_v1::HyprlandToplevelMappingManagerV1>,
    }

    wayland_client::delegate_noop!(ListerState: ignore ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1);

    impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for ListerState {
        fn event(
            _state: &mut Self,
            _proxy: &wl_registry::WlRegistry,
            _event: wl_registry::Event,
            _data: &GlobalListContents,
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
        }
    }

    impl Dispatch<ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1, ()> for ListerState {
        fn event(
            state: &mut Self,
            _proxy: &ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1,
            event: ext_foreign_toplevel_list_v1::Event,
            _data: &(),
            _conn: &Connection,
            qh: &QueueHandle<Self>,
        ) {
            if let ext_foreign_toplevel_list_v1::Event::Toplevel { toplevel } = event {
                let id = toplevel.id().protocol_id();
                state.toplevels.insert(
                    id,
                    ToplevelRecord {
                        identifier: String::new(),
                        title: String::new(),
                        app_id: String::new(),
                        hypr_address: None,
                    },
                );
                if let Some(mgr) = &state.mapping_mgr {
                    let handle = mgr.get_window_for_toplevel(&toplevel, qh, id);
                    state.mapping_to_top.insert(handle.id().protocol_id(), id);
                }
            }
        }

        wayland_client::event_created_child!(ListerState, ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1, [
            ext_foreign_toplevel_list_v1::EVT_TOPLEVEL_OPCODE => (ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1, ())
        ]);
    }

    impl Dispatch<ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1, ()> for ListerState {
        fn event(
            state: &mut Self,
            proxy: &ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1,
            event: ext_foreign_toplevel_handle_v1::Event,
            _data: &(),
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
            let id = proxy.id().protocol_id();
            match event {
                ext_foreign_toplevel_handle_v1::Event::Title { title } => {
                    if let Some(rec) = state.toplevels.get_mut(&id) {
                        rec.title = title;
                    }
                }
                ext_foreign_toplevel_handle_v1::Event::AppId { app_id } => {
                    if let Some(rec) = state.toplevels.get_mut(&id) {
                        rec.app_id = app_id;
                    }
                }
                ext_foreign_toplevel_handle_v1::Event::Identifier { identifier } => {
                    if let Some(rec) = state.toplevels.get_mut(&id) {
                        rec.identifier = identifier;
                    }
                }
                ext_foreign_toplevel_handle_v1::Event::Closed => {
                    state.toplevels.remove(&id);
                    proxy.destroy();
                }
                _ => {}
            }
        }
    }

    impl Dispatch<hyprland_toplevel_mapping_manager_v1::HyprlandToplevelMappingManagerV1, ()>
        for ListerState
    {
        fn event(
            _state: &mut Self,
            _proxy: &hyprland_toplevel_mapping_manager_v1::HyprlandToplevelMappingManagerV1,
            _event: hyprland_toplevel_mapping_manager_v1::Event,
            _data: &(),
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
        }
    }

    impl
        Dispatch<
            hyprland_toplevel_window_mapping_handle_v1::HyprlandToplevelWindowMappingHandleV1,
            u32,
        > for ListerState
    {
        fn event(
            state: &mut Self,
            proxy: &hyprland_toplevel_window_mapping_handle_v1::HyprlandToplevelWindowMappingHandleV1,
            event: hyprland_toplevel_window_mapping_handle_v1::Event,
            top_id: &u32,
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
            match event {
                hyprland_toplevel_window_mapping_handle_v1::Event::WindowAddress {
                    address_hi,
                    address_lo,
                } => {
                    let addr = (u64::from(address_hi) << 32) | u64::from(address_lo);
                    if let Some(rec) = state.toplevels.get_mut(top_id) {
                        rec.hypr_address = Some(addr);
                    }
                    proxy.destroy();
                }
                hyprland_toplevel_window_mapping_handle_v1::Event::Failed => {
                    proxy.destroy();
                }
            }
        }
    }

    impl Dispatch<wl_output::WlOutput, u32> for ListerState {
        fn event(
            state: &mut Self,
            _proxy: &wl_output::WlOutput,
            event: wl_output::Event,
            global_name: &u32,
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
            let entry = state.outputs.entry(*global_name).or_insert_with(|| OutputRecord {
                name: format!("output-{global_name}"),
                description: String::new(),
                bounds: None,
                scale: 1.0,
            });
            match event {
                wl_output::Event::Name { name } => entry.name = name,
                wl_output::Event::Description { description } => entry.description = description,
                wl_output::Event::Geometry { x, y, .. } => {
                    let b = entry.bounds.get_or_insert(CaptureRect {
                        x: 0.0,
                        y: 0.0,
                        width: 0.0,
                        height: 0.0,
                    });
                    b.x = f64::from(x);
                    b.y = f64::from(y);
                }
                wl_output::Event::Mode {
                    flags: wayland_client::WEnum::Value(f),
                    width,
                    height,
                    ..
                } if f.contains(wl_output::Mode::Current) => {
                    let b = entry.bounds.get_or_insert(CaptureRect {
                        x: 0.0,
                        y: 0.0,
                        width: 0.0,
                        height: 0.0,
                    });
                    b.width = f64::from(width);
                    b.height = f64::from(height);
                }
                wl_output::Event::Scale { factor } if factor > 0 => {
                    entry.scale = f64::from(factor);
                }
                _ => {}
            }
        }
    }

    #[derive(Clone)]
    enum StreamTarget {
        Toplevel(String),
        Output(String),
    }

    struct StreamGuard {
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for StreamGuard {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    struct ActiveExtStream {
        slot: Arc<FrameSlot>,
        _guard: StreamGuard,
        last_used: Instant,
    }

    fn pick_shm_format(offered: &[wl_shm::Format]) -> Option<(wl_shm::Format, PixelOrder)> {
        const PREFS: &[(wl_shm::Format, PixelOrder)] = &[
            (wl_shm::Format::Xrgb8888, PixelOrder::Bgrx),
            (wl_shm::Format::Argb8888, PixelOrder::Bgra),
            (wl_shm::Format::Xbgr8888, PixelOrder::Rgbx),
            (wl_shm::Format::Abgr8888, PixelOrder::Rgba),
        ];
        for &(fmt, order) in PREFS {
            if offered.contains(&fmt) {
                return Some((fmt, order));
            }
        }
        None
    }

    struct ShmBuffer {
        _fd: OwnedFd,
        ptr: *mut u8,
        len: usize,
        width: u32,
        height: u32,
        stride: usize,
        order: PixelOrder,
        pool: wl_shm_pool::WlShmPool,
        buffer: wl_buffer::WlBuffer,
    }

    impl Drop for ShmBuffer {
        fn drop(&mut self) {
            self.buffer.destroy();
            self.pool.destroy();
            unsafe {
                let _ = rustix::mm::munmap(self.ptr.cast(), self.len);
            }
        }
    }

    impl ShmBuffer {
        fn create(
            shm: &wl_shm::WlShm,
            qh: &QueueHandle<StreamState>,
            width: u32,
            height: u32,
            format: wl_shm::Format,
            order: PixelOrder,
        ) -> Result<Self, String> {
            let stride = (width as usize) * 4;
            let len = stride
                .checked_mul(height as usize)
                .ok_or_else(|| "Buffer size overflow".to_string())?;
            let fd = rustix::fs::memfd_create(c"kyaru-capture", rustix::fs::MemfdFlags::CLOEXEC)
                .map_err(|e| format!("memfd_create: {e}"))?;
            rustix::fs::ftruncate(&fd, len as u64).map_err(|e| format!("ftruncate: {e}"))?;
            let ptr = unsafe {
                rustix::mm::mmap(
                    std::ptr::null_mut(),
                    len,
                    rustix::mm::ProtFlags::READ | rustix::mm::ProtFlags::WRITE,
                    rustix::mm::MapFlags::SHARED,
                    &fd,
                    0,
                )
                .map_err(|e| format!("mmap: {e}"))?
            } as *mut u8;
            let pool = shm.create_pool(fd.as_fd(), len as i32, qh, ());
            let buffer = pool.create_buffer(
                0,
                width as i32,
                height as i32,
                stride as i32,
                format,
                qh,
                (),
            );
            Ok(Self {
                _fd: fd,
                ptr,
                len,
                width,
                height,
                stride,
                order,
                pool,
                buffer,
            })
        }
    }

    struct StreamState {
        target: StreamTarget,
        found_toplevel: Option<ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1>,
        found_output: Option<wl_output::WlOutput>,
        pending_toplevels: HashMap<u32, ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1>,
        pending_outputs: HashMap<u32, wl_output::WlOutput>,
        buf_width: u32,
        buf_height: u32,
        offered_formats: Vec<wl_shm::Format>,
        session_ready: bool,
        session_stopped: bool,
        frame_done: bool,
        frame_failed: bool,
    }

    impl StreamState {
        fn new(target: StreamTarget) -> Self {
            Self {
                target,
                found_toplevel: None,
                found_output: None,
                pending_toplevels: HashMap::new(),
                pending_outputs: HashMap::new(),
                buf_width: 0,
                buf_height: 0,
                offered_formats: Vec::new(),
                session_ready: false,
                session_stopped: false,
                frame_done: false,
                frame_failed: false,
            }
        }
    }

    impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &wl_registry::WlRegistry,
            _e: wl_registry::Event,
            _d: &GlobalListContents,
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<wl_shm::WlShm, ()> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &wl_shm::WlShm,
            _e: wl_shm::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<wl_shm_pool::WlShmPool, ()> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &wl_shm_pool::WlShmPool,
            _e: wl_shm_pool::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<wl_buffer::WlBuffer, ()> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &wl_buffer::WlBuffer,
            _e: wl_buffer::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1, ()> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1,
            _e: ext_image_copy_capture_manager_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<ext_output_image_capture_source_manager_v1::ExtOutputImageCaptureSourceManagerV1, ()>
        for StreamState
    {
        fn event(
            _s: &mut Self,
            _p: &ext_output_image_capture_source_manager_v1::ExtOutputImageCaptureSourceManagerV1,
            _e: ext_output_image_capture_source_manager_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl
        Dispatch<
            ext_foreign_toplevel_image_capture_source_manager_v1::ExtForeignToplevelImageCaptureSourceManagerV1,
            (),
        > for StreamState
    {
        fn event(
            _s: &mut Self,
            _p: &ext_foreign_toplevel_image_capture_source_manager_v1::ExtForeignToplevelImageCaptureSourceManagerV1,
            _e: ext_foreign_toplevel_image_capture_source_manager_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<ext_image_capture_source_v1::ExtImageCaptureSourceV1, ()> for StreamState {
        fn event(
            _s: &mut Self,
            _p: &ext_image_capture_source_v1::ExtImageCaptureSourceV1,
            _e: ext_image_capture_source_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
        }
    }
    impl Dispatch<ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1, ()> for StreamState {
        fn event(
            state: &mut Self,
            _p: &ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1,
            event: ext_foreign_toplevel_list_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
            if let ext_foreign_toplevel_list_v1::Event::Toplevel { toplevel } = event {
                state
                    .pending_toplevels
                    .insert(toplevel.id().protocol_id(), toplevel);
            }
        }
        wayland_client::event_created_child!(StreamState, ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1, [
            ext_foreign_toplevel_list_v1::EVT_TOPLEVEL_OPCODE => (ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1, ())
        ]);
    }
    impl Dispatch<ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1, ()> for StreamState {
        fn event(
            state: &mut Self,
            proxy: &ext_foreign_toplevel_handle_v1::ExtForeignToplevelHandleV1,
            event: ext_foreign_toplevel_handle_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
            if let ext_foreign_toplevel_handle_v1::Event::Identifier { identifier } = event {
                if let StreamTarget::Toplevel(want) = &state.target {
                    if *want == identifier {
                        state.found_toplevel = Some(proxy.clone());
                    }
                }
            }
        }
    }
    impl Dispatch<wl_output::WlOutput, u32> for StreamState {
        fn event(
            state: &mut Self,
            proxy: &wl_output::WlOutput,
            event: wl_output::Event,
            _name: &u32,
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
            if let wl_output::Event::Name { name } = event {
                if let StreamTarget::Output(want) = &state.target {
                    if *want == name {
                        state.found_output = Some(proxy.clone());
                    }
                }
            }
        }
    }
    impl Dispatch<ext_image_copy_capture_session_v1::ExtImageCopyCaptureSessionV1, ()>
        for StreamState
    {
        fn event(
            state: &mut Self,
            _p: &ext_image_copy_capture_session_v1::ExtImageCopyCaptureSessionV1,
            event: ext_image_copy_capture_session_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
            match event {
                ext_image_copy_capture_session_v1::Event::BufferSize { width, height } => {
                    state.buf_width = width;
                    state.buf_height = height;
                }
                ext_image_copy_capture_session_v1::Event::ShmFormat {
                    format: wayland_client::WEnum::Value(f),
                } => {
                    state.offered_formats.push(f);
                }
                ext_image_copy_capture_session_v1::Event::Done => {
                    state.session_ready = true;
                }
                ext_image_copy_capture_session_v1::Event::Stopped => {
                    state.session_stopped = true;
                }
                _ => {}
            }
        }
    }
    impl Dispatch<ext_image_copy_capture_frame_v1::ExtImageCopyCaptureFrameV1, ()> for StreamState {
        fn event(
            state: &mut Self,
            _p: &ext_image_copy_capture_frame_v1::ExtImageCopyCaptureFrameV1,
            event: ext_image_copy_capture_frame_v1::Event,
            _d: &(),
            _c: &Connection,
            _q: &QueueHandle<Self>,
        ) {
            match event {
                ext_image_copy_capture_frame_v1::Event::Ready => {
                    state.frame_done = true;
                }
                ext_image_copy_capture_frame_v1::Event::Failed { .. } => {
                    state.frame_failed = true;
                }
                _ => {}
            }
        }
    }

    fn spawn_ext_stream(target: StreamTarget) -> CaptureResult<ActiveExtStream> {
        let slot = Arc::new(FrameSlot::default());
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

        let slot_bg = Arc::clone(&slot);
        let stop_bg = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("kyaru-ext-capture".into())
            .spawn(move || {
                let _ = run_ext_stream_loop(target, &slot_bg, &stop_bg, ready_tx);
                slot_bg.end();
            })
            .map_err(|e| CaptureError::new("wayland_ext", format!("spawn stream thread: {e}")))?;

        let guard = StreamGuard {
            stop,
            thread: Some(thread),
        };
        match ready_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Ok(ActiveExtStream {
                slot,
                _guard: guard,
                last_used: Instant::now(),
            }),
            Ok(Err(msg)) => Err(CaptureError::new("wayland_ext", msg)),
            Err(_) => Err(CaptureError::new(
                "wayland_ext",
                "Timed out starting Wayland ext-image-copy-capture stream",
            )),
        }
    }

    fn run_ext_stream_loop(
        target: StreamTarget,
        slot: &Arc<FrameSlot>,
        stop: &Arc<AtomicBool>,
        ready_tx: mpsc::Sender<Result<(), String>>,
    ) -> Result<(), String> {
        let conn = Connection::connect_to_env().map_err(|e| {
            let msg = format!("Wayland connect failed: {e}");
            let _ = ready_tx.send(Err(msg.clone()));
            msg
        })?;
        let (globals, mut queue): (_, EventQueue<StreamState>) =
            registry_queue_init(&conn).map_err(|e| {
                let msg = format!("Wayland registry init failed: {e}");
                let _ = ready_tx.send(Err(msg.clone()));
                msg
            })?;
        let qh = queue.handle();
        let shm: wl_shm::WlShm = globals.bind(&qh, 1..=1, ()).map_err(|e| {
            let msg = format!("wl_shm unavailable: {e}");
            let _ = ready_tx.send(Err(msg.clone()));
            msg
        })?;
        let cap_mgr: ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1 =
            globals.bind(&qh, 1..=1, ()).map_err(|e| {
                let msg = format!("ext_image_copy_capture_manager_v1 unavailable: {e}");
                let _ = ready_tx.send(Err(msg.clone()));
                msg
            })?;

        let mut state = StreamState::new(target.clone());
        let source = match &target {
            StreamTarget::Toplevel(_) => {
                let top_list: ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1 =
                    globals.bind(&qh, 1..=1, ()).map_err(|e| {
                        let msg = format!("ext_foreign_toplevel_list_v1 unavailable: {e}");
                        let _ = ready_tx.send(Err(msg.clone()));
                        msg
                    })?;
                let src_mgr: ext_foreign_toplevel_image_capture_source_manager_v1::ExtForeignToplevelImageCaptureSourceManagerV1 =
                    globals.bind(&qh, 1..=1, ()).map_err(|e| {
                        let msg = format!("ext_foreign_toplevel_image_capture_source_manager_v1 unavailable: {e}");
                        let _ = ready_tx.send(Err(msg.clone()));
                        msg
                    })?;
                queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
                queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
                let handle = state.found_toplevel.clone().ok_or_else(|| {
                    let msg = "Target Wayland window no longer exists".to_string();
                    let _ = ready_tx.send(Err(msg.clone()));
                    msg
                })?;
                let src = src_mgr.create_source(&handle, &qh, ());
                top_list.stop();
                src
            }
            StreamTarget::Output(_) => {
                let src_mgr: ext_output_image_capture_source_manager_v1::ExtOutputImageCaptureSourceManagerV1 =
                    globals.bind(&qh, 1..=1, ()).map_err(|e| {
                        let msg = format!("ext_output_image_capture_source_manager_v1 unavailable: {e}");
                        let _ = ready_tx.send(Err(msg.clone()));
                        msg
                    })?;
                for g in globals.contents().clone_list() {
                    if g.interface == "wl_output" {
                        let out: wl_output::WlOutput =
                            globals.registry().bind(g.name, g.version.min(4), &qh, g.name);
                        state.pending_outputs.insert(g.name, out);
                    }
                }
                queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
                let output = state.found_output.clone().ok_or_else(|| {
                    let msg = "Target Wayland output no longer exists".to_string();
                    let _ = ready_tx.send(Err(msg.clone()));
                    msg
                })?;
                src_mgr.create_source(&output, &qh, ())
            }
        };

        let session = cap_mgr.create_session(
            &source,
            ext_image_copy_capture_manager_v1::Options::empty(),
            &qh,
            (),
        );
        for _ in 0..5 {
            queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
            if state.session_ready || state.session_stopped {
                break;
            }
        }
        if state.session_stopped || state.buf_width == 0 || state.buf_height == 0 {
            let msg = "Wayland compositor rejected or stopped capture session".to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
        let Some((wl_fmt, order)) = pick_shm_format(&state.offered_formats) else {
            let msg = "Compositor offered no compatible SHM pixel format".to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        };

        let mut shm_buf =
            ShmBuffer::create(&shm, &qh, state.buf_width, state.buf_height, wl_fmt, order)
                .inspect_err(|e| {
                    let _ = ready_tx.send(Err(e.clone()));
                })?;
        let _ = ready_tx.send(Ok(()));

        let mut consecutive_failures = 0u32;
        while !stop.load(Ordering::Relaxed) && !state.session_stopped {
            let iter_start = Instant::now();
            if (state.buf_width != shm_buf.width || state.buf_height != shm_buf.height)
                && state.buf_width > 0
                && state.buf_height > 0
            {
                if let Some((f, o)) = pick_shm_format(&state.offered_formats) {
                    if let Ok(rebuilt) =
                        ShmBuffer::create(&shm, &qh, state.buf_width, state.buf_height, f, o)
                    {
                        shm_buf = rebuilt;
                    }
                }
            }

            state.frame_done = false;
            state.frame_failed = false;
            let frame = session.create_frame(&qh, ());
            frame.attach_buffer(&shm_buf.buffer);
            frame.damage_buffer(0, 0, shm_buf.width as i32, shm_buf.height as i32);
            frame.capture();
            if conn.flush().is_err() {
                break;
            }

            let wait_deadline = Instant::now() + Duration::from_millis(800);
            while !state.frame_done
                && !state.frame_failed
                && !state.session_stopped
                && !stop.load(Ordering::Relaxed)
                && Instant::now() < wait_deadline
            {
                if queue.roundtrip(&mut state).is_err() {
                    state.session_stopped = true;
                    break;
                }
            }
            frame.destroy();

            if state.frame_done {
                consecutive_failures = 0;
                let slice = unsafe { std::slice::from_raw_parts(shm_buf.ptr, shm_buf.len) };
                if let Some((w, h, rgba)) = convert_stride_to_rgba(
                    slice,
                    shm_buf.width,
                    shm_buf.height,
                    shm_buf.stride,
                    shm_buf.order,
                    None,
                ) {
                    slot.publish(w, h, rgba);
                }
            } else if state.frame_failed {
                consecutive_failures += 1;
                if consecutive_failures >= 20 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(150));
            }

            let elapsed = iter_start.elapsed();
            if elapsed < EXT_MIN_FRAME_INTERVAL {
                std::thread::sleep(EXT_MIN_FRAME_INTERVAL - elapsed);
            }
        }

        session.destroy();
        source.destroy();
        Ok(())
    }

    pub struct ExtWaylandCapture {
        ipc: Option<CompositorIpc>,
        streams: HashMap<String, ActiveExtStream>,
        self_pid: u32,
        last_inventory: Mutex<Option<(Instant, Vec<CaptureSource>)>>,
    }

    impl ExtWaylandCapture {
        /// Probes the active Wayland compositor for `ext-image-copy-capture-v1` +
        /// `ext-foreign-toplevel-list-v1` support.
        pub fn probe() -> Result<Self, String> {
            let conn =
                Connection::connect_to_env().map_err(|e| format!("Wayland connect: {e}"))?;
            let (globals, mut queue): (_, EventQueue<ListerState>) =
                registry_queue_init(&conn).map_err(|e| format!("Wayland registry: {e}"))?;
            let qh = queue.handle();
            let _cap: ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1 = globals
                .bind(&qh, 1..=1, ())
                .map_err(|_| "Compositor lacks ext-image-copy-capture-v1".to_string())?;
            let _tops: ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1 = globals
                .bind(&qh, 1..=1, ())
                .map_err(|_| "Compositor lacks ext-foreign-toplevel-list-v1".to_string())?;
            let mut st = ListerState::default();
            let _ = queue.roundtrip(&mut st);
            Ok(Self {
                ipc: CompositorIpc::detect(),
                streams: HashMap::new(),
                self_pid: std::process::id(),
                last_inventory: Mutex::new(None),
            })
        }

        fn evict_idle(&mut self) {
            let now = Instant::now();
            self.streams.retain(|_, s| {
                !s.slot.ended.load(Ordering::SeqCst)
                    && now.saturating_duration_since(s.last_used) < EXT_IDLE_EVICT
            });
        }

        fn ensure_stream(&mut self, source_id: &str) -> CaptureResult<(Arc<FrameSlot>, bool)> {
            self.evict_idle();
            if let Some(s) = self.streams.get_mut(source_id) {
                s.last_used = Instant::now();
                return Ok((Arc::clone(&s.slot), false));
            }
            if self.streams.len() >= MAX_EXT_STREAMS {
                if let Some(oldest) = self
                    .streams
                    .iter()
                    .min_by_key(|(_, s)| s.last_used)
                    .map(|(k, _)| k.clone())
                {
                    self.streams.remove(&oldest);
                }
            }
            let parsed = parse_source_id(source_id)
                .filter(|p| p.platform == CapturePlatform::Wayland)
                .ok_or_else(|| {
                    CaptureError::new("invalid_source", format!("Invalid Wayland source: {source_id}"))
                })?;
            let target = match parsed.kind {
                CaptureSourceKind::Window => StreamTarget::Toplevel(parsed.handle),
                CaptureSourceKind::Display => StreamTarget::Output(parsed.handle),
            };
            let stream = spawn_ext_stream(target)?;
            let slot = Arc::clone(&stream.slot);
            self.streams.insert(source_id.to_string(), stream);
            Ok((slot, true))
        }
    }

    impl CaptureBackend for ExtWaylandCapture {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "wayland-ext".to_string(),
                enumeration: true,
                system_picker_required: false,
                retained_session: true,
            }
        }

        fn permission(&self) -> CapturePermission {
            CapturePermission::Granted
        }

        fn request_permission(&mut self) -> bool {
            true
        }

        fn enumerate(&mut self) -> CaptureResult<Vec<CaptureSource>> {
            let conn = Connection::connect_to_env()
                .map_err(|e| CaptureError::new("wayland_ext", format!("Wayland connect: {e}")))?;
            let (globals, mut queue): (_, EventQueue<ListerState>) = registry_queue_init(&conn)
                .map_err(|e| CaptureError::new("wayland_ext", format!("Wayland registry: {e}")))?;
            let qh = queue.handle();

            let mut state = ListerState {
                mapping_mgr: globals.bind(&qh, 1..=1, ()).ok(),
                ..Default::default()
            };
            let top_list: ext_foreign_toplevel_list_v1::ExtForeignToplevelListV1 = globals
                .bind(&qh, 1..=1, ())
                .map_err(|e| CaptureError::new("wayland_ext", format!("toplevel list: {e}")))?;
            for g in globals.contents().clone_list() {
                if g.interface == "wl_output" {
                    let _: wl_output::WlOutput =
                        globals.registry().bind(g.name, g.version.min(4), &qh, g.name);
                }
            }
            let _ = queue.roundtrip(&mut state);
            let _ = queue.roundtrip(&mut state);
            top_list.stop();

            let hypr_facts = match &self.ipc {
                Some(CompositorIpc::Hyprland(sock)) => {
                    let clients = query_hyprland_socket(sock, "j/clients").unwrap_or_default();
                    let monitors = query_hyprland_socket(sock, "j/monitors").unwrap_or_default();
                    parse_hyprland_ipc(&clients, &monitors)
                }
                _ => HashMap::new(),
            };

            let mut out = Vec::new();
            for rec in state.outputs.values() {
                out.push(CaptureSource {
                    id: format_source_id(
                        CapturePlatform::Wayland,
                        CaptureSourceKind::Display,
                        &rec.name,
                        None,
                    ),
                    kind: CaptureSourceKind::Display,
                    title: if rec.description.is_empty() {
                        rec.name.clone()
                    } else {
                        format!("{} ({})", rec.name, rec.description)
                    },
                    app_name: Some("Display".to_string()),
                    pid: None,
                    bounds: rec.bounds,
                    on_screen: Some(true),
                    backend: "wayland-ext".to_string(),
                });
            }

            let mut windows: Vec<(u32, CaptureSource)> = Vec::new();
            for rec in state.toplevels.values() {
                if rec.identifier.is_empty() {
                    continue;
                }
                let facts = rec.hypr_address.and_then(|a| hypr_facts.get(&a));
                let pid = facts.and_then(|f| f.pid);
                if pid == Some(self.self_pid) {
                    continue;
                }
                let app_name = if !rec.app_id.is_empty() {
                    Some(rec.app_id.clone())
                } else {
                    facts.and_then(|f| f.app_name.clone())
                };
                let title = if !rec.title.is_empty() {
                    rec.title.clone()
                } else {
                    facts
                        .and_then(|f| f.title.clone())
                        .or_else(|| app_name.clone())
                        .unwrap_or_else(|| "Untitled Window".to_string())
                };
                let rank = facts.and_then(|f| f.rank).unwrap_or(u32::MAX);
                windows.push((
                    rank,
                    CaptureSource {
                        id: format_source_id(
                            CapturePlatform::Wayland,
                            CaptureSourceKind::Window,
                            &rec.identifier,
                            pid,
                        ),
                        kind: CaptureSourceKind::Window,
                        title,
                        app_name,
                        pid,
                        bounds: facts.and_then(|f| f.bounds),
                        on_screen: facts.and_then(|f| f.on_screen),
                        backend: "wayland-ext".to_string(),
                    },
                ));
            }
            windows.sort_by_key(|(rank, _)| *rank);
            out.extend(windows.into_iter().map(|(_, s)| s));

            if let Ok(mut guard) = self.last_inventory.lock() {
                *guard = Some((Instant::now(), out.clone()));
            }
            Ok(out)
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
            self.streams.clear();
        }
    }

    impl ExtWaylandCapture {
        fn capture_inner(
            &mut self,
            request: &CaptureRequest,
            after: Option<Instant>,
        ) -> CaptureResult<CaptureFrame> {
            let t0 = Instant::now();
            let (slot, freshly_opened) = self.ensure_stream(&request.source_id)?;
            let t_acq = Instant::now();
            let limit = if freshly_opened {
                EXT_FIRST_FRAME_WAIT
            } else {
                EXT_RUNNING_FRAME_WAIT
            };
            let latest = slot.wait_frame(limit, after).ok_or_else(|| {
                if slot.ended.load(Ordering::SeqCst) {
                    CaptureError::new("stale_source", "Captured Wayland window closed")
                } else {
                    CaptureError::new("wayland_ext", "Timed out waiting for Wayland frame")
                }
            })?;
            let bounds = self
                .last_inventory
                .lock()
                .ok()
                .and_then(|g| g.as_ref().and_then(|(_, list)| {
                    list.iter().find(|s| s.id == request.source_id).and_then(|s| s.bounds)
                }));
            Ok(build_frame(
                &request.source_id,
                latest.width,
                latest.height,
                latest.rgba.clone(),
                request.crop,
                1.0,
                bounds,
                t0,
                t_acq,
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hyprland_clients_special_workspace_and_focus_rank() {
        let clients = r#"[
          {"address":"0x55a0","pid":4242,"class":"wine.exe","title":"SubaHibi","at":[10,20],"size":[1280,720],"mapped":true,"hidden":false,"pinned":false,"workspace":{"id":2,"address":""},"monitor":0,"focusHistoryID":0},
          {"address":"0x55b0","pid":999,"class":"hidden","title":"Hidden","at":[0,0],"size":[100,100],"mapped":false,"hidden":true,"pinned":false,"workspace":{"id":2,"address":""},"monitor":0,"focusHistoryID":3}
        ]"#;
        let monitors = r#"[
          {"id":0,"name":"DP-1","activeWorkspace":{"id":2,"address":""},"specialWorkspace":{"id":0,"address":""}}
        ]"#;
        let map = parse_hyprland_ipc(clients, monitors);
        assert_eq!(map.len(), 1);
        let facts = map.get(&0x55a0).expect("client 0x55a0");
        assert_eq!(facts.pid, Some(4242));
        assert_eq!(facts.output.as_deref(), Some("DP-1"));
        assert_eq!(facts.on_screen, Some(true));
        assert!(facts.focused);
        assert_eq!(facts.rank, Some(0));
        assert_eq!(facts.bounds.unwrap().width, 1280.0);
    }
}
