//! Cross-platform, single-window embedded `libmpv` video backend rendered as a
//! native GPU underlay behind the transparent Tauri v2 WebView.
//!
//! * Loads `libmpv` dynamically at runtime via `libloading` (zero compile-time
//!   link requirement; gracefully falls back to HTML5 `<video>`).
//! * Configures `mpv` with `sub-visibility=no`, `osc=no`, `osd-level=0`, and
//!   `hwdec=auto-safe` so React remains the sole owner of subtitle overlays,
//!   Hachidori lookups, A-B looping, and telemetry.
//! * Streams incomplete BitTorrent files directly via `kyaru-torrent://`
//!   (`mpv_stream_cb_add_ro` over `librqbit::FileStream`).

pub mod ffi;
pub mod mkv;
pub mod plugins;
pub mod stream_cb;
pub mod surface;

use std::collections::HashSet;
use std::ffi::{c_char, c_double, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::Engine;
use image::{imageops::FilterType, ImageBuffer, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use tauri::WebviewWindow;
use tokio::runtime::Handle as TokioHandle;
use tokio::sync::broadcast;

use crate::db::error::DbError;
use crate::mpv::ffi::{
    mpv_event_end_file, mpv_event_log_message, mpv_event_property, mpv_handle, mpv_node,
    mpv_node_u, LibMpv, MPV_END_FILE_REASON_ERROR, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED,
    MPV_EVENT_LOG_MESSAGE, MPV_EVENT_NONE, MPV_EVENT_PROPERTY_CHANGE, MPV_EVENT_SHUTDOWN,
    MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NODE, MPV_FORMAT_NODE_ARRAY,
    MPV_FORMAT_NODE_MAP, MPV_FORMAT_NONE, MPV_FORMAT_STRING, MPV_LOG_LEVEL_ERROR,
    MPV_LOG_LEVEL_WARN,
};
use crate::mpv::stream_cb::{open_ro_cb, TorrentStreamRegistry};
use crate::mpv::surface::{create_platform_surface, NativeVideoSurface, SurfaceRect};
use crate::torrent::TorrentController;

const TIME_POS_THROTTLE: Duration = Duration::from_millis(60); // ~16.6 Hz
const DEFAULT_MAX_SCREENSHOT_WIDTH: u32 = 1280;

fn format_libmpv_fallback_reason(reason: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!(
            "{reason}. Place libmpv-2.dll in %APPDATA%\\dev.kyaru.app\\mpv\\ (or on your system PATH) and restart Kyaru to enable native libmpv playback."
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        reason.to_string()
    }
}

// =========================================================================
// Public DTOs
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoBackendCapabilities {
    pub active_backend: String,
    pub libmpv_available: bool,
    pub libmpv_version: Option<String>,
    pub loaded_path: Option<String>,
    pub surface_backend: String,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeMediaTrack {
    pub id: i64,
    /// `"audio"`, `"sub"`, or `"video"`.
    pub track_type: String,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub codec: Option<String>,
    pub external: bool,
    pub selected: bool,
    /// True for bitmap subtitle codecs (PGS/VobSub/DVBSUB).
    pub is_bitmap: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeChapter {
    pub title: Option<String>,
    pub time: f64,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoState {
    pub unit_uid: Option<String>,
    pub source_uri: Option<String>,
    pub is_torrent_stream: bool,
    pub mounted: bool,
    pub loaded: bool,
    pub time_pos: f64,
    pub duration: f64,
    #[serde(default)]
    pub demuxer_cache_time: f64,
    pub paused: bool,
    pub eof_reached: bool,
    pub paused_for_cache: bool,
    pub buffering_percent: f64,
    pub speed: f64,
    pub volume: f64,
    pub muted: bool,
    #[serde(default = "default_true")]
    pub video_enabled: bool,
    pub audio_track_id: Option<i64>,
    pub subtitle_track_id: Option<i64>,
    pub live_sub_text: Option<String>,
    pub live_sub_start: Option<f64>,
    pub live_sub_end: Option<f64>,
    pub tracks: Vec<NativeMediaTrack>,
    #[serde(default)]
    pub chapters: Vec<NativeChapter>,
    #[serde(default)]
    pub forced_script_keys: Vec<String>,
    pub error: Option<String>,
}

impl Default for NativeVideoState {
    fn default() -> Self {
        Self {
            unit_uid: None,
            source_uri: None,
            is_torrent_stream: false,
            mounted: false,
            loaded: false,
            time_pos: 0.0,
            duration: 0.0,
            demuxer_cache_time: 0.0,
            paused: true,
            eof_reached: false,
            paused_for_cache: false,
            buffering_percent: 0.0,
            speed: 1.0,
            volume: 100.0,
            muted: false,
            video_enabled: true,
            audio_track_id: None,
            subtitle_track_id: None,
            live_sub_text: None,
            live_sub_start: None,
            live_sub_end: None,
            tracks: Vec::new(),
            chapters: Vec::new(),
            forced_script_keys: Vec::new(),
            error: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum NativeVideoCommand {
    Play,
    Pause,
    TogglePause,
    Seek { seconds: f64 },
    SeekLive,
    SetSpeed { speed: f64 },
    SetVolume { volume: f64 },
    SetMute { muted: bool },
    SetVideoEnabled { enabled: bool },
    SetAudioTrack { #[serde(rename = "trackId")] track_id: i64 },
    SetSubtitleTrack { #[serde(rename = "trackId")] track_id: Option<i64> },
    Keypress { key: String },
    ScriptBinding { name: String },
    ScriptMessage { args: Vec<String> },
    Stop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoLoadResult {
    pub unit_uid: String,
    pub source_uri: String,
    pub is_torrent_stream: bool,
    pub state: NativeVideoState,
    #[serde(default)]
    pub is_live: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub youtube_video_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub available_qualities: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_quality: Option<u32>,
}

// =========================================================================
// Pure BGRA -> WebP Frame Encoding Helper (unit-testable without libmpv)
// =========================================================================

/// Converts an `mpv` `screenshot-raw` BGR0/BGRA buffer into a downscaled
/// `data:image/webp;base64,...` data URL (max width `max_width`, preserving
/// aspect ratio).
pub fn encode_bgra_frame_to_webp_data_url(
    bgra: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    max_width: u32,
) -> Result<String, DbError> {
    if width == 0 || height == 0 {
        return Err(DbError::Validation("Video frame has zero dimensions".into()));
    }
    let min_stride = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| DbError::Validation("Video frame width overflow".into()))?;
    if stride < min_stride {
        return Err(DbError::Validation("Video frame stride smaller than width*4".into()));
    }
    let required = stride
        .checked_mul(height as usize)
        .ok_or_else(|| DbError::Validation("Video frame size overflow".into()))?;
    if bgra.len() < required {
        return Err(DbError::Validation("Video frame buffer is truncated".into()));
    }

    let mut rgba_buf = vec![0u8; (width as usize) * (height as usize) * 4];
    for y in 0..height as usize {
        let src_row = &bgra[y * stride..y * stride + min_stride];
        let dst_row = &mut rgba_buf[y * min_stride..(y + 1) * min_stride];
        for px in 0..width as usize {
            let i = px * 4;
            dst_row[i] = src_row[i + 2];     // R <- B+2
            dst_row[i + 1] = src_row[i + 1]; // G
            dst_row[i + 2] = src_row[i];     // B <- B
            dst_row[i + 3] = 255;            // Opaque alpha (BGR0 ignores alpha byte)
        }
    }

    let img: RgbaImage = ImageBuffer::<Rgba<u8>, _>::from_raw(width, height, rgba_buf)
        .ok_or_else(|| DbError::Validation("Failed to build RGBA image buffer".into()))?;
    let cap_w = if max_width == 0 {
        DEFAULT_MAX_SCREENSHOT_WIDTH
    } else {
        max_width
    };
    let final_img = if width > cap_w {
        let new_h = ((height as f64) * (cap_w as f64) / (width as f64))
            .round()
            .max(1.0) as u32;
        image::imageops::resize(&img, cap_w, new_h, FilterType::Triangle)
    } else {
        img
    };

    let mut webp_bytes = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut webp_bytes);
    final_img
        .write_to(&mut cursor, image::ImageFormat::WebP)
        .map_err(|e| DbError::Validation(format!("WebP encode failed: {e}")))?;

    let b64 = base64::engine::general_purpose::STANDARD.encode(&webp_bytes);
    Ok(format!("data:image/webp;base64,{b64}"))
}

// =========================================================================
// `"scripts"` `MPV_FORMAT_NODE` (`MPV_FORMAT_NODE_ARRAY`) FFI Builder Helpers
// =========================================================================

fn script_path_to_cstring(path: &Path) -> Option<CString> {
    if path.as_os_str().is_empty() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        CString::new(path.as_os_str().as_bytes()).ok()
    }
    #[cfg(not(unix))]
    {
        CString::new(path.to_string_lossy().as_bytes()).ok()
    }
}

/// Builds an ABI-valid `MPV_FORMAT_NODE` (`MPV_FORMAT_NODE_ARRAY` of `MPV_FORMAT_STRING`)
/// for `mpv_set_option(handle, "scripts", MPV_FORMAT_NODE, &mut root_node)` and invokes `f`
/// while all backing `CString`s, `Vec<mpv_node>`, and `mpv_node_list` remain alive in memory.
fn with_scripts_option_node<R>(
    script_paths: &[PathBuf],
    f: impl FnOnce(&mut mpv_node, &[PathBuf]) -> R,
) -> R {
    let mut accepted_paths = Vec::with_capacity(script_paths.len());
    let mut cstrings = Vec::with_capacity(script_paths.len());
    for path in script_paths {
        if let Some(cs) = script_path_to_cstring(path) {
            accepted_paths.push(path.clone());
            cstrings.push(cs);
        } else if !path.as_os_str().is_empty() {
            eprintln!(
                "[kyaru:mpv] skipping script path containing interior NUL byte: {:?}",
                path
            );
        }
    }
    let mut elem_nodes: Vec<mpv_node> = cstrings
        .iter()
        .map(|cs| mpv_node {
            u: mpv_node_u {
                string: cs.as_ptr() as *mut c_char,
            },
            format: MPV_FORMAT_STRING,
        })
        .collect();
    let mut list = ffi::mpv_node_list {
        num: elem_nodes.len() as c_int,
        values: if elem_nodes.is_empty() {
            std::ptr::null_mut()
        } else {
            elem_nodes.as_mut_ptr()
        },
        keys: std::ptr::null_mut(),
    };
    let mut root_node = mpv_node {
        u: mpv_node_u {
            list: &mut list as *mut ffi::mpv_node_list,
        },
        format: MPV_FORMAT_NODE_ARRAY,
    };
    let out = f(&mut root_node, &accepted_paths);
    // Keep backing allocations alive until after `f` finishes inspecting raw pointers.
    drop(elem_nodes);
    drop(cstrings);
    out
}

fn diff_new_script_paths(
    plan_scripts: &[PathBuf],
    already_loaded: &HashSet<PathBuf>,
) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for sp in plan_scripts {
        if script_path_to_cstring(sp).is_none() {
            continue;
        }
        if already_loaded.contains(sp) || !seen.insert(sp.clone()) {
            continue;
        }
        out.push(sp.clone());
    }
    out
}

const MAX_RECENT_MPV_ERRORS: usize = 12;

/// Matches upstream mpv `ytdl_hook.lua`: only forward safe request headers
/// (`Referer`, `Cookie`, `X-Forwarded-For`) to `http-header-fields` instead of
/// sending browser-navigation headers like `Accept: text/html` or
/// `Sec-Fetch-Mode: navigate` to media CDNs (`googlevideo.com`).
fn build_mpv_http_header_fields(
    referer_url: Option<&str>,
    extra_headers: Option<&std::collections::HashMap<String, String>>,
) -> Vec<String> {
    let mut header_fields: Vec<String> = Vec::new();
    let mut has_referer = false;
    if let Some(ref_url) = referer_url.map(str::trim).filter(|s| !s.is_empty()) {
        header_fields.push(format!("Referer: {ref_url}"));
        has_referer = true;
    }
    if let Some(headers) = extra_headers {
        let mut keys: Vec<&String> = headers.keys().collect();
        keys.sort();
        for k in keys {
            let key = k.trim();
            let val = headers[k].trim();
            if key.is_empty() || val.is_empty() {
                continue;
            }
            if key.eq_ignore_ascii_case("referer") {
                if !has_referer {
                    header_fields.push(format!("Referer: {val}"));
                    has_referer = true;
                }
            } else if key.eq_ignore_ascii_case("cookie")
                || key.eq_ignore_ascii_case("x-forwarded-for")
            {
                header_fields.push(format!("{key}: {val}"));
            }
        }
    }
    header_fields
}

/// Serializes yt-dlp's single-line `cookies` JSON field into Netscape
/// `cookies.txt` format for `libmpv`'s `cookies-file = memory://...` property
/// (mirroring mpv's `ytdl_hook.lua`).
fn serialize_ytdlp_cookies_netscape(cookies_line: &str, url: &str) -> Option<String> {
    let trimmed = cookies_line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let default_host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()));

    #[derive(Default)]
    struct CookieEntry {
        name: String,
        value: String,
        domain: Option<String>,
        path: Option<String>,
        expires: Option<String>,
        secure: bool,
    }

    let mut parsed: Vec<CookieEntry> = Vec::new();
    let mut current: Option<CookieEntry> = None;
    for raw_part in trimmed.split(';') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        if part.eq_ignore_ascii_case("secure") {
            if let Some(c) = current.as_mut() {
                c.secure = true;
            }
            continue;
        }
        let Some((raw_name, raw_val)) = part.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        let val = raw_val.trim();
        if name.is_empty() {
            continue;
        }
        match name.to_ascii_lowercase().as_str() {
            "domain" => {
                if let Some(c) = current.as_mut() {
                    if !val.is_empty() {
                        c.domain = Some(val.to_string());
                    }
                }
            }
            "path" => {
                if let Some(c) = current.as_mut() {
                    if !val.is_empty() {
                        c.path = Some(val.to_string());
                    }
                }
            }
            "expires" | "max-age" => {
                if let Some(c) = current.as_mut() {
                    if val.chars().all(|ch| ch.is_ascii_digit()) && !val.is_empty() {
                        c.expires = Some(val.to_string());
                    }
                }
            }
            "httponly" | "samesite" | "priority" | "partitioned" => {}
            _ => {
                if let Some(prev) = current.take() {
                    if !prev.name.is_empty() && prev.domain.is_some() {
                        parsed.push(prev);
                    }
                }
                current = Some(CookieEntry {
                    name: name.to_string(),
                    value: val.trim_matches('"').to_string(),
                    domain: default_host.clone(),
                    path: None,
                    expires: None,
                    secure: false,
                });
            }
        }
    }
    if let Some(last) = current {
        if !last.name.is_empty() && last.domain.is_some() {
            parsed.push(last);
        }
    }
    if parsed.is_empty() {
        return None;
    }

    let mut out = String::new();
    for c in parsed {
        let Some(domain) = c.domain else { continue };
        let include_subdomains = if domain.starts_with('.') { "TRUE" } else { "FALSE" };
        let path = c.path.as_deref().unwrap_or("/");
        let secure = if c.secure { "TRUE" } else { "FALSE" };
        let expires = c.expires.as_deref().unwrap_or("0");
        out.push_str(&format!(
            "{domain}\t{include_subdomains}\t{path}\t{secure}\t{expires}\t{}\t{}\n",
            c.name, c.value
        ));
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn should_capture_mpv_log(prefix: &str, log_level: c_int, text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    if log_level <= MPV_LOG_LEVEL_ERROR {
        return true;
    }
    if log_level <= MPV_LOG_LEVEL_WARN {
        let lower = trimmed.to_ascii_lowercase();
        let network_prefix = matches!(prefix, "ffmpeg" | "stream" | "cplayer" | "ytdl_hook");
        return network_prefix
            && (lower.contains("http error")
                || lower.contains("403")
                || lower.contains("404")
                || lower.contains("410")
                || lower.contains("503")
                || lower.contains("failed to open")
                || lower.contains("timed out")
                || lower.contains("protocol")
                || lower.contains("ssl")
                || lower.contains("tls"));
    }
    false
}

fn format_mpv_end_file_error(
    base_err: &str,
    recent_logs: &[String],
    is_youtube: bool,
) -> String {
    let best_detail = recent_logs
        .iter()
        .rev()
        .find(|line| {
            let l = line.to_ascii_lowercase();
            l.contains("http error")
                || l.contains("403 forbidden")
                || l.contains("404 not found")
                || l.contains("410 gone")
                || l.contains("503 service")
                || l.contains("connection refused")
                || l.contains("timed out")
                || l.contains("protocol not found")
                || l.contains("tls")
                || l.contains("ssl")
        })
        .or_else(|| recent_logs.last())
        .map(String::as_str);

    let combined_lower = recent_logs.join("\n").to_ascii_lowercase();
    let is_http_403 = combined_lower.contains("403") || combined_lower.contains("forbidden");

    match best_detail {
        Some(detail) if is_youtube && is_http_403 => format!(
            "{base_err}: {detail}. YouTube rejected the stream URL — try retrying, updating yt-dlp, installing deno/node, or checking YouTube cookies in Import Video."
        ),
        Some(detail) => format!("{base_err}: {detail}"),
        None if is_youtube => format!(
            "{base_err}. YouTube stream could not be opened — try retrying, updating yt-dlp, or checking YouTube cookies in Import Video."
        ),
        None => base_err.to_string(),
    }
}

// =========================================================================
// NativeVideoController
// =========================================================================

struct MpvInstance {
    lib: Arc<LibMpv>,
    handle: *mut mpv_handle,
    stream_registry: Arc<TorrentStreamRegistry>,
    stop_flag: Arc<AtomicBool>,
    event_thread: Mutex<Option<JoinHandle<()>>>,
    loaded_scripts: Mutex<HashSet<PathBuf>>,
    input_default_bindings_enabled: bool,
}

unsafe impl Send for MpvInstance {}
unsafe impl Sync for MpvInstance {}

impl MpvInstance {
    fn stop_event_thread(&self) {
        self.stop_flag.store(true, Ordering::Release);
        self.stream_registry.cancel_all();
        unsafe { (self.lib.wakeup)(self.handle) };
        if let Ok(mut guard) = self.event_thread.lock() {
            if let Some(jh) = guard.take() {
                let _ = jh.join();
            }
        }
    }
}

impl Drop for MpvInstance {
    fn drop(&mut self) {
        self.stop_event_thread();
        if !self.handle.is_null() {
            unsafe { (self.lib.terminate_destroy)(self.handle) };
            self.handle = std::ptr::null_mut();
        }
    }
}

struct ControllerInner {
    resource_dirs: Vec<PathBuf>,
    load_probe: Mutex<Option<Result<Arc<LibMpv>, String>>>,
    instance: Mutex<Option<Arc<MpvInstance>>>,
    lifecycle_lock: Mutex<()>,
    plugin_plan: Mutex<Option<plugins::MpvRuntimePluginPlan>>,
    plugin_plan_dirty: AtomicBool,
    surface: Box<dyn NativeVideoSurface>,
    mount_generation: std::sync::atomic::AtomicU64,
    state: Arc<Mutex<NativeVideoState>>,
    recent_errors: Arc<Mutex<Vec<String>>>,
    current_source_is_youtube: Arc<AtomicBool>,
    events: broadcast::Sender<NativeVideoState>,
    torrents: TorrentController,
    runtime: TokioHandle,
}

#[derive(Clone)]
pub struct NativeVideoController {
    inner: Arc<ControllerInner>,
}

impl NativeVideoController {
    pub fn new(
        resource_dirs: Vec<PathBuf>,
        torrents: TorrentController,
        runtime: TokioHandle,
    ) -> Self {
        Self::new_with_surface(resource_dirs, torrents, runtime, create_platform_surface())
    }

    fn new_with_surface(
        resource_dirs: Vec<PathBuf>,
        torrents: TorrentController,
        runtime: TokioHandle,
        surface: Box<dyn NativeVideoSurface>,
    ) -> Self {
        let (events, _) = broadcast::channel(64);
        Self {
            inner: Arc::new(ControllerInner {
                resource_dirs,
                load_probe: Mutex::new(None),
                instance: Mutex::new(None),
                lifecycle_lock: Mutex::new(()),
                plugin_plan: Mutex::new(None),
                plugin_plan_dirty: AtomicBool::new(false),
                surface,
                mount_generation: std::sync::atomic::AtomicU64::new(0),
                state: Arc::new(Mutex::new(NativeVideoState::default())),
                recent_errors: Arc::new(Mutex::new(Vec::new())),
                current_source_is_youtube: Arc::new(AtomicBool::new(false)),
                events,
                torrents,
                runtime,
            }),
        }
    }

    /// Updates the runtime plugin plan (enabled scripts, `config-dir`, and OSD mode).
    /// When the video surface is not mounted, drops any idle cached `libmpv` instance so
    /// the next player session boots cleanly with the updated scripts and `script-opts`.
    /// When currently mounted, marks `plugin_plan_dirty` so `unmount()` tears down the
    /// instance for the next session, applies `osd-level` immediately, and dynamically
    /// loads any newly added script paths if `input-default-bindings=yes` is already active.
    pub fn set_plugin_plan(&self, plan: plugins::MpvRuntimePluginPlan) {
        let allow_osd = plan.allow_mpv_osd;
        let plan_enabled = plan.enabled;
        let plan_scripts = plan.script_paths.clone();
        if let Ok(mut guard) = self.inner.plugin_plan.lock() {
            *guard = Some(plan);
        }
        if !self.inner.surface.is_mounted() {
            self.inner.plugin_plan_dirty.store(false, Ordering::Release);
            let taken = self.inner.instance.lock().ok().and_then(|mut g| g.take());
            if let Some(inst) = taken {
                inst.stop_event_thread();
                drop(inst);
            }
        } else {
            self.inner.plugin_plan_dirty.store(true, Ordering::Release);
            if let Some(inst) = self
                .inner
                .instance
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(Arc::clone))
            {
                let _ = self.set_prop_string(
                    &inst.lib,
                    inst.handle,
                    "osd-level",
                    if allow_osd { "1" } else { "0" },
                );
                if plan_enabled && inst.input_default_bindings_enabled {
                    let new_scripts = inst
                        .loaded_scripts
                        .lock()
                        .map(|loaded| diff_new_script_paths(&plan_scripts, &loaded))
                        .unwrap_or_default();
                    for sp_buf in new_scripts {
                        match self.send_load_script(&inst.lib, inst.handle, &sp_buf) {
                            Ok(()) => {
                                if let Ok(mut loaded) = inst.loaded_scripts.lock() {
                                    loaded.insert(sp_buf);
                                }
                            }
                            Err(err) => {
                                eprintln!(
                                    "[kyaru:mpv] dynamic load-script '{}' failed: {err}",
                                    sp_buf.to_string_lossy()
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    pub fn has_plugin_plan(&self) -> bool {
        self.inner
            .plugin_plan
            .lock()
            .map(|g| g.is_some())
            .unwrap_or(false)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<NativeVideoState> {
        self.inner.events.subscribe()
    }

    pub fn snapshot(&self) -> NativeVideoState {
        self.inner
            .state
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub fn current_mount_generation(&self) -> u64 {
        self.inner.mount_generation.load(Ordering::Acquire)
    }

    fn probe_libmpv(&self) -> Result<Arc<LibMpv>, String> {
        let mut guard = self
            .inner
            .load_probe
            .lock()
            .map_err(|_| "libmpv probe lock poisoned".to_string())?;
        if let Some(cached) = guard.as_ref() {
            return cached.clone();
        }
        let res = LibMpv::load_with_dirs(&self.inner.resource_dirs).map_err(|e| e.to_string());
        *guard = Some(res.clone());
        res
    }

    pub fn capabilities(&self) -> VideoBackendCapabilities {
        if std::env::var("KYARU_DISABLE_LIBMPV")
            .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        {
            return VideoBackendCapabilities {
                active_backend: "html5".into(),
                libmpv_available: false,
                libmpv_version: None,
                loaded_path: None,
                surface_backend: self.inner.surface.backend_name().into(),
                fallback_reason: Some(
                    "Disabled via KYARU_DISABLE_LIBMPV; using HTML5 <video>".into(),
                ),
            };
        }
        if !self.inner.surface.is_supported() {
            return VideoBackendCapabilities {
                active_backend: "html5".into(),
                libmpv_available: false,
                libmpv_version: None,
                loaded_path: None,
                surface_backend: self.inner.surface.backend_name().into(),
                fallback_reason: Some(format!(
                    "Native GPU underlay ({}) is not yet enabled on this OS; using HTML5 <video>",
                    self.inner.surface.backend_name()
                )),
            };
        }
        match self.probe_libmpv() {
            Ok(lib) => VideoBackendCapabilities {
                active_backend: "libmpv".into(),
                libmpv_available: true,
                libmpv_version: Some(lib.api_version_string()),
                loaded_path: Some(lib.loaded_path.clone()),
                surface_backend: self.inner.surface.backend_name().into(),
                fallback_reason: None,
            },
            Err(reason) => VideoBackendCapabilities {
                active_backend: "html5".into(),
                libmpv_available: false,
                libmpv_version: None,
                loaded_path: None,
                surface_backend: self.inner.surface.backend_name().into(),
                fallback_reason: Some(format_libmpv_fallback_reason(&reason)),
            },
        }
    }

    fn emit_state(&self) {
        if let Ok(st) = self.inner.state.lock() {
            let _ = self.inner.events.send(st.clone());
        }
    }

    fn ensure_instance(&self) -> Result<Arc<MpvInstance>, DbError> {
        let mut guard = self
            .inner
            .instance
            .lock()
            .map_err(|_| DbError::Validation("mpv controller lock poisoned".into()))?;
        if let Some(inst) = guard.as_ref() {
            return Ok(Arc::clone(inst));
        }

        let lib = self.probe_libmpv().map_err(DbError::Validation)?;
        #[cfg(target_os = "linux")]
        unsafe {
            libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr());
        }
        #[cfg(target_os = "windows")]
        unsafe {
            // MSVC UCRT `LC_NUMERIC` is 4 (`<locale.h>`).
            const LC_NUMERIC: c_int = 4;
            extern "C" {
                fn setlocale(category: c_int, locale: *const c_char) -> *const c_char;
            }
            setlocale(LC_NUMERIC, c"C".as_ptr());
        }
        let handle = unsafe { (lib.create)() };
        if handle.is_null() {
            return Err(DbError::Validation("mpv_create returned null".into()));
        }

        let plan = self
            .inner
            .plugin_plan
            .lock()
            .ok()
            .and_then(|g| g.clone());
        self.inner.plugin_plan_dirty.store(false, Ordering::Release);

        let mut loaded_scripts_set: HashSet<PathBuf> = HashSet::new();
        let mut fallback_load_scripts: Vec<PathBuf> = Vec::new();
        let mut input_default_bindings_enabled = false;

        if let Some(ref p) = plan {
            if p.enabled {
                let cfg_dir = p.config_dir.to_string_lossy().into_owned();
                for (k, v) in [
                    ("config", "yes"),
                    ("config-dir", cfg_dir.as_str()),
                    ("load-scripts", "no"),
                ] {
                    match (CString::new(k), CString::new(v)) {
                        (Ok(kc), Ok(vc)) => {
                            let rc =
                                unsafe { (lib.set_option_string)(handle, kc.as_ptr(), vc.as_ptr()) };
                            if rc < 0 {
                                eprintln!(
                                    "[kyaru:mpv] mpv_set_option_string('{k}={v}') failed ({rc}): {}",
                                    lib.err_to_string(rc)
                                );
                            }
                        }
                        _ => {
                            eprintln!(
                                "[kyaru:mpv] skipping option '{k}' due to interior NUL byte"
                            );
                        }
                    }
                }
                // libmpv defaults `input-default-bindings=no`, which silently disables
                // script `mp.add_key_binding(...)` hotkeys. Disable compiled-in `etc/input.conf`
                // defaults first (`input-builtin-bindings=no`, libmpv >= 0.34) and only enable
                // `input-default-bindings=yes` when that succeeds so built-in keys like
                // `q`/`Q`/`Ctrl+c` can never quit the embedded player.
                let builtin_rc = unsafe {
                    (lib.set_option_string)(
                        handle,
                        c"input-builtin-bindings".as_ptr(),
                        c"no".as_ptr(),
                    )
                };
                if builtin_rc < 0 {
                    eprintln!(
                        "[kyaru:mpv] mpv_set_option_string('input-builtin-bindings=no') failed ({builtin_rc}): {}",
                        lib.err_to_string(builtin_rc)
                    );
                } else {
                    let default_rc = unsafe {
                        (lib.set_option_string)(
                            handle,
                            c"input-default-bindings".as_ptr(),
                            c"yes".as_ptr(),
                        )
                    };
                    if default_rc < 0 {
                        eprintln!(
                            "[kyaru:mpv] mpv_set_option_string('input-default-bindings=yes') failed ({default_rc}): {}",
                            lib.err_to_string(default_rc)
                        );
                    } else {
                        input_default_bindings_enabled = true;
                    }
                }
                if !p.script_paths.is_empty() {
                    with_scripts_option_node(&p.script_paths, |root_node, accepted_paths| {
                        if accepted_paths.is_empty() {
                            return;
                        }
                        let scripts_rc = unsafe {
                            (lib.set_option)(
                                handle,
                                c"scripts".as_ptr(),
                                MPV_FORMAT_NODE,
                                (root_node as *mut mpv_node) as *mut c_void,
                            )
                        };
                        if scripts_rc < 0 {
                            eprintln!(
                                "[kyaru:mpv] mpv_set_option('scripts', MPV_FORMAT_NODE) failed ({scripts_rc}): {}; falling back to post-init load-script",
                                lib.err_to_string(scripts_rc)
                            );
                            fallback_load_scripts.extend_from_slice(accepted_paths);
                        } else {
                            loaded_scripts_set.extend(accepted_paths.iter().cloned());
                        }
                    });
                }
            }
        }

        let osd_level = if plan.as_ref().is_some_and(|p| p.allow_mpv_osd) {
            "1"
        } else {
            "0"
        };

        // React owns subtitles, OSC, and telemetry; enforce protected underlay options last.
        let options = [
            ("vo", "libmpv"),
            ("hwdec", "auto-safe"),
            ("sub-visibility", "no"),
            ("sub-auto", "no"),
            ("osc", "no"),
            ("osd-level", osd_level),
            ("keep-open", "yes"),
            ("idle", "yes"),
            ("audio-display", "no"),
            ("volume-max", "150"),
            // Network streaming & cache resilience (prevents YouTube CDN micro-stutters
            // and silently recovers dropped HTTP/HLS connections).
            ("cache", "yes"),
            ("demuxer-max-bytes", "150MiB"),
            ("demuxer-max-back-bytes", "50MiB"),
            ("demuxer-readahead-secs", "60"),
            ("cache-pause-wait", "3"),
            ("network-timeout", "15"),
            (
                "stream-lavf-o",
                "reconnect=1,reconnect_streamed=1,reconnect_delay_max=5,reconnect_on_network_error=1,reconnect_on_http_error=5xx",
            ),
        ];
        for (k, v) in options {
            let kc = CString::new(k).unwrap();
            let vc = CString::new(v).unwrap();
            let rc = unsafe { (lib.set_option_string)(handle, kc.as_ptr(), vc.as_ptr()) };
            if rc < 0 && matches!(k, "vo" | "sub-visibility") {
                unsafe { (lib.terminate_destroy)(handle) };
                return Err(DbError::Validation(format!(
                    "mpv_set_option_string('{k}') failed: {}",
                    lib.err_to_string(rc)
                )));
            }
        }

        let init_rc = unsafe { (lib.initialize)(handle) };
        if init_rc < 0 {
            unsafe { (lib.terminate_destroy)(handle) };
            return Err(DbError::Validation(format!(
                "mpv_initialize failed: {}",
                lib.err_to_string(init_rc)
            )));
        }

        // Capture libmpv warning/error logs so load failures surface the real
        // FFmpeg/HTTP error instead of an opaque "loading failed" string.
        let _ = unsafe { (lib.request_log_messages)(handle, c"warn".as_ptr()) };

        for script_path in &fallback_load_scripts {
            match self.send_load_script(&lib, handle, script_path) {
                Ok(()) => {
                    loaded_scripts_set.insert(script_path.clone());
                }
                Err(err) => {
                    eprintln!(
                        "[kyaru:mpv] fallback load-script '{}' failed: {err}",
                        script_path.to_string_lossy()
                    );
                }
            }
        }

        let stream_registry =
            TorrentStreamRegistry::new(self.inner.runtime.clone(), self.inner.torrents.clone());
        let proto = c"kyaru-torrent";
        let reg_ptr = Arc::as_ptr(&stream_registry) as *mut c_void;
        let cb_rc =
            unsafe { (lib.stream_cb_add_ro)(handle, proto.as_ptr(), reg_ptr, Some(open_ro_cb)) };
        if cb_rc < 0 {
            unsafe { (lib.terminate_destroy)(handle) };
            return Err(DbError::Validation(format!(
                "mpv_stream_cb_add_ro failed: {}",
                lib.err_to_string(cb_rc)
            )));
        }

        // Observe all playback, cache, track, chapter, and live-subtitle properties.
        let observed: &[(&str, i32)] = &[
            ("time-pos", MPV_FORMAT_DOUBLE),
            ("duration", MPV_FORMAT_DOUBLE),
            ("pause", MPV_FORMAT_FLAG),
            ("eof-reached", MPV_FORMAT_FLAG),
            ("paused-for-cache", MPV_FORMAT_FLAG),
            ("cache-buffering-state", MPV_FORMAT_DOUBLE),
            ("speed", MPV_FORMAT_DOUBLE),
            ("volume", MPV_FORMAT_DOUBLE),
            ("mute", MPV_FORMAT_FLAG),
            ("track-list", MPV_FORMAT_NODE),
            ("chapter-list", MPV_FORMAT_NODE),
            ("aid", MPV_FORMAT_INT64),
            ("sid", MPV_FORMAT_INT64),
            ("sub-text", MPV_FORMAT_STRING),
            ("sub-start", MPV_FORMAT_DOUBLE),
            ("sub-end", MPV_FORMAT_DOUBLE),
        ];
        for (name, fmt) in observed {
            let cname = CString::new(*name).unwrap();
            let rc = unsafe { (lib.observe_property)(handle, 0, cname.as_ptr(), *fmt) };
            if rc < 0 {
                unsafe { (lib.terminate_destroy)(handle) };
                return Err(DbError::Validation(format!(
                    "mpv_observe_property('{name}') failed: {}",
                    lib.err_to_string(rc)
                )));
            }
        }
        // Best-effort observe `input-bindings` (added in libmpv 0.35) so the UI can detect
        // active forced script bindings (e.g. interactive plugin OSD menus like Videoclip).
        let _ = unsafe {
            (lib.observe_property)(handle, 0, c"input-bindings".as_ptr(), MPV_FORMAT_NODE)
        };
        // Best-effort observe `demuxer-cache-time` so live HLS/DASH streams can compute live-edge lag.
        let _ = unsafe {
            (lib.observe_property)(
                handle,
                0,
                c"demuxer-cache-time".as_ptr(),
                MPV_FORMAT_DOUBLE,
            )
        };

        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_lib = Arc::clone(&lib);
        let thread_state = Arc::clone(&self.inner.state);
        let thread_recent_errors = Arc::clone(&self.inner.recent_errors);
        let thread_is_youtube = Arc::clone(&self.inner.current_source_is_youtube);
        let thread_events = self.inner.events.clone();
        let thread_stop = Arc::clone(&stop_flag);
        let handle_addr = handle as usize;

        let event_thread = match std::thread::Builder::new()
            .name("kyaru-mpv-events".into())
            .spawn(move || {
                let ctx = handle_addr as *mut mpv_handle;
                let mut last_time_emit: Option<Instant> = None;
                while !thread_stop.load(Ordering::Acquire) {
                    let ev_ptr = unsafe { (thread_lib.wait_event)(ctx, 0.25) };
                    if ev_ptr.is_null() {
                        continue;
                    }
                    let ev = unsafe { &*ev_ptr };
                    match ev.event_id {
                        MPV_EVENT_NONE => continue,
                        MPV_EVENT_SHUTDOWN => break,
                        MPV_EVENT_LOG_MESSAGE => {
                            if !ev.data.is_null() {
                                let lm = unsafe { &*(ev.data as *const mpv_event_log_message) };
                                let prefix = if lm.prefix.is_null() {
                                    "mpv".to_string()
                                } else {
                                    unsafe { CStr::from_ptr(lm.prefix) }
                                        .to_string_lossy()
                                        .into_owned()
                                };
                                let text = if lm.text.is_null() {
                                    String::new()
                                } else {
                                    unsafe { CStr::from_ptr(lm.text) }
                                        .to_string_lossy()
                                        .trim()
                                        .to_string()
                                };
                                if should_capture_mpv_log(&prefix, lm.log_level, &text) {
                                    eprintln!("[kyaru:mpv:{prefix}] {text}");
                                    if let Ok(mut errs) = thread_recent_errors.lock() {
                                        errs.push(text);
                                        if errs.len() > MAX_RECENT_MPV_ERRORS {
                                            let drain = errs.len() - MAX_RECENT_MPV_ERRORS;
                                            errs.drain(0..drain);
                                        }
                                    }
                                }
                            }
                        }
                        MPV_EVENT_FILE_LOADED => {
                            if let Ok(mut errs) = thread_recent_errors.lock() {
                                errs.clear();
                            }
                            let mut paused_flag: c_int = 0;
                            let got_pause = unsafe {
                                (thread_lib.get_property)(
                                    ctx,
                                    c"pause".as_ptr(),
                                    MPV_FORMAT_FLAG,
                                    (&mut paused_flag as *mut c_int) as *mut c_void,
                                )
                            } == 0;
                            if let Ok(mut st) = thread_state.lock() {
                                st.loaded = true;
                                st.eof_reached = false;
                                if got_pause {
                                    st.paused = paused_flag != 0;
                                }
                                st.error = None;
                                let _ = thread_events.send(st.clone());
                            }
                        }
                        MPV_EVENT_END_FILE => {
                            if !ev.data.is_null() {
                                let ef = unsafe { &*(ev.data as *const mpv_event_end_file) };
                                if ef.reason == MPV_END_FILE_REASON_ERROR && ef.error < 0 {
                                    let base_msg = thread_lib.err_to_string(ef.error);
                                    let logs = thread_recent_errors
                                        .lock()
                                        .map(|g| g.clone())
                                        .unwrap_or_default();
                                    let is_yt = thread_is_youtube.load(Ordering::Acquire);
                                    let msg = format_mpv_end_file_error(&base_msg, &logs, is_yt);
                                    if let Ok(mut st) = thread_state.lock() {
                                        st.error = Some(msg);
                                        let _ = thread_events.send(st.clone());
                                    }
                                }
                            }
                        }
                        MPV_EVENT_PROPERTY_CHANGE => {
                            if ev.data.is_null() {
                                continue;
                            }
                            let prop = unsafe { &*(ev.data as *const mpv_event_property) };
                            if prop.name.is_null() {
                                continue;
                            }
                            let prop_name = unsafe { CStr::from_ptr(prop.name) }.to_string_lossy();
                            let is_time_pos = prop_name == "time-pos";
                            let updated = if let Ok(mut st) = thread_state.lock() {
                                unsafe {
                                    apply_property_change(&mut st, &prop_name, prop.format, prop.data)
                                }
                            } else {
                                false
                            };
                            if !updated {
                                continue;
                            }
                            if is_time_pos {
                                let should_emit = last_time_emit
                                    .map(|prev| prev.elapsed() >= TIME_POS_THROTTLE)
                                    .unwrap_or(true);
                                if should_emit {
                                    last_time_emit = Some(Instant::now());
                                    if let Ok(st) = thread_state.lock() {
                                        let _ = thread_events.send(st.clone());
                                    }
                                }
                            } else if let Ok(st) = thread_state.lock() {
                                let _ = thread_events.send(st.clone());
                            }
                        }
                        _ => {}
                    }
                }
            }) {
            Ok(jh) => jh,
            Err(e) => {
                unsafe { (lib.terminate_destroy)(handle) };
                return Err(DbError::Validation(format!(
                    "Failed to spawn mpv event thread: {e}"
                )));
            }
        };

        let inst = Arc::new(MpvInstance {
            lib,
            handle,
            stream_registry,
            stop_flag,
            event_thread: Mutex::new(Some(event_thread)),
            loaded_scripts: Mutex::new(loaded_scripts_set),
            input_default_bindings_enabled,
        });
        *guard = Some(Arc::clone(&inst));
        Ok(inst)
    }

    pub fn mount(&self, window: &WebviewWindow, rect: SurfaceRect) -> Result<NativeVideoState, DbError> {
        let _lifecycle = self
            .inner
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !self.inner.surface.is_supported() {
            return Err(DbError::Validation(format!(
                "Native GPU underlay ({}) is not supported on this OS",
                self.inner.surface.backend_name()
            )));
        }
        let inst = self.ensure_instance()?;
        self.inner
            .surface
            .mount(window, Arc::clone(&inst.lib), inst.handle, rect)?;
        self.inner.mount_generation.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut st) = self.inner.state.lock() {
            st.mounted = true;
            st.error = None;
        }
        self.emit_state();
        Ok(self.snapshot())
    }

    pub fn set_rect(&self, window: &WebviewWindow, rect: SurfaceRect) -> Result<(), DbError> {
        if self.inner.surface.is_mounted() {
            self.inner.surface.set_rect(window, rect)?;
        }
        Ok(())
    }

    pub fn load_source(
        &self,
        unit_uid: &str,
        source_uri: &str,
        is_torrent_stream: bool,
        expected_generation: Option<u64>,
    ) -> Result<NativeVideoLoadResult, DbError> {
        self.load_source_with_referer(
            unit_uid,
            source_uri,
            is_torrent_stream,
            expected_generation,
            None,
            None,
            None,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn load_source_with_referer(
        &self,
        unit_uid: &str,
        source_uri: &str,
        is_torrent_stream: bool,
        expected_generation: Option<u64>,
        referer_url: Option<&str>,
        audio_url: Option<&str>,
        user_agent: Option<&str>,
        extra_headers: Option<&std::collections::HashMap<String, String>>,
        cookies: Option<&str>,
    ) -> Result<NativeVideoLoadResult, DbError> {
        if let Some(expected) = expected_generation {
            if !self.inner.surface.is_mounted()
                || self.inner.mount_generation.load(Ordering::Acquire) != expected
            {
                return Err(DbError::Validation(
                    "Native video surface unmounted before load completed".into(),
                ));
            }
        }
        let inst = self.ensure_instance()?;
        let is_youtube_source = referer_url.is_some_and(crate::video::is_youtube_url)
            || source_uri.contains("googlevideo.com");
        self.inner
            .current_source_is_youtube
            .store(is_youtube_source, Ordering::Release);
        if let Ok(mut errs) = self.inner.recent_errors.lock() {
            errs.clear();
        }
        if let Ok(mut st) = self.inner.state.lock() {
            st.unit_uid = Some(unit_uid.to_string());
            st.source_uri = Some(source_uri.to_string());
            st.is_torrent_stream = is_torrent_stream;
            st.loaded = false;
            st.paused = false;
            st.time_pos = 0.0;
            st.duration = 0.0;
            st.demuxer_cache_time = 0.0;
            st.eof_reached = false;
            st.live_sub_text = None;
            st.live_sub_start = None;
            st.live_sub_end = None;
            st.tracks.clear();
            st.chapters.clear();
            st.error = None;
        }
        // Apply yt-dlp's matched User-Agent so googlevideo.com doesn't throttle
        // connections due to client/UA mismatch, or restore libmpv's default.
        if let Some(ua) = user_agent.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = self.set_prop_string(&inst.lib, inst.handle, "user-agent", ua);
        } else {
            let _ = self.set_prop_string(&inst.lib, inst.handle, "user-agent", "libmpv");
        }
        // Forward only safe request headers (Referer for po5/mpv_sponsorblock,
        // Cookie, X-Forwarded-For) matching upstream mpv ytdl_hook.lua.
        let header_fields = build_mpv_http_header_fields(referer_url, extra_headers);
        let header_refs: Vec<&str> = header_fields.iter().map(String::as_str).collect();
        let _ = self.set_prop_string_list(
            &inst.lib,
            inst.handle,
            "http-header-fields",
            &header_refs,
        );
        // Forward yt-dlp extracted session cookies (when browser/file cookies are enabled)
        // using libmpv's in-memory Netscape cookie jar, or clear for non-cookie sources.
        if let Some(netscape_cookies) = cookies
            .and_then(|c| serialize_ytdlp_cookies_netscape(c, source_uri))
        {
            let mem_uri = format!("memory://{netscape_cookies}");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies", "yes");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies-file", &mem_uri);
        } else {
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies", "no");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies-file", "");
        }
        // Attach separate DASH audio stream when present (e.g. YouTube 1080p/1440p/4K),
        // or clear previous audio-files so switching to muxed/local sources does not leak audio.
        if let Some(aurl) = audio_url.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = self.set_prop_string_list(&inst.lib, inst.handle, "audio-files", &[aurl]);
        } else {
            let _ = self.set_prop_string_list(&inst.lib, inst.handle, "audio-files", &[]);
        }
        let _ = self.set_prop_string(&inst.lib, inst.handle, "pause", "no");
        self.send_command(&inst.lib, inst.handle, &["loadfile", source_uri, "replace"])?;
        self.emit_state();
        Ok(NativeVideoLoadResult {
            unit_uid: unit_uid.to_string(),
            source_uri: source_uri.to_string(),
            is_torrent_stream,
            state: self.snapshot(),
            is_live: false,
            live_status: None,
            youtube_video_id: None,
            available_qualities: Vec::new(),
            active_quality: None,
        })
    }

    pub fn command(&self, cmd: NativeVideoCommand) -> Result<NativeVideoState, DbError> {
        let inst = self.ensure_instance()?;
        let lib = &inst.lib;
        let handle = inst.handle;
        match cmd {
            NativeVideoCommand::Play => {
                self.set_prop_string(lib, handle, "pause", "no")?;
            }
            NativeVideoCommand::Pause => {
                self.set_prop_string(lib, handle, "pause", "yes")?;
            }
            NativeVideoCommand::TogglePause => {
                self.send_command(lib, handle, &["cycle", "pause"])?;
            }
            NativeVideoCommand::Seek { seconds } => {
                if seconds.is_finite() {
                    let s = format!("{:.3}", seconds.max(0.0));
                    self.send_command(lib, handle, &["seek", &s, "absolute"])?;
                }
            }
            NativeVideoCommand::SeekLive => {
                // Jump to the live edge of a seekable HLS/DASH livestream and resume playback.
                // Prefer `seek <seconds> absolute` using the observed demuxer cache / duration
                // (matching the progress bar) because `seek 100 absolute-percent` is frequently
                // ignored or unsupported on live HLS/DASH streams in libmpv.
                let live_edge = self
                    .inner
                    .state
                    .lock()
                    .ok()
                    .map(|st| st.demuxer_cache_time.max(st.duration))
                    .unwrap_or(0.0);
                let seek_res = if live_edge.is_finite() && live_edge > 0.0 {
                    let target = (live_edge - 1.0).max(0.0);
                    let s = format!("{target:.3}");
                    self.send_command(lib, handle, &["seek", &s, "absolute"])
                        .or_else(|_| {
                            self.send_command(lib, handle, &["seek", "100", "absolute-percent"])
                        })
                } else {
                    self.send_command(lib, handle, &["seek", "100", "absolute-percent"])
                };
                let _ = self.set_prop_string(lib, handle, "pause", "no");
                seek_res?;
            }
            NativeVideoCommand::SetSpeed { speed } => {
                if speed.is_finite() {
                    self.set_prop_double(lib, handle, "speed", speed.clamp(0.25, 4.0))?;
                }
            }
            NativeVideoCommand::SetVolume { volume } => {
                if volume.is_finite() {
                    self.set_prop_double(lib, handle, "volume", volume.clamp(0.0, 150.0))?;
                }
            }
            NativeVideoCommand::SetMute { muted } => {
                self.set_prop_string(lib, handle, "mute", if muted { "yes" } else { "no" })?;
            }
            NativeVideoCommand::SetVideoEnabled { enabled } => {
                self.set_prop_string(lib, handle, "vid", if enabled { "auto" } else { "no" })?;
                if let Ok(mut st) = self.inner.state.lock() {
                    st.video_enabled = enabled;
                }
            }
            NativeVideoCommand::SetAudioTrack { track_id } => {
                let id = track_id.to_string();
                self.set_prop_string(lib, handle, "aid", &id)?;
            }
            NativeVideoCommand::SetSubtitleTrack { track_id } => {
                let val = track_id
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "no".to_string());
                self.set_prop_string(lib, handle, "sid", &val)?;
            }
            NativeVideoCommand::Keypress { key } => {
                let trimmed = key.trim();
                if trimmed.is_empty() || trimmed.len() > 64 || trimmed.contains('\0') {
                    return Err(DbError::Validation("Invalid mpv key name".into()));
                }
                self.send_command(lib, handle, &["keypress", trimmed])?;
            }
            NativeVideoCommand::ScriptBinding { name } => {
                let trimmed = name.trim();
                if trimmed.is_empty() || trimmed.len() > 128 || trimmed.contains('\0') {
                    return Err(DbError::Validation("Invalid mpv script-binding name".into()));
                }
                self.send_command(lib, handle, &["script-binding", trimmed])?;
            }
            NativeVideoCommand::ScriptMessage { args } => {
                if args.is_empty() || args.len() > 16 {
                    return Err(DbError::Validation("Invalid mpv script-message arguments".into()));
                }
                let mut cmd_args: Vec<&str> = Vec::with_capacity(args.len() + 1);
                cmd_args.push("script-message");
                for a in &args {
                    if a.len() > 512 || a.contains('\0') {
                        return Err(DbError::Validation("Invalid mpv script-message argument".into()));
                    }
                    cmd_args.push(a.as_str());
                }
                self.send_command(lib, handle, &cmd_args)?;
            }
            NativeVideoCommand::Stop => {
                let _ = self.set_prop_string(lib, handle, "pause", "yes");
                self.send_command(lib, handle, &["stop"])?;
                if let Ok(mut st) = self.inner.state.lock() {
                    st.loaded = false;
                    st.paused = true;
                    st.live_sub_text = None;
                    st.live_sub_start = None;
                    st.live_sub_end = None;
                }
            }
        }
        self.emit_state();
        Ok(self.snapshot())
    }

    /// Captures the current raw video frame from `mpv` (`["screenshot-raw", "video"]`),
    /// downscales to `max_width` (default 1280px), and returns a WebP data URL.
    pub fn capture_frame_webp(&self, max_width: Option<u32>) -> Result<String, DbError> {
        let inst = {
            let guard = self
                .inner
                .instance
                .lock()
                .map_err(|_| DbError::Validation("mpv controller lock poisoned".into()))?;
            guard
                .as_ref()
                .map(Arc::clone)
                .ok_or_else(|| DbError::Validation("Native video player is not active".into()))?
        };

        let c_cmd = CString::new("screenshot-raw").unwrap();
        let c_mode = CString::new("video").unwrap();
        let mut nodes = [
            mpv_node {
                u: mpv_node_u {
                    string: c_cmd.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            },
            mpv_node {
                u: mpv_node_u {
                    string: c_mode.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            },
        ];
        let mut list = ffi::mpv_node_list {
            num: 2,
            values: nodes.as_mut_ptr(),
            keys: std::ptr::null_mut(),
        };
        let mut args = mpv_node {
            u: mpv_node_u { list: &mut list },
            format: MPV_FORMAT_NODE_ARRAY,
        };
        let mut result = mpv_node::default();
        let rc = unsafe { (inst.lib.command_node)(inst.handle, &mut args, &mut result) };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "screenshot-raw failed: {}",
                inst.lib.err_to_string(rc)
            )));
        }

        let encoded = unsafe { extract_screenshot_node(&result, max_width) };
        unsafe { (inst.lib.free_node_contents)(&mut result) };
        encoded
    }

    /// Deadlock-free unmount & teardown:
    /// 1. Advance mount generation so stale async loads are discarded.
    /// 2. Stop playback and cancel all active `kyaru-torrent://` streams.
    /// 3. Unregister render callback & destroy `mpv_render_context` on GL thread.
    /// 4. If `plugin_plan_dirty` was set while mounted, tear down `MpvInstance` so the
    ///    next video session boots cleanly with the updated plugin plan.
    /// 5. Reset visible state.
    pub fn unmount(&self, window: &WebviewWindow) -> Result<(), DbError> {
        let _lifecycle = self
            .inner
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.inner.mount_generation.fetch_add(1, Ordering::AcqRel);
        let dirty = self
            .inner
            .plugin_plan_dirty
            .swap(false, Ordering::AcqRel);
        let inst = self
            .inner
            .instance
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(Arc::clone));
        if let Some(inst) = inst {
            inst.stream_registry.cancel_all();
            let _ = self.set_prop_string(&inst.lib, inst.handle, "vid", "auto");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "pause", "yes");
            let _ = self.set_prop_string_list(&inst.lib, inst.handle, "audio-files", &[]);
            let _ = self.set_prop_string_list(&inst.lib, inst.handle, "http-header-fields", &[]);
            let _ = self.set_prop_string(&inst.lib, inst.handle, "user-agent", "libmpv");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies", "no");
            let _ = self.set_prop_string(&inst.lib, inst.handle, "cookies-file", "");
            let _ = self.send_command(&inst.lib, inst.handle, &["stop"]);
        }
        self.inner
            .current_source_is_youtube
            .store(false, Ordering::Release);
        if let Ok(mut errs) = self.inner.recent_errors.lock() {
            errs.clear();
        }
        let _ = self.inner.surface.unmount(window);
        self.finish_unmount_after_surface(dirty);
        Ok(())
    }

    fn finish_unmount_after_surface(&self, tear_down_dirty_instance: bool) {
        if tear_down_dirty_instance {
            let taken = self.inner.instance.lock().ok().and_then(|mut g| g.take());
            if let Some(inst) = taken {
                inst.stop_event_thread();
                drop(inst);
            }
        }
        if let Ok(mut st) = self.inner.state.lock() {
            *st = NativeVideoState::default();
        }
        self.emit_state();
    }

    /// Full process shutdown teardown:
    /// advance generation -> render callback off & destroy render context ->
    /// cancel streams -> wake/join observer -> terminate_destroy on last Arc drop.
    pub fn shutdown(&self, window: Option<&WebviewWindow>) {
        self.inner.mount_generation.fetch_add(1, Ordering::AcqRel);
        self.inner.plugin_plan_dirty.store(false, Ordering::Release);
        if let Some(w) = window {
            let _ = self.inner.surface.unmount(w);
        }
        let taken = self.inner.instance.lock().ok().and_then(|mut g| g.take());
        if let Some(inst) = taken {
            inst.stop_event_thread();
            drop(inst);
        }
    }

    fn send_load_script(
        &self,
        lib: &LibMpv,
        handle: *mut mpv_handle,
        script_path: &Path,
    ) -> Result<(), DbError> {
        if let Some(utf8) = script_path.to_str() {
            return self.send_command(lib, handle, &["load-script", utf8]);
        }
        let cs = script_path_to_cstring(script_path)
            .ok_or_else(|| DbError::Validation("Invalid mpv script path".into()))?;
        let mut ptrs: [*const c_char; 3] = [
            c"load-script".as_ptr(),
            cs.as_ptr(),
            std::ptr::null(),
        ];
        let rc = unsafe { (lib.command)(handle, ptrs.as_mut_ptr()) };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "mpv command failed: {}",
                lib.err_to_string(rc)
            )));
        }
        Ok(())
    }

    fn send_command(
        &self,
        lib: &LibMpv,
        handle: *mut mpv_handle,
        args: &[&str],
    ) -> Result<(), DbError> {
        let cargs: Vec<CString> = args
            .iter()
            .map(|a| CString::new(*a).unwrap_or_else(|_| CString::new("").unwrap()))
            .collect();
        let mut ptrs: Vec<*const c_char> = cargs.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        let rc = unsafe { (lib.command)(handle, ptrs.as_mut_ptr()) };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "mpv command failed: {}",
                lib.err_to_string(rc)
            )));
        }
        Ok(())
    }

    fn set_prop_string(
        &self,
        lib: &LibMpv,
        handle: *mut mpv_handle,
        name: &str,
        value: &str,
    ) -> Result<(), DbError> {
        let cname = CString::new(name).unwrap();
        let cval = CString::new(value).unwrap();
        let rc = unsafe { (lib.set_property_string)(handle, cname.as_ptr(), cval.as_ptr()) };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "mpv set_property '{name}' failed: {}",
                lib.err_to_string(rc)
            )));
        }
        Ok(())
    }

    fn set_prop_double(
        &self,
        lib: &LibMpv,
        handle: *mut mpv_handle,
        name: &str,
        value: f64,
    ) -> Result<(), DbError> {
        let cname = CString::new(name).unwrap();
        let mut val: std::os::raw::c_double = value;
        let rc = unsafe {
            (lib.set_property)(
                handle,
                cname.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut val as *mut std::os::raw::c_double) as *mut c_void,
            )
        };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "mpv set_property '{name}' failed: {}",
                lib.err_to_string(rc)
            )));
        }
        Ok(())
    }

    fn set_prop_string_list(
        &self,
        lib: &LibMpv,
        handle: *mut mpv_handle,
        name: &str,
        values: &[&str],
    ) -> Result<(), DbError> {
        let cname = CString::new(name).unwrap();
        let cstrings: Vec<CString> = values
            .iter()
            .filter_map(|v| CString::new(*v).ok())
            .collect();
        let mut elem_nodes: Vec<mpv_node> = cstrings
            .iter()
            .map(|cs| mpv_node {
                u: mpv_node_u {
                    string: cs.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            })
            .collect();
        let mut list = ffi::mpv_node_list {
            num: elem_nodes.len() as c_int,
            values: if elem_nodes.is_empty() {
                std::ptr::null_mut()
            } else {
                elem_nodes.as_mut_ptr()
            },
            keys: std::ptr::null_mut(),
        };
        let mut root_node = mpv_node {
            u: mpv_node_u {
                list: &mut list as *mut ffi::mpv_node_list,
            },
            format: MPV_FORMAT_NODE_ARRAY,
        };
        let rc = unsafe {
            (lib.set_property)(
                handle,
                cname.as_ptr(),
                MPV_FORMAT_NODE,
                (&mut root_node as *mut mpv_node) as *mut c_void,
            )
        };
        if rc < 0 {
            return Err(DbError::Validation(format!(
                "mpv set_property '{name}' failed: {}",
                lib.err_to_string(rc)
            )));
        }
        Ok(())
    }
}

unsafe fn extract_screenshot_node(node: &mpv_node, max_width: Option<u32>) -> Result<String, DbError> {
    if node.format != MPV_FORMAT_NODE_MAP || node.u.list.is_null() {
        return Err(DbError::Validation("Unexpected screenshot-raw response format".into()));
    }
    let list = &*node.u.list;
    if list.num <= 0 || list.keys.is_null() || list.values.is_null() {
        return Err(DbError::Validation("Empty screenshot-raw map".into()));
    }
    let mut w: u32 = 0;
    let mut h: u32 = 0;
    let mut stride: usize = 0;
    let mut data_slice: Option<&[u8]> = None;

    for i in 0..list.num.max(0) as usize {
        let key_ptr = *list.keys.add(i);
        if key_ptr.is_null() {
            continue;
        }
        let key = CStr::from_ptr(key_ptr).to_string_lossy();
        let val = &*list.values.add(i);
        match key.as_ref() {
            "w" if val.format == MPV_FORMAT_INT64 => w = val.u.int64.max(0) as u32,
            "h" if val.format == MPV_FORMAT_INT64 => h = val.u.int64.max(0) as u32,
            "stride" if val.format == MPV_FORMAT_INT64 => stride = val.u.int64.max(0) as usize,
            "data" if val.format == ffi::MPV_FORMAT_BYTE_ARRAY && !val.u.ba.is_null() => {
                let ba = &*val.u.ba;
                if !ba.data.is_null() && ba.size > 0 {
                    data_slice = Some(std::slice::from_raw_parts(ba.data as *const u8, ba.size));
                }
            }
            _ => {}
        }
    }

    let bytes = data_slice.ok_or_else(|| DbError::Validation("No frame data in screenshot-raw".into()))?;
    encode_bgra_frame_to_webp_data_url(
        bytes,
        w,
        h,
        stride,
        max_width.unwrap_or(DEFAULT_MAX_SCREENSHOT_WIDTH),
    )
}

unsafe fn apply_property_change(
    st: &mut NativeVideoState,
    name: &str,
    format: i32,
    data: *mut c_void,
) -> bool {
    if format == MPV_FORMAT_NONE || data.is_null() {
        return match name {
            "sub-text" => {
                let changed = st.live_sub_text.is_some();
                st.live_sub_text = None;
                changed
            }
            "sub-start" => {
                let changed = st.live_sub_start.is_some();
                st.live_sub_start = None;
                changed
            }
            "sub-end" => {
                let changed = st.live_sub_end.is_some();
                st.live_sub_end = None;
                changed
            }
            "sid" => {
                let changed = st.subtitle_track_id.is_some();
                st.subtitle_track_id = None;
                changed
            }
            "aid" => {
                let changed = st.audio_track_id.is_some();
                st.audio_track_id = None;
                changed
            }
            "input-bindings" => {
                let changed = !st.forced_script_keys.is_empty();
                st.forced_script_keys.clear();
                changed
            }
            "demuxer-cache-time" => {
                let changed = st.demuxer_cache_time != 0.0;
                st.demuxer_cache_time = 0.0;
                changed
            }
            _ => false,
        };
    }
    match (name, format) {
        ("time-pos", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.time_pos = v.max(0.0);
                return true;
            }
        }
        ("duration", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.duration = v.max(0.0);
                return true;
            }
        }
        ("demuxer-cache-time", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.demuxer_cache_time = v.max(0.0);
                return true;
            }
        }
        ("pause", MPV_FORMAT_FLAG) => {
            st.paused = *(data as *const c_int) != 0;
            return true;
        }
        ("eof-reached", MPV_FORMAT_FLAG) => {
            st.eof_reached = *(data as *const c_int) != 0;
            return true;
        }
        ("paused-for-cache", MPV_FORMAT_FLAG) => {
            st.paused_for_cache = *(data as *const c_int) != 0;
            return true;
        }
        ("cache-buffering-state", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.buffering_percent = v.clamp(0.0, 100.0);
                return true;
            }
        }
        ("speed", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.speed = v;
                return true;
            }
        }
        ("volume", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            if v.is_finite() {
                st.volume = v;
                return true;
            }
        }
        ("mute", MPV_FORMAT_FLAG) => {
            st.muted = *(data as *const c_int) != 0;
            return true;
        }
        ("aid", MPV_FORMAT_INT64) => {
            let v = *(data as *const i64);
            st.audio_track_id = (v > 0).then_some(v);
            return true;
        }
        ("sid", MPV_FORMAT_INT64) => {
            let v = *(data as *const i64);
            st.subtitle_track_id = (v > 0).then_some(v);
            return true;
        }
        ("sub-text", MPV_FORMAT_STRING) => {
            let ptr = *(data as *const *const c_char);
            st.live_sub_text = if ptr.is_null() {
                None
            } else {
                let s = CStr::from_ptr(ptr).to_string_lossy().trim().to_string();
                (!s.is_empty()).then_some(s)
            };
            return true;
        }
        ("sub-start", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            st.live_sub_start = (v.is_finite() && v >= 0.0).then_some(v);
            return true;
        }
        ("sub-end", MPV_FORMAT_DOUBLE) => {
            let v = *(data as *const c_double);
            st.live_sub_end = (v.is_finite() && v >= 0.0).then_some(v);
            return true;
        }
        ("track-list", MPV_FORMAT_NODE) => {
            let node = &*(data as *const mpv_node);
            if let Some(tracks) = parse_track_list_node(node) {
                st.tracks = tracks;
                return true;
            }
        }
        ("chapter-list", MPV_FORMAT_NODE) => {
            let node = &*(data as *const mpv_node);
            if let Some(chapters) = parse_chapter_list_node(node) {
                st.chapters = chapters;
                return true;
            }
        }
        ("input-bindings", MPV_FORMAT_NODE) => {
            let node = &*(data as *const mpv_node);
            if let Some(keys) = parse_input_bindings_node(node) {
                if st.forced_script_keys != keys {
                    st.forced_script_keys = keys;
                    return true;
                }
            }
        }
        _ => {}
    }
    false
}

unsafe fn parse_input_bindings_node(node: &mpv_node) -> Option<Vec<String>> {
    if node.format != MPV_FORMAT_NODE_ARRAY || node.u.list.is_null() {
        return None;
    }
    let arr = &*node.u.list;
    if arr.num <= 0 || arr.values.is_null() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    for i in 0..arr.num as usize {
        let item = &*arr.values.add(i);
        if item.format != MPV_FORMAT_NODE_MAP || item.u.list.is_null() {
            continue;
        }
        let map = &*item.u.list;
        if map.num <= 0 || map.keys.is_null() || map.values.is_null() {
            continue;
        }
        let mut key: Option<String> = None;
        let mut cmd: Option<String> = None;
        let mut owner: Option<String> = None;
        let mut is_weak = false;
        let mut priority: i64 = 0;

        for j in 0..map.num as usize {
            let kp = *map.keys.add(j);
            if kp.is_null() {
                continue;
            }
            let k = CStr::from_ptr(kp).to_string_lossy();
            let v = &*map.values.add(j);
            match (k.as_ref(), v.format) {
                ("key", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    let s = CStr::from_ptr(v.u.string).to_string_lossy().trim().to_string();
                    if !s.is_empty() {
                        key = Some(s);
                    }
                }
                ("cmd", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    let s = CStr::from_ptr(v.u.string).to_string_lossy().trim().to_string();
                    if !s.is_empty() {
                        cmd = Some(s);
                    }
                }
                ("owner", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    let s = CStr::from_ptr(v.u.string).to_string_lossy().trim().to_string();
                    if !s.is_empty() {
                        owner = Some(s);
                    }
                }
                ("is_weak", MPV_FORMAT_FLAG) => is_weak = v.u.flag != 0,
                ("priority", MPV_FORMAT_INT64) => priority = v.u.int64,
                _ => {}
            }
        }

        let has_valid_cmd = cmd.as_deref().is_some_and(|c| !c.is_empty() && c != "ignore");
        if !is_weak && priority >= 0 && owner.is_some() && has_valid_cmd {
            if let Some(k) = key {
                out.push(k);
            }
        }
    }
    out.sort();
    out.dedup();
    Some(out)
}

unsafe fn parse_chapter_list_node(node: &mpv_node) -> Option<Vec<NativeChapter>> {
    if node.format != MPV_FORMAT_NODE_ARRAY || node.u.list.is_null() {
        return None;
    }
    let arr = &*node.u.list;
    let mut out = Vec::with_capacity(arr.num.max(0) as usize);
    for i in 0..arr.num.max(0) as usize {
        let item = &*arr.values.add(i);
        if item.format != MPV_FORMAT_NODE_MAP || item.u.list.is_null() {
            continue;
        }
        let map = &*item.u.list;
        let mut title: Option<String> = None;
        let mut time: f64 = 0.0;
        for j in 0..map.num.max(0) as usize {
            let kp = *map.keys.add(j);
            if kp.is_null() {
                continue;
            }
            let k = CStr::from_ptr(kp).to_string_lossy();
            let v = &*map.values.add(j);
            match (k.as_ref(), v.format) {
                ("title", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    let s = CStr::from_ptr(v.u.string).to_string_lossy().trim().to_string();
                    if !s.is_empty() {
                        title = Some(s);
                    }
                }
                ("time", MPV_FORMAT_DOUBLE) if v.u.double_.is_finite() => {
                    time = v.u.double_.max(0.0);
                }
                _ => {}
            }
        }
        out.push(NativeChapter { title, time });
    }
    Some(out)
}

unsafe fn parse_track_list_node(node: &mpv_node) -> Option<Vec<NativeMediaTrack>> {
    if node.format != MPV_FORMAT_NODE_ARRAY || node.u.list.is_null() {
        return None;
    }
    let arr = &*node.u.list;
    let mut out = Vec::with_capacity(arr.num.max(0) as usize);
    for i in 0..arr.num.max(0) as usize {
        let item = &*arr.values.add(i);
        if item.format != MPV_FORMAT_NODE_MAP || item.u.list.is_null() {
            continue;
        }
        let map = &*item.u.list;
        let mut id: i64 = 0;
        let mut track_type = String::new();
        let mut title: Option<String> = None;
        let mut lang: Option<String> = None;
        let mut codec: Option<String> = None;
        let mut external = false;
        let mut selected = false;

        for j in 0..map.num.max(0) as usize {
            let kp = *map.keys.add(j);
            if kp.is_null() {
                continue;
            }
            let k = CStr::from_ptr(kp).to_string_lossy();
            let v = &*map.values.add(j);
            match (k.as_ref(), v.format) {
                ("id", MPV_FORMAT_INT64) => id = v.u.int64,
                ("type", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    track_type = CStr::from_ptr(v.u.string).to_string_lossy().into_owned();
                }
                ("title", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    title = Some(CStr::from_ptr(v.u.string).to_string_lossy().into_owned());
                }
                ("lang", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    lang = Some(CStr::from_ptr(v.u.string).to_string_lossy().into_owned());
                }
                ("codec", MPV_FORMAT_STRING) if !v.u.string.is_null() => {
                    codec = Some(CStr::from_ptr(v.u.string).to_string_lossy().into_owned());
                }
                ("external", MPV_FORMAT_FLAG) => external = v.u.flag != 0,
                ("selected", MPV_FORMAT_FLAG) => selected = v.u.flag != 0,
                _ => {}
            }
        }

        let is_bitmap = track_type == "sub"
            && codec.as_deref().is_some_and(|c| {
                matches!(
                    c.to_ascii_lowercase().as_str(),
                    "hdmv_pgs_subtitle" | "dvd_subtitle" | "dvb_subtitle" | "pgssub" | "vobsub"
                )
            });

        out.push(NativeMediaTrack {
            id,
            track_type,
            title,
            lang,
            codec,
            external,
            selected,
            is_bitmap,
        });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_downscales_bgra_frame_to_webp_data_url() {
        let w = 1600u32;
        let h = 900u32;
        let stride = (w as usize) * 4;
        let mut buf = vec![0u8; stride * (h as usize)];
        // Fill with solid BGR0 = (255, 128, 32, 0)
        for px in buf.as_chunks_mut::<4>().0 {
            px[0] = 255;
            px[1] = 128;
            px[2] = 32;
            px[3] = 0;
        }
        let url = encode_bgra_frame_to_webp_data_url(&buf, w, h, stride, 1280).unwrap();
        assert!(url.starts_with("data:image/webp;base64,"));
        let raw_b64 = url.strip_prefix("data:image/webp;base64,").unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(raw_b64).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!(decoded.width(), 1280);
        assert_eq!(decoded.height(), 720);
    }

    #[test]
    fn rejects_invalid_frame_dimensions() {
        assert!(encode_bgra_frame_to_webp_data_url(&[], 0, 10, 0, 1280).is_err());
        assert!(encode_bgra_frame_to_webp_data_url(&[0u8; 4], 4, 4, 16, 1280).is_err());
    }

    #[test]
    fn clears_live_subtitle_and_track_ids_on_mpv_format_none() {
        let mut st = NativeVideoState {
            live_sub_text: Some("旅の始まり".into()),
            live_sub_start: Some(1.0),
            live_sub_end: Some(4.0),
            subtitle_track_id: Some(2),
            audio_track_id: Some(1),
            ..NativeVideoState::default()
        };
        unsafe {
            assert!(apply_property_change(&mut st, "sub-text", MPV_FORMAT_NONE, std::ptr::null_mut()));
            assert!(apply_property_change(&mut st, "sub-start", MPV_FORMAT_NONE, std::ptr::null_mut()));
            assert!(apply_property_change(&mut st, "sub-end", MPV_FORMAT_NONE, std::ptr::null_mut()));
            assert!(apply_property_change(&mut st, "sid", MPV_FORMAT_NONE, std::ptr::null_mut()));
            assert!(apply_property_change(&mut st, "aid", MPV_FORMAT_NONE, std::ptr::null_mut()));
        }
        assert!(st.live_sub_text.is_none());
        assert!(st.live_sub_start.is_none());
        assert!(st.live_sub_end.is_none());
        assert!(st.subtitle_track_id.is_none());
        assert!(st.audio_track_id.is_none());
    }

    #[test]
    fn video_enabled_defaults_true_and_deserializes_set_video_enabled_command() {
        let def = NativeVideoState::default();
        assert!(def.video_enabled);

        // Legacy JSON missing `videoEnabled` should default to `true`.
        let mut val = serde_json::to_value(&def).unwrap();
        val.as_object_mut().unwrap().remove("videoEnabled");
        let parsed: NativeVideoState = serde_json::from_value(val).unwrap();
        assert!(parsed.video_enabled);

        let cmd_off: NativeVideoCommand =
            serde_json::from_str(r#"{"type":"setVideoEnabled","enabled":false}"#).unwrap();
        assert!(matches!(
            cmd_off,
            NativeVideoCommand::SetVideoEnabled { enabled: false }
        ));

        let cmd_on: NativeVideoCommand =
            serde_json::from_str(r#"{"type":"setVideoEnabled","enabled":true}"#).unwrap();
        assert!(matches!(
            cmd_on,
            NativeVideoCommand::SetVideoEnabled { enabled: true }
        ));
    }

    struct TestBindingSpec<'a> {
        key: Option<&'a str>,
        cmd: Option<&'a str>,
        is_weak: bool,
        owner: Option<&'a str>,
        priority: i64,
    }

    struct OwnedBindingMap {
        _strings: Vec<CString>,
        keys: Vec<*mut c_char>,
        values: Vec<mpv_node>,
        list: ffi::mpv_node_list,
    }

    impl OwnedBindingMap {
        fn from_spec(spec: &TestBindingSpec<'_>) -> Box<Self> {
            let mut strings: Vec<CString> = Vec::new();
            let mut keys: Vec<*mut c_char> = Vec::new();
            let mut values: Vec<mpv_node> = Vec::new();

            let mut push_str = |k: &str, v: &str| {
                let ck = CString::new(k).unwrap();
                let cv = CString::new(v).unwrap();
                keys.push(ck.as_ptr() as *mut c_char);
                values.push(mpv_node {
                    u: mpv_node_u {
                        string: cv.as_ptr() as *mut c_char,
                    },
                    format: MPV_FORMAT_STRING,
                });
                strings.push(ck);
                strings.push(cv);
            };

            if let Some(k) = spec.key {
                push_str("key", k);
            }
            if let Some(c) = spec.cmd {
                push_str("cmd", c);
            }
            if let Some(o) = spec.owner {
                push_str("owner", o);
            }

            let ck_weak = CString::new("is_weak").unwrap();
            keys.push(ck_weak.as_ptr() as *mut c_char);
            values.push(mpv_node {
                u: mpv_node_u {
                    flag: if spec.is_weak { 1 } else { 0 },
                },
                format: MPV_FORMAT_FLAG,
            });
            strings.push(ck_weak);

            let ck_prio = CString::new("priority").unwrap();
            keys.push(ck_prio.as_ptr() as *mut c_char);
            values.push(mpv_node {
                u: mpv_node_u {
                    int64: spec.priority,
                },
                format: MPV_FORMAT_INT64,
            });
            strings.push(ck_prio);

            let mut boxed = Box::new(Self {
                _strings: strings,
                keys,
                values,
                list: ffi::mpv_node_list {
                    num: 0,
                    values: std::ptr::null_mut(),
                    keys: std::ptr::null_mut(),
                },
            });
            boxed.list.num = boxed.values.len() as c_int;
            boxed.list.keys = boxed.keys.as_mut_ptr();
            boxed.list.values = boxed.values.as_mut_ptr();
            boxed
        }

        fn as_node(&mut self) -> mpv_node {
            mpv_node {
                u: mpv_node_u {
                    list: &mut self.list as *mut ffi::mpv_node_list,
                },
                format: MPV_FORMAT_NODE_MAP,
            }
        }
    }

    fn with_input_bindings_node<R>(specs: &[TestBindingSpec<'_>], f: impl FnOnce(&mpv_node) -> R) -> R {
        let mut maps: Vec<Box<OwnedBindingMap>> =
            specs.iter().map(OwnedBindingMap::from_spec).collect();
        let mut item_nodes: Vec<mpv_node> = maps.iter_mut().map(|m| m.as_node()).collect();
        let mut arr_list = ffi::mpv_node_list {
            num: item_nodes.len() as c_int,
            values: if item_nodes.is_empty() {
                std::ptr::null_mut()
            } else {
                item_nodes.as_mut_ptr()
            },
            keys: std::ptr::null_mut(),
        };
        let root = mpv_node {
            u: mpv_node_u {
                list: &mut arr_list as *mut ffi::mpv_node_list,
            },
            format: MPV_FORMAT_NODE_ARRAY,
        };
        f(&root)
    }

    #[test]
    fn parses_input_bindings_filtering_forced_active_script_keys_sorted_and_deduped() {
        let specs = [
            // Active forced script keys (Videoclip interactive menu)
            TestBindingSpec {
                key: Some("r"),
                cmd: Some("script-binding videoclip/record"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
            TestBindingSpec {
                key: Some("ESC"),
                cmd: Some("script-binding videoclip/cancel"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
            TestBindingSpec {
                key: Some("p"),
                cmd: Some("script-binding videoclip/preview"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 0,
            },
            // Duplicate forced key from another binding -> deduped
            TestBindingSpec {
                key: Some("r"),
                cmd: Some("script-binding other/r"),
                is_weak: false,
                owner: Some("other_script"),
                priority: 500,
            },
            // Weak script key (normal `mp.add_key_binding`) -> excluded
            TestBindingSpec {
                key: Some("c"),
                cmd: Some("script-binding videoclip/menu"),
                is_weak: true,
                owner: Some("videoclip"),
                priority: 0,
            },
            // Disabled section (`priority < 0`) -> excluded
            TestBindingSpec {
                key: Some("s"),
                cmd: Some("script-binding videoclip/start"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: -1,
            },
            // `"ignore"` cmd -> excluded
            TestBindingSpec {
                key: Some("x"),
                cmd: Some("ignore"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
            // Empty cmd -> excluded
            TestBindingSpec {
                key: Some("y"),
                cmd: Some("   "),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
            // Missing owner (e.g. input.conf / builtin) -> excluded
            TestBindingSpec {
                key: Some("q"),
                cmd: Some("quit"),
                is_weak: false,
                owner: None,
                priority: 0,
            },
            // Empty owner -> excluded
            TestBindingSpec {
                key: Some("z"),
                cmd: Some("script-binding anon/z"),
                is_weak: false,
                owner: Some(""),
                priority: 1000,
            },
        ];

        let parsed = with_input_bindings_node(&specs, |node| unsafe {
            parse_input_bindings_node(node)
        })
        .unwrap();
        assert_eq!(parsed, vec!["ESC", "p", "r"]);
    }

    #[test]
    fn apply_property_change_updates_forced_script_keys_only_when_changed() {
        let mut st = NativeVideoState::default();
        assert!(st.forced_script_keys.is_empty());

        let menu_open = [
            TestBindingSpec {
                key: Some("r"),
                cmd: Some("script-binding videoclip/record"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
            TestBindingSpec {
                key: Some("ESC"),
                cmd: Some("script-binding videoclip/cancel"),
                is_weak: false,
                owner: Some("videoclip"),
                priority: 1000,
            },
        ];

        with_input_bindings_node(&menu_open, |node| unsafe {
            let ptr = (node as *const mpv_node) as *mut c_void;
            assert!(apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NODE,
                ptr
            ));
            assert_eq!(st.forced_script_keys, vec!["ESC", "r"]);

            // Identical bindings should not trigger another update.
            assert!(!apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NODE,
                ptr
            ));
        });

        // Empty array clears forced keys and returns true once, then false.
        with_input_bindings_node(&[], |node| unsafe {
            let ptr = (node as *const mpv_node) as *mut c_void;
            assert!(apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NODE,
                ptr
            ));
            assert!(st.forced_script_keys.is_empty());
            assert!(!apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NODE,
                ptr
            ));
        });

        // MPV_FORMAT_NONE clears forced keys when non-empty.
        st.forced_script_keys = vec!["ESC".into()];
        unsafe {
            assert!(apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NONE,
                std::ptr::null_mut()
            ));
            assert!(st.forced_script_keys.is_empty());
            assert!(!apply_property_change(
                &mut st,
                "input-bindings",
                MPV_FORMAT_NONE,
                std::ptr::null_mut()
            ));
        }
    }

    #[test]
    fn forced_script_keys_serializes_camel_case_and_defaults_empty() {
        let st = NativeVideoState {
            forced_script_keys: vec!["ESC".into(), "r".into()],
            ..NativeVideoState::default()
        };
        let mut val = serde_json::to_value(&st).unwrap();
        assert_eq!(val["forcedScriptKeys"], serde_json::json!(["ESC", "r"]));

        val.as_object_mut().unwrap().remove("forcedScriptKeys");
        let parsed: NativeVideoState = serde_json::from_value(val).unwrap();
        assert!(parsed.forced_script_keys.is_empty());
    }

    #[test]
    fn builds_scripts_option_node_array_with_valid_null_terminated_cstrings() {
        let paths = vec![
            PathBuf::from("/tmp/kyaru/mpv/scripts/videoclip"),
            PathBuf::from("/tmp/kyaru/mpv/scripts/sponsorblock.lua"),
            PathBuf::from("/tmp/kyaru/mpv/scripts/カスタム clip.js"),
        ];

        with_scripts_option_node(&paths, |root_node, accepted| {
            assert_eq!(accepted, paths.as_slice());
            assert_eq!(root_node.format, MPV_FORMAT_NODE_ARRAY);
            let list_ptr = unsafe { root_node.u.list };
            assert!(!list_ptr.is_null());
            let list = unsafe { &*list_ptr };
            assert_eq!(list.num, 3);
            assert!(list.keys.is_null());
            assert!(!list.values.is_null());

            let mut decoded = Vec::new();
            for i in 0..list.num as usize {
                let item = unsafe { &*list.values.add(i) };
                assert_eq!(item.format, MPV_FORMAT_STRING);
                let s_ptr = unsafe { item.u.string };
                assert!(!s_ptr.is_null());
                let cstr = unsafe { CStr::from_ptr(s_ptr) };
                decoded.push(PathBuf::from(cstr.to_str().unwrap()));
            }
            assert_eq!(decoded, paths);

            // If libmpv is installed on the host, also verify `mpv_set_option("scripts", MPV_FORMAT_NODE, ...)`
            // succeeds (`MPV_ERROR_SUCCESS == 0`) on a real pre-init `mpv_handle`.
            if let Ok(lib) = LibMpv::load_with_dirs(&[]) {
                #[cfg(target_os = "linux")]
                unsafe {
                    libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr());
                }
                let handle = unsafe { (lib.create)() };
                if !handle.is_null() {
                    let rc = unsafe {
                        (lib.set_option)(
                            handle,
                            c"scripts".as_ptr(),
                            MPV_FORMAT_NODE,
                            (root_node as *mut mpv_node) as *mut c_void,
                        )
                    };
                    unsafe { (lib.terminate_destroy)(handle) };
                    assert_eq!(rc, ffi::MPV_ERROR_SUCCESS);
                }
            }
        });
    }

    #[test]
    fn scripts_option_node_handles_empty_nul_and_non_utf8_paths_safely() {
        with_scripts_option_node(&[], |root_node, accepted| {
            assert!(accepted.is_empty());
            assert_eq!(root_node.format, MPV_FORMAT_NODE_ARRAY);
            let list = unsafe { &*root_node.u.list };
            assert_eq!(list.num, 0);
            assert!(list.values.is_null());
            assert!(list.keys.is_null());
        });

        with_scripts_option_node(&[PathBuf::new()], |root_node, accepted| {
            assert!(accepted.is_empty());
            let list = unsafe { &*root_node.u.list };
            assert_eq!(list.num, 0);
            assert!(list.values.is_null());
        });

        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;

            let non_utf8_bytes = b"/tmp/kyaru/scripts/non_utf8_\xfe\xff.lua";
            let non_utf8_path = PathBuf::from(OsStr::from_bytes(non_utf8_bytes));
            let nul_path = PathBuf::from(OsStr::from_bytes(b"/tmp/kyaru/scripts/bad\0name.lua"));
            let valid_utf8_path = PathBuf::from("/tmp/kyaru/scripts/videoclip");

            let mixed = vec![
                PathBuf::new(),
                nul_path,
                non_utf8_path.clone(),
                valid_utf8_path.clone(),
            ];

            with_scripts_option_node(&mixed, |root_node, accepted| {
                assert_eq!(accepted, &[non_utf8_path, valid_utf8_path]);
                let list = unsafe { &*root_node.u.list };
                assert_eq!(list.num, 2);
                assert!(!list.values.is_null());

                let first = unsafe { &*list.values.add(0) };
                assert_eq!(first.format, MPV_FORMAT_STRING);
                let first_bytes = unsafe { CStr::from_ptr(first.u.string) }.to_bytes();
                assert_eq!(first_bytes, non_utf8_bytes);

                let second = unsafe { &*list.values.add(1) };
                assert_eq!(second.format, MPV_FORMAT_STRING);
                let second_bytes = unsafe { CStr::from_ptr(second.u.string) }.to_bytes();
                assert_eq!(second_bytes, b"/tmp/kyaru/scripts/videoclip");
            });
        }
    }

    #[test]
    fn diff_new_script_paths_filters_loaded_invalid_and_duplicate_entries() {
        let videoclip = PathBuf::from("/tmp/mpv/scripts/videoclip");
        let sponsorblock = PathBuf::from("/tmp/mpv/scripts/sponsorblock.lua");
        let custom = PathBuf::from("/tmp/mpv/scripts/custom.lua");

        let mut loaded = HashSet::new();
        loaded.insert(videoclip.clone());

        let mut plan_scripts = vec![
            PathBuf::new(),
            videoclip,
            sponsorblock.clone(),
            sponsorblock.clone(),
            custom.clone(),
        ];
        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            plan_scripts.push(PathBuf::from(OsStr::from_bytes(b"/tmp/mpv/bad\0.lua")));
        }

        let diff = diff_new_script_paths(&plan_scripts, &loaded);
        assert_eq!(diff, vec![sponsorblock, custom]);
    }

    struct FakeMountSurface {
        mounted: Arc<AtomicBool>,
    }

    impl NativeVideoSurface for FakeMountSurface {
        fn mount(
            &self,
            _window: &WebviewWindow,
            _lib: Arc<LibMpv>,
            _mpv: *mut mpv_handle,
            _rect: SurfaceRect,
        ) -> Result<(), DbError> {
            self.mounted.store(true, Ordering::Release);
            Ok(())
        }

        fn set_rect(&self, _window: &WebviewWindow, _rect: SurfaceRect) -> Result<(), DbError> {
            Ok(())
        }

        fn unmount(&self, _window: &WebviewWindow) -> Result<(), DbError> {
            self.mounted.store(false, Ordering::Release);
            Ok(())
        }

        fn is_mounted(&self) -> bool {
            self.mounted.load(Ordering::Acquire)
        }

        fn is_supported(&self) -> bool {
            true
        }

        fn backend_name(&self) -> &'static str {
            "fake-test-surface"
        }
    }

    #[tokio::test]
    async fn plugin_plan_dirty_tracks_mounted_updates_and_resets_on_unmount() {
        let tmp = tempfile::tempdir().unwrap();
        let db = crate::db::priority_writer::DbHandle::open(tmp.path().join("kyaru.db")).unwrap();
        let media = crate::media_assets::MediaAssetStore::new(tmp.path().join("media")).unwrap();
        let torrents = TorrentController::new(tmp.path().join("torrents"), db, media);
        let mounted = Arc::new(AtomicBool::new(false));
        let surface = Box::new(FakeMountSurface {
            mounted: Arc::clone(&mounted),
        });
        let controller = NativeVideoController::new_with_surface(
            Vec::new(),
            torrents,
            TokioHandle::current(),
            surface,
        );

        assert!(!controller.has_plugin_plan());
        assert!(!controller.inner.plugin_plan_dirty.load(Ordering::Acquire));

        let base_plan = plugins::MpvRuntimePluginPlan {
            config_dir: tmp.path().join("mpv"),
            enabled: true,
            allow_mpv_osd: true,
            script_paths: vec![tmp.path().join("mpv/scripts/videoclip")],
        };

        // Updating plan while unmounted stores the plan without setting `plugin_plan_dirty`.
        controller.set_plugin_plan(base_plan.clone());
        assert!(controller.has_plugin_plan());
        assert!(!controller.inner.plugin_plan_dirty.load(Ordering::Acquire));

        // Updating plan while mounted sets `plugin_plan_dirty = true` so unmount tears down the instance.
        mounted.store(true, Ordering::Release);
        if let Ok(mut st) = controller.inner.state.lock() {
            st.mounted = true;
            st.loaded = true;
        }
        let mut updated_plan = base_plan.clone();
        updated_plan
            .script_paths
            .push(tmp.path().join("mpv/scripts/sponsorblock.lua"));
        controller.set_plugin_plan(updated_plan);
        assert!(controller.inner.plugin_plan_dirty.load(Ordering::Acquire));

        // Unmount atomically swaps `plugin_plan_dirty` back to false and resets state.
        mounted.store(false, Ordering::Release);
        let dirty = controller
            .inner
            .plugin_plan_dirty
            .swap(false, Ordering::AcqRel);
        assert!(dirty);
        controller.finish_unmount_after_surface(dirty);
        assert!(!controller.inner.plugin_plan_dirty.load(Ordering::Acquire));
        assert!(!controller.snapshot().mounted);
        assert!(!controller.snapshot().loaded);

        // If `plugin_plan_dirty` was set while mounted, a subsequent unmounted `set_plugin_plan` also clears it.
        mounted.store(true, Ordering::Release);
        controller.set_plugin_plan(base_plan.clone());
        assert!(controller.inner.plugin_plan_dirty.load(Ordering::Acquire));
        mounted.store(false, Ordering::Release);
        controller.set_plugin_plan(base_plan);
        assert!(!controller.inner.plugin_plan_dirty.load(Ordering::Acquire));
    }

    #[test]
    fn live_libmpv_loads_lua_script_via_scripts_node_and_fires_hotkey_c() {
        let Ok(lib) = LibMpv::load_with_dirs(&[]) else {
            return;
        };
        #[cfg(target_os = "linux")]
        unsafe {
            libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr());
        }

        let tmp = tempfile::tempdir().unwrap();
        let script_path = tmp.path().join("videoclip_probe.lua");
        std::fs::write(
            &script_path,
            r#"local mp = require("mp")
mp.set_property("title", "kyaru-script-loaded")
mp.add_key_binding("c", "videoclip_menu_probe", function()
    mp.set_property("title", "kyaru-hotkey-c-fired")
end)
"#,
        )
        .unwrap();

        let handle = unsafe { (lib.create)() };
        assert!(!handle.is_null());

        for (k, v) in [
            ("load-scripts", "no"),
            ("vo", "null"),
            ("ao", "null"),
            ("idle", "yes"),
        ] {
            let kc = CString::new(k).unwrap();
            let vc = CString::new(v).unwrap();
            let rc = unsafe { (lib.set_option_string)(handle, kc.as_ptr(), vc.as_ptr()) };
            assert!(rc >= 0, "set_option_string({k}={v}) failed: {rc}");
        }

        let builtin_rc = unsafe {
            (lib.set_option_string)(
                handle,
                c"input-builtin-bindings".as_ptr(),
                c"no".as_ptr(),
            )
        };
        if builtin_rc >= 0 {
            let def_rc = unsafe {
                (lib.set_option_string)(
                    handle,
                    c"input-default-bindings".as_ptr(),
                    c"yes".as_ptr(),
                )
            };
            assert_eq!(def_rc, ffi::MPV_ERROR_SUCCESS);
        }

        let scripts = vec![script_path];
        let scripts_rc = with_scripts_option_node(&scripts, |root_node, _| unsafe {
            (lib.set_option)(
                handle,
                c"scripts".as_ptr(),
                MPV_FORMAT_NODE,
                (root_node as *mut mpv_node) as *mut c_void,
            )
        });
        assert_eq!(scripts_rc, ffi::MPV_ERROR_SUCCESS);

        let init_rc = unsafe { (lib.initialize)(handle) };
        if init_rc < 0 {
            unsafe { (lib.terminate_destroy)(handle) };
            panic!("mpv_initialize failed: {}", lib.err_to_string(init_rc));
        }

        let read_title = || -> Option<String> {
            let mut ptr: *mut c_char = std::ptr::null_mut();
            let rc = unsafe {
                (lib.get_property)(
                    handle,
                    c"title".as_ptr(),
                    MPV_FORMAT_STRING,
                    (&mut ptr as *mut *mut c_char) as *mut c_void,
                )
            };
            if rc < 0 || ptr.is_null() {
                return None;
            }
            let s = unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
            unsafe { (lib.free)(ptr as *mut c_void) };
            Some(s)
        };

        let wait_for_title = |expected: &str| -> bool {
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                let _ = unsafe { (lib.wait_event)(handle, 0.02) };
                if read_title().as_deref() == Some(expected) {
                    return true;
                }
            }
            false
        };

        let loaded_ok = wait_for_title("kyaru-script-loaded");
        if loaded_ok && builtin_rc >= 0 {
            let mut args: [*const c_char; 3] = [
                c"keypress".as_ptr(),
                c"c".as_ptr(),
                std::ptr::null(),
            ];
            let cmd_rc = unsafe { (lib.command)(handle, args.as_mut_ptr()) };
            assert_eq!(cmd_rc, ffi::MPV_ERROR_SUCCESS);
            let hotkey_ok = wait_for_title("kyaru-hotkey-c-fired");
            unsafe { (lib.terminate_destroy)(handle) };
            assert!(hotkey_ok, "expected Lua 'c' keybinding to execute inside libmpv");
        } else {
            let actual = read_title();
            unsafe { (lib.terminate_destroy)(handle) };
            assert!(
                loaded_ok,
                "expected Lua script passed via MPV_FORMAT_NODE 'scripts' to execute on init; title={actual:?}"
            );
        }
    }

    #[test]
    fn builds_safe_http_headers_serializes_netscape_cookies_and_formats_mpv_load_errors() {
        let mut extra = std::collections::HashMap::new();
        extra.insert("User-Agent".into(), "Mozilla/5.0".into());
        extra.insert("Accept".into(), "text/html,application/xhtml+xml".into());
        extra.insert("Sec-Fetch-Mode".into(), "navigate".into());
        extra.insert("X-Forwarded-For".into(), "203.0.113.10".into());
        extra.insert("Cookie".into(), "PREF=hl=ja".into());

        let fields = build_mpv_http_header_fields(
            Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some(&extra),
        );
        assert_eq!(
            fields,
            vec![
                "Referer: https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                "Cookie: PREF=hl=ja",
                "X-Forwarded-For: 203.0.113.10",
            ]
        );

        let netscape = serialize_ytdlp_cookies_netscape(
            "SID=abc123; Domain=.youtube.com; Path=/; Secure; VISITOR=xyz",
            "https://rr1.googlevideo.com/videoplayback",
        )
        .expect("serialized netscape cookies");
        assert!(netscape.contains(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc123\n"));
        assert!(netscape.contains("rr1.googlevideo.com\tFALSE\t/\tFALSE\t0\tVISITOR\txyz\n"));

        let yt_403 = format_mpv_end_file_error(
            "loading failed",
            &[
                "HTTP error 403 Forbidden".into(),
                "Failed to open https://rr1.googlevideo.com/videoplayback".into(),
            ],
            true,
        );
        assert!(yt_403.contains("HTTP error 403 Forbidden"));
        assert!(yt_403.contains("yt-dlp"));

        let local_err = format_mpv_end_file_error("loading failed", &[], false);
        assert_eq!(local_err, "loading failed");
    }
}
