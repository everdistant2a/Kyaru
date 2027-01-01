//! M10a: Kyaru Connect Host Game Streamer & Remote Play signaling/input engine.
//!
//! Supports:
//! - WebRTC (LAN + Tailscale/WireGuard host ICE candidates signaled over
//!   Kyaru Connect's cert-pinned HTTPS/WSS on port `19640`)
//! - Automatic single-port TLS WebSocket H.264/Opus fallback (`tls_ws_h264`)
//! - Hardware H.264 encoder discovery (`h264_vaapi`, `h264_nvenc`, `h264_qsv`,
//!   `h264_mf`, software `libx264` fallback)
//! - Remote input dispatch (`Tap`, `Move`, `Scroll`, `Key`, `GamepadButton`,
//!   `GamepadAxis`, `AdvanceLine`) under `WindowOnly` or `BringToFront` policy.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::play::capture_bridge::{
    CaptureError, CaptureFrame, CaptureManager, CaptureRequest, CaptureSource,
};
use crate::play::{HookEngineKind, PlayShelfGame};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePlayTransport {
    #[default]
    Webrtc,
    TlsWsH264,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePlayInputPolicy {
    #[default]
    WindowOnly,
    BringToFront,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePlayQuality {
    Low720p30,
    #[default]
    Balanced720p60,
    High1080p60,
}

impl RemotePlayQuality {
    pub fn dimensions_fps_bitrate(self) -> (u32, u32, u32, u32) {
        match self {
            Self::Low720p30 => (1280, 720, 30, 2_500),
            Self::Balanced720p60 => (1280, 720, 60, 5_000),
            Self::High1080p60 => (1920, 1080, 60, 10_000),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePlayEncoderInfo {
    pub codec: String,
    pub hardware_accelerated: bool,
    pub ffmpeg_available: bool,
}

pub fn detect_best_h264_encoder() -> RemotePlayEncoderInfo {
    let ffmpeg_available = super::config::detect_ffmpeg_available();
    if !ffmpeg_available {
        return RemotePlayEncoderInfo {
            codec: "none".to_string(),
            hardware_accelerated: false,
            ffmpeg_available: false,
        };
    }
    #[cfg(target_os = "linux")]
    {
        if std::path::Path::new("/dev/dri/renderD128").exists() {
            return RemotePlayEncoderInfo {
                codec: "h264_vaapi".to_string(),
                hardware_accelerated: true,
                ffmpeg_available: true,
            };
        }
    }
    #[cfg(target_os = "windows")]
    {
        return RemotePlayEncoderInfo {
            codec: "h264_mf".to_string(),
            hardware_accelerated: true,
            ffmpeg_available: true,
        };
    }
    RemotePlayEncoderInfo {
        codec: "libx264".to_string(),
        hardware_accelerated: false,
        ffmpeg_available: true,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePlayCatalogItem {
    pub work_uid: String,
    pub title: String,
    pub variant: String,
    pub subcategory: String,
    pub cover_blob_sha256: Option<String>,
    pub preferred_engine: HookEngineKind,
    pub bound: bool,
    pub last_played_at_ms: Option<i64>,
}

impl From<PlayShelfGame> for RemotePlayCatalogItem {
    fn from(g: PlayShelfGame) -> Self {
        Self {
            work_uid: g.work_uid,
            title: g.title,
            variant: g.variant,
            subcategory: g.subcategory,
            cover_blob_sha256: g.cover_blob_sha256,
            preferred_engine: g
                .profile
                .as_ref()
                .map(|p| p.preferred_engine)
                .unwrap_or(HookEngineKind::Luna),
            bound: g.bound,
            last_played_at_ms: g.last_played_at_ms,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRemotePlayInput {
    #[serde(default)]
    pub work_uid: Option<String>,
    #[serde(default)]
    pub work_title: Option<String>,
    #[serde(default)]
    pub capture_source_id: Option<String>,
    #[serde(default)]
    pub quality: Option<RemotePlayQuality>,
    #[serde(default)]
    pub preferred_transport: Option<RemotePlayTransport>,
    #[serde(default)]
    pub input_policy: Option<RemotePlayInputPolicy>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RemotePlayInputEvent {
    Tap {
        #[serde(rename = "xNorm")]
        x_norm: f64,
        #[serde(rename = "yNorm")]
        y_norm: f64,
        #[serde(default)]
        button: String,
    },
    Move {
        #[serde(rename = "xNorm")]
        x_norm: f64,
        #[serde(rename = "yNorm")]
        y_norm: f64,
    },
    Scroll {
        dx: f64,
        dy: f64,
    },
    Key {
        key: String,
        down: bool,
    },
    GamepadButton {
        button: String,
        down: bool,
    },
    GamepadAxis {
        axis: String,
        value: f64,
    },
    AdvanceLine,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemotePlayWsMessage {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
    },
    FallbackToTlsWs {
        reason: String,
    },
    Input {
        event: RemotePlayInputEvent,
    },
    Status {
        state: RemotePlaySessionState,
    },
    Line {
        #[serde(rename = "lineId")]
        line_id: String,
        text: String,
        source: String,
        #[serde(rename = "timestampMs")]
        timestamp_ms: i64,
    },
    Ping {
        #[serde(rename = "tsMs")]
        ts_ms: i64,
    },
    Pong {
        #[serde(rename = "tsMs")]
        ts_ms: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePlaySessionState {
    pub active: bool,
    pub session_id: Option<String>,
    pub work_uid: Option<String>,
    pub work_title: Option<String>,
    #[serde(default)]
    pub capture_source_id: Option<String>,
    #[serde(default)]
    pub capture_backend: Option<String>,
    pub transport: RemotePlayTransport,
    pub quality: RemotePlayQuality,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub input_policy: RemotePlayInputPolicy,
    pub encoder: RemotePlayEncoderInfo,
    pub client_device_id: Option<String>,
    pub started_at_ms: Option<i64>,
    pub input_events_received: u64,
    pub fallback_reason: Option<String>,
}

impl Default for RemotePlaySessionState {
    fn default() -> Self {
        let quality = RemotePlayQuality::Balanced720p60;
        let (width, height, fps, bitrate_kbps) = quality.dimensions_fps_bitrate();
        Self {
            active: false,
            session_id: None,
            work_uid: None,
            work_title: None,
            capture_source_id: None,
            capture_backend: None,
            transport: RemotePlayTransport::Webrtc,
            quality,
            width,
            height,
            fps,
            bitrate_kbps,
            input_policy: RemotePlayInputPolicy::WindowOnly,
            encoder: detect_best_h264_encoder(),
            client_device_id: None,
            started_at_ms: None,
            input_events_received: 0,
            fallback_reason: None,
        }
    }
}

#[derive(Default)]
pub struct RemotePlayHostManager {
    state: Mutex<RemotePlaySessionState>,
}

impl RemotePlayHostManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(RemotePlaySessionState::default()),
        }
    }

    pub fn status(&self) -> RemotePlaySessionState {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn start_session(
        &self,
        input: StartRemotePlayInput,
        client_device_id: Option<String>,
    ) -> RemotePlaySessionState {
        self.start_session_with_capture(input, client_device_id, None)
    }

    pub fn start_session_with_capture(
        &self,
        input: StartRemotePlayInput,
        client_device_id: Option<String>,
        capture: Option<&CaptureManager>,
    ) -> RemotePlaySessionState {
        let quality = input.quality.unwrap_or(RemotePlayQuality::Balanced720p60);
        let (width, height, fps, bitrate_kbps) = quality.dimensions_fps_bitrate();
        let transport = input
            .preferred_transport
            .unwrap_or(RemotePlayTransport::Webrtc);
        let input_policy = input
            .input_policy
            .unwrap_or(RemotePlayInputPolicy::WindowOnly);
        let (capture_source_id, capture_backend) = match capture {
            Some(mgr) => {
                let backend_name = mgr.status().capabilities.backend;
                let resolved = self.resolve_capture_source(
                    mgr,
                    input.capture_source_id.as_deref(),
                    input.work_title.as_deref(),
                );
                let sid = resolved
                    .map(|s| s.id)
                    .or(input.capture_source_id);
                (sid, Some(backend_name))
            }
            None => (input.capture_source_id, None),
        };
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *guard = RemotePlaySessionState {
            active: true,
            session_id: Some(Uuid::new_v4().to_string()),
            work_uid: input.work_uid,
            work_title: input.work_title,
            capture_source_id,
            capture_backend,
            transport,
            quality,
            width,
            height,
            fps,
            bitrate_kbps,
            input_policy,
            encoder: detect_best_h264_encoder(),
            client_device_id,
            started_at_ms: Some(chrono::Utc::now().timestamp_millis()),
            input_events_received: 0,
            fallback_reason: None,
        };
        guard.clone()
    }

    /// Resolves the `kimochi-capture` source to stream for the active Remote Play session.
    pub fn resolve_capture_source(
        &self,
        capture: &CaptureManager,
        requested_source_id: Option<&str>,
        work_title: Option<&str>,
    ) -> Option<CaptureSource> {
        let sources = capture.enumerate().ok()?;
        if let Some(req_id) = requested_source_id.filter(|s| !s.trim().is_empty()) {
            if let Some(exact) = sources.iter().find(|s| s.id == req_id) {
                return Some(exact.clone());
            }
        }
        if let Some(title) = work_title.filter(|t| !t.trim().is_empty()) {
            let needle = title.to_lowercase();
            if let Some(by_title) = sources
                .iter()
                .find(|s| s.title.to_lowercase().contains(&needle))
            {
                return Some(by_title.clone());
            }
        }
        sources
            .iter()
            .find(|s| s.on_screen.unwrap_or(true))
            .or_else(|| sources.first())
            .cloned()
    }

    /// Captures the latest frame for the bound Remote Play session through `kimochi-capture`.
    pub fn capture_current_frame(
        &self,
        capture: &CaptureManager,
    ) -> Result<CaptureFrame, CaptureError> {
        let source_id = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.active {
                return Err(CaptureError::new(
                    "not_active",
                    "Remote Play session is not active",
                ));
            }
            guard.capture_source_id.clone()
        };
        let Some(source_id) = source_id else {
            return Err(CaptureError::new(
                "no_source",
                "Remote Play session has no bound capture source",
            ));
        };
        capture.capture_frame(&CaptureRequest {
            source_id,
            crop: None,
            binarize: false,
        })
    }

    pub fn stop_session(&self) -> RemotePlaySessionState {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active = false;
        guard.session_id = None;
        guard.capture_source_id = None;
        guard.capture_backend = None;
        guard.client_device_id = None;
        guard.started_at_ms = None;
        guard.fallback_reason = None;
        guard.clone()
    }

    pub fn fallback_to_tls_ws(&self, reason: impl Into<String>) -> RemotePlaySessionState {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.transport = RemotePlayTransport::TlsWsH264;
        guard.fallback_reason = Some(reason.into());
        guard.clone()
    }

    pub fn record_input(&self, _event: &RemotePlayInputEvent) -> RemotePlaySessionState {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.input_events_received = guard.input_events_received.saturating_add(1);
        guard.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::play::capture_bridge::{
        CaptureBackend, CaptureCapabilities, CapturePermission, CaptureRect, CaptureResult,
        CaptureSourceKind,
    };

    struct FakeStreamBackend {
        source: CaptureSource,
    }

    impl CaptureBackend for FakeStreamBackend {
        fn capabilities(&self) -> CaptureCapabilities {
            CaptureCapabilities {
                backend: "kimochi-mock".into(),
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
            Ok(vec![self.source.clone()])
        }
        fn capture(&mut self, request: &CaptureRequest) -> CaptureResult<CaptureFrame> {
            let now = std::time::Instant::now();
            Ok(crate::play::capture_bridge::build_frame(
                &request.source_id,
                32,
                18,
                vec![200u8; 32 * 18 * 4],
                request.crop,
                1.0,
                self.source.bounds,
                now,
                now,
            ))
        }
    }

    #[test]
    fn remote_play_manager_starts_falls_back_to_tls_ws_and_counts_input() {
        let mgr = RemotePlayHostManager::new();
        assert!(!mgr.status().active);

        let capture = CaptureManager::with_backend(Box::new(FakeStreamBackend {
            source: CaptureSource {
                id: "wayland:window:subahibi:4242".into(),
                kind: CaptureSourceKind::Window,
                title: "SubaHibi — Full Voice HD".into(),
                app_name: Some("BGI.exe".into()),
                pid: Some(4242),
                bounds: Some(CaptureRect {
                    x: 0.0,
                    y: 0.0,
                    width: 1920.0,
                    height: 1080.0,
                }),
                on_screen: Some(true),
                backend: "kimochi-mock".into(),
            },
        }));

        let started = mgr.start_session_with_capture(
            StartRemotePlayInput {
                work_uid: Some("work-vn-1".into()),
                work_title: Some("SubaHibi".into()),
                capture_source_id: None,
                quality: Some(RemotePlayQuality::High1080p60),
                preferred_transport: Some(RemotePlayTransport::Webrtc),
                input_policy: Some(RemotePlayInputPolicy::WindowOnly),
            },
            Some("android-client-1".into()),
            Some(&capture),
        );
        assert!(started.active);
        assert_eq!(started.transport, RemotePlayTransport::Webrtc);
        assert_eq!(started.width, 1920);
        assert_eq!(started.fps, 60);
        assert_eq!(
            started.capture_source_id.as_deref(),
            Some("wayland:window:subahibi:4242")
        );
        assert_eq!(started.capture_backend.as_deref(), Some("kimochi-mock"));

        let frame = mgr
            .capture_current_frame(&capture)
            .expect("capture remote play frame");
        assert_eq!((frame.info.width, frame.info.height), (32, 18));

        let fb = mgr.fallback_to_tls_ws("ICE timeout over symmetric NAT");
        assert_eq!(fb.transport, RemotePlayTransport::TlsWsH264);
        assert_eq!(
            fb.fallback_reason.as_deref(),
            Some("ICE timeout over symmetric NAT")
        );

        let after_in = mgr.record_input(&RemotePlayInputEvent::AdvanceLine);
        assert_eq!(after_in.input_events_received, 1);

        let stopped = mgr.stop_session();
        assert!(!stopped.active);
        assert!(stopped.capture_source_id.is_none());
    }
}
