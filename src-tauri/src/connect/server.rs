use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoHttpBuilder;
use hyper_util::service::TowerToHyperService;
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;

use crate::sync::SyncNamespace;

use super::config::{
    detect_ffmpeg_available, ConnectAddressCandidate, ConnectVideoQuality,
    CONNECT_PROTOCOL_VERSION,
};
use super::dictionary_bridge::ConnectDictionaryLookupWireReq;
use super::media_host::{
    build_host_watch_shelf, get_host_unit_subtitles, serve_host_video_stream, VideoStreamMode,
};
use super::pairing::{
    is_direct_lan_request, PairPinWireReq, PairPollWireReq, PairRequestWireReq,
    PairRequestWireResp, TicketChallengeReq, TicketChallengeResp, TicketRedeemReq,
};
use super::play_stream::{RemotePlayInputEvent, RemotePlayWsMessage, StartRemotePlayInput};
use super::routes::normalize_ip;
use super::sync_host::HostSyncStore;
use super::tls::build_server_config;
use super::ConnectController;

#[derive(Clone, Copy, Debug)]
pub struct PeerSocketAddr(pub SocketAddr);

pub struct RunningConnectServer {
    pub bind_addr: SocketAddr,
    pub shutdown_tx: oneshot::Sender<()>,
    pub join_handle: tokio::task::JoinHandle<()>,
}

/// Binds a dual-stack `[::]:port` socket (`IPV6_V6ONLY = false`) with automatic fallback to `0.0.0.0:port`.
pub fn bind_dual_stack_listener(
    port: u16,
    loopback_only: bool,
) -> Result<(TcpListener, SocketAddr), String> {
    if loopback_only {
        let std_listener = std::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
            .map_err(|e| format!("Failed binding loopback connect listener: {e}"))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("set_nonblocking failed: {e}"))?;
        let addr = std_listener
            .local_addr()
            .map_err(|e| format!("local_addr failed: {e}"))?;
        let listener = TcpListener::from_std(std_listener)
            .map_err(|e| format!("tokio TcpListener conversion failed: {e}"))?;
        return Ok((listener, addr));
    }

    let dual_stack_attempt = || -> Result<(TcpListener, SocketAddr), String> {
        let sock = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        let _ = sock.set_reuse_address(true);
        sock.set_only_v6(false).map_err(|e| e.to_string())?;
        let bind_sa = SocketAddr::from((Ipv6Addr::UNSPECIFIED, port));
        sock.bind(&bind_sa.into()).map_err(|e| e.to_string())?;
        sock.listen(128).map_err(|e| e.to_string())?;
        sock.set_nonblocking(true).map_err(|e| e.to_string())?;
        let std_listener: std::net::TcpListener = sock.into();
        let actual = std_listener.local_addr().map_err(|e| e.to_string())?;
        let tokio_listener = TcpListener::from_std(std_listener).map_err(|e| e.to_string())?;
        Ok((tokio_listener, actual))
    };

    if let Ok(res) = dual_stack_attempt() {
        return Ok(res);
    }

    let sock = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))
        .map_err(|e| format!("Failed creating IPv4 socket: {e}"))?;
    #[cfg(unix)]
    let _ = sock.set_reuse_address(true);
    let bind_sa = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
    sock.bind(&bind_sa.into())
        .map_err(|e| format!("Failed binding Kyaru Connect port {port}: {e}"))?;
    sock.listen(128)
        .map_err(|e| format!("Failed listening on Kyaru Connect port {port}: {e}"))?;
    sock.set_nonblocking(true)
        .map_err(|e| format!("set_nonblocking failed: {e}"))?;
    let std_listener: std::net::TcpListener = sock.into();
    let actual = std_listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?;
    let tokio_listener = TcpListener::from_std(std_listener)
        .map_err(|e| format!("tokio TcpListener conversion failed: {e}"))?;
    Ok((tokio_listener, actual))
}

pub fn start_connect_tls_server(
    controller: ConnectController,
    port: u16,
    loopback_only: bool,
) -> Result<RunningConnectServer, String> {
    let identity = controller.host_identity();
    let tls_cfg = build_server_config(&identity)?;
    let acceptor = TlsAcceptor::from(tls_cfg);
    let (listener, bind_addr) = bind_dual_stack_listener(port, loopback_only)?;
    let router = build_connect_router(controller);

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                accept_res = listener.accept() => {
                    let (tcp_stream, peer_addr) = match accept_res {
                        Ok(pair) => pair,
                        Err(_) => continue,
                    };
                    let acceptor = acceptor.clone();
                    let app = router.clone();
                    tokio::spawn(async move {
                        let tls_stream = match acceptor.accept(tcp_stream).await {
                            Ok(s) => s,
                            Err(_) => return,
                        };
                        let io = TokioIo::new(tls_stream);
                        let svc = tower::service_fn(move |mut req: hyper::Request<Incoming>| {
                            let app = app.clone();
                            async move {
                                req.extensions_mut().insert(PeerSocketAddr(peer_addr));
                                let axum_req = req.map(Body::new);
                                app.oneshot(axum_req).await
                            }
                        });
                        let hyper_svc = TowerToHyperService::new(svc);
                        let _ = AutoHttpBuilder::new(TokioExecutor::new())
                            .serve_connection_with_upgrades(io, hyper_svc)
                            .await;
                    });
                }
            }
        }
    });

    Ok(RunningConnectServer {
        bind_addr,
        shutdown_tx,
        join_handle,
    })
}

fn build_connect_router(controller: ConnectController) -> Router {
    Router::new()
        // Unauthenticated discovery & pairing endpoints
        .route("/connect/v1/ping", get(ping_handler))
        .route(
            "/connect/v1/pair/ticket/challenge",
            post(pair_ticket_challenge_handler),
        )
        .route(
            "/connect/v1/pair/ticket/redeem",
            post(pair_ticket_redeem_handler),
        )
        .route("/connect/v1/pair/request", post(pair_request_handler))
        .route("/connect/v1/pair/poll", post(pair_poll_handler))
        .route("/connect/v1/pair/pin", post(pair_pin_handler))
        // Authenticated endpoints (require valid non-revoked per-peer bearer token)
        .route("/connect/v1/capabilities", get(capabilities_handler))
        .route("/connect/v1/sync/{ns}", get(sync_list_handler))
        .route(
            "/connect/v1/sync/{ns}/{key}",
            get(sync_get_handler)
                .put(sync_put_handler)
                .delete(sync_delete_handler),
        )
        .route("/connect/v1/watch/shelf", get(watch_shelf_handler))
        .route(
            "/connect/v1/video/{unit_uid}/stream",
            get(video_stream_handler).head(video_stream_handler),
        )
        .route(
            "/connect/v1/video/{unit_uid}/subtitles",
            get(video_subtitles_handler),
        )
        .route(
            "/connect/v1/dictionary/lookup",
            post(dictionary_lookup_handler),
        )
        // M10a: Remote Play over Kyaru Connect (WebRTC + TLS-WS fallback)
        .route("/connect/v1/play/catalog", get(play_catalog_handler))
        .route("/connect/v1/play/status", get(play_status_handler))
        .route("/connect/v1/play/launch", post(play_launch_handler))
        .route("/connect/v1/play/stop", post(play_stop_handler))
        .route("/connect/v1/play/input", post(play_input_handler))
        .route("/connect/v1/play/mine", post(play_mine_handler))
        .route("/connect/v1/play/ws", get(play_ws_handler))
        .with_state(controller)
}

fn extract_peer_ip(req_ext: Option<&PeerSocketAddr>) -> IpAddr {
    req_ext
        .map(|p| normalize_ip(p.0.ip()))
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
}

fn authenticate_request(
    controller: &ConnectController,
    headers: &HeaderMap,
    peer_ip: IpAddr,
) -> Result<String, Response> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .unwrap_or("");
    if token.is_empty() {
        return Err((StatusCode::UNAUTHORIZED, "Missing Bearer token").into_response());
    }
    match controller.authenticate_client_token(token, peer_ip) {
        Some(device_id) => Ok(device_id),
        None => Err((StatusCode::UNAUTHORIZED, "Invalid or revoked Connect token").into_response()),
    }
}

fn parse_sync_namespace(raw: &str) -> Result<SyncNamespace, Response> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "state" => Ok(SyncNamespace::State),
        "events" => Ok(SyncNamespace::Events),
        "covers" => Ok(SyncNamespace::Covers),
        "media" => Ok(SyncNamespace::Media),
        _ => Err((StatusCode::BAD_REQUEST, "Invalid sync namespace").into_response()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PingWireResp {
    ok: bool,
    host_id: String,
    device_name: String,
    protocol_version: u32,
}

async fn ping_handler(State(ctrl): State<ConnectController>) -> Response {
    let identity = ctrl.host_identity();
    let cfg = ctrl.current_config();
    (
        StatusCode::OK,
        Json(PingWireResp {
            ok: true,
            host_id: identity.host_id,
            device_name: cfg.device_name,
            protocol_version: CONNECT_PROTOCOL_VERSION,
        }),
    )
        .into_response()
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesWireResp {
    pub host_id: String,
    pub device_name: String,
    pub protocol_version: u32,
    pub cert_fingerprint: String,
    pub capabilities: Vec<String>,
    pub ffmpeg_available: bool,
    pub addresses: Vec<ConnectAddressCandidate>,
}

async fn capabilities_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let identity = ctrl.host_identity();
    let cfg = ctrl.current_config();
    let ffmpeg_available = detect_ffmpeg_available();
    let mut caps = vec![
        "sync".to_string(),
        "library_stream".to_string(),
        "dictionary".to_string(),
    ];
    if ffmpeg_available {
        caps.push("video_transcode".to_string());
    }
    (
        StatusCode::OK,
        Json(CapabilitiesWireResp {
            host_id: identity.host_id,
            device_name: cfg.device_name,
            protocol_version: CONNECT_PROTOCOL_VERSION,
            cert_fingerprint: identity.cert_sha256_hex,
            capabilities: caps,
            ffmpeg_available,
            addresses: ctrl.host_addresses(),
        }),
    )
        .into_response()
}

async fn pair_ticket_challenge_handler(
    State(ctrl): State<ConnectController>,
    Json(req): Json<TicketChallengeReq>,
) -> Response {
    match ctrl
        .pairing()
        .issue_ticket_challenge(&req.ticket_id, &req.client_device_id, &req.client_nonce)
    {
        Ok(host_nonce) => {
            let identity = ctrl.host_identity();
            let cfg = ctrl.current_config();
            (
                StatusCode::OK,
                Json(TicketChallengeResp {
                    host_nonce,
                    host_id: identity.host_id,
                    device_name: cfg.device_name,
                }),
            )
                .into_response()
        }
        Err(msg) => (StatusCode::UNAUTHORIZED, msg).into_response(),
    }
}

async fn pair_ticket_redeem_handler(
    State(ctrl): State<ConnectController>,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let payload: TicketRedeemReq = match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };

    if let Err(msg) = ctrl.pairing().verify_and_consume_ticket(
        &payload.ticket_id,
        &payload.client_device_id,
        &payload.client_nonce,
        &payload.proof,
    ) {
        return (StatusCode::UNAUTHORIZED, msg).into_response();
    }

    match ctrl.register_paired_client(
        payload.client_device_id,
        payload.client_device_name,
        payload.client_platform,
        Some(peer_ip.to_string()),
    ) {
        Ok(completion) => (StatusCode::OK, Json(completion)).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

async fn pair_request_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    let is_lan = is_direct_lan_request(peer_ip, &headers);
    let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let payload: PairRequestWireReq = match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };

    match ctrl.pairing().create_pair_request(
        payload.client_device_id,
        payload.client_device_name,
        payload.client_platform,
        peer_ip.to_string(),
        is_lan,
    ) {
        Ok(pending) => {
            ctrl.emit_pair_request(&pending);
            ctrl.emit_status_changed();
            let identity = ctrl.host_identity();
            let cfg = ctrl.current_config();
            (
                StatusCode::OK,
                Json(PairRequestWireResp {
                    request_id: pending.request_id,
                    host_id: identity.host_id,
                    host_name: cfg.device_name,
                    is_lan: pending.is_lan,
                    requires_pin: pending.requires_pin,
                    status: pending.status,
                    expires_at_ms: pending.expires_at_ms,
                }),
            )
                .into_response()
        }
        Err(msg) => (StatusCode::BAD_REQUEST, msg).into_response(),
    }
}

async fn pair_poll_handler(
    State(ctrl): State<ConnectController>,
    Json(payload): Json<PairPollWireReq>,
) -> Response {
    match ctrl
        .pairing()
        .poll_request(&payload.request_id, &payload.client_device_id)
    {
        Ok(resp) => {
            if resp.completed.is_some() {
                ctrl.emit_status_changed();
            }
            (StatusCode::OK, Json(resp)).into_response()
        }
        Err(msg) => (StatusCode::NOT_FOUND, msg).into_response(),
    }
}

async fn pair_pin_handler(
    State(ctrl): State<ConnectController>,
    Json(payload): Json<PairPinWireReq>,
) -> Response {
    match ctrl.pairing().verify_and_consume_pin(
        &payload.request_id,
        &payload.client_device_id,
        &payload.client_nonce,
        &payload.proof,
    ) {
        Ok((dev_id, dev_name, platform, remote_ip)) => {
            match ctrl.register_paired_client(dev_id, dev_name, platform, Some(remote_ip)) {
                Ok(completion) => (StatusCode::OK, Json(completion)).into_response(),
                Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
            }
        }
        Err(msg) => {
            ctrl.emit_status_changed();
            (StatusCode::UNAUTHORIZED, msg).into_response()
        }
    }
}

async fn sync_list_handler(
    State(ctrl): State<ConnectController>,
    AxumPath(ns_raw): AxumPath<String>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let ns = match parse_sync_namespace(&ns_raw) {
        Ok(n) => n,
        Err(r) => return r,
    };
    let opts = ctrl.host_sync_settings_options();
    match ctrl.host_sync().list_objects(ns, opts).await {
        Ok(items) => HostSyncStore::build_list_json_response(items),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn sync_get_handler(
    State(ctrl): State<ConnectController>,
    AxumPath((ns_raw, key)): AxumPath<(String, String)>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let ns = match parse_sync_namespace(&ns_raw) {
        Ok(n) => n,
        Err(r) => return r,
    };
    let opts = ctrl.host_sync_settings_options();
    ctrl.host_sync().get_object_response(ns, &key, opts).await
}

async fn sync_put_handler(
    State(ctrl): State<ConnectController>,
    AxumPath((ns_raw, key)): AxumPath<(String, String)>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let ns = match parse_sync_namespace(&ns_raw) {
        Ok(n) => n,
        Err(r) => return r,
    };
    let opts = ctrl.host_sync_settings_options();
    ctrl.host_sync()
        .put_object_response(ns, &key, &headers, req.into_body(), opts)
        .await
}

async fn sync_delete_handler(
    State(ctrl): State<ConnectController>,
    AxumPath((_ns_raw, _key)): AxumPath<(String, String)>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn watch_shelf_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let identity = ctrl.host_identity();
    let cfg = ctrl.current_config();
    match build_host_watch_shelf(
        ctrl.db(),
        ctrl.media_assets(),
        &identity.host_id,
        &cfg.device_name,
    )
    .await
    {
        Ok(payload) => (StatusCode::OK, Json(payload)).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VideoStreamQuery {
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    quality: Option<String>,
    #[serde(default)]
    start: Option<f64>,
}

async fn video_stream_handler(
    State(ctrl): State<ConnectController>,
    AxumPath(unit_uid): AxumPath<String>,
    Query(query): Query<VideoStreamQuery>,
    method: Method,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    let peer_id = match authenticate_request(&ctrl, &headers, peer_ip) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let quality = query
        .quality
        .as_deref()
        .map(ConnectVideoQuality::from_query_str)
        .unwrap_or(ConnectVideoQuality::Original);
    let mode = VideoStreamMode::from_query_str(query.mode.as_deref(), quality);
    let start_seconds = query.start.unwrap_or(0.0).max(0.0);

    serve_host_video_stream(
        ctrl.db(),
        ctrl.media_assets(),
        ctrl.transcodes(),
        &peer_id,
        &unit_uid,
        mode,
        quality,
        start_seconds,
        method,
        &headers,
    )
    .await
}

async fn video_subtitles_handler(
    State(ctrl): State<ConnectController>,
    AxumPath(unit_uid): AxumPath<String>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    match get_host_unit_subtitles(ctrl.db(), ctrl.media_assets(), &unit_uid).await {
        Ok(track) => (StatusCode::OK, Json(track)).into_response(),
        Err(crate::db::DbError::NotFound(m)) => (StatusCode::NOT_FOUND, m).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn dictionary_lookup_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let bytes = match axum::body::to_bytes(req.into_body(), 128 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let payload: ConnectDictionaryLookupWireReq = match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };

    match ctrl
        .dictionary_bridge()
        .handle_host_lookup(ctrl.db(), payload)
        .await
    {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    }
}

async fn play_catalog_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    match ctrl.list_remote_play_catalog().await {
        Ok(items) => (StatusCode::OK, Json(items)).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn play_status_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    (StatusCode::OK, Json(ctrl.get_remote_play_status())).into_response()
}

async fn play_launch_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    let device_id = match authenticate_request(&ctrl, &headers, peer_ip) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let input: StartRemotePlayInput = match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };
    let state = ctrl.start_remote_play_session(input, Some(device_id));
    (StatusCode::OK, Json(state)).into_response()
}

async fn play_stop_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    (StatusCode::OK, Json(ctrl.stop_remote_play_session())).into_response()
}

async fn play_input_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let bytes = match axum::body::to_bytes(req.into_body(), 32 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let event: RemotePlayInputEvent = match serde_json::from_slice(&bytes) {
        Ok(ev) => ev,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };
    let state = ctrl.send_remote_play_input(event);
    (StatusCode::OK, Json(state)).into_response()
}

async fn play_mine_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let peer_ip = extract_peer_ip(req.extensions().get::<PeerSocketAddr>());
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    let Some(play) = ctrl.play_controller() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Host Play controller is not initialized",
        )
            .into_response();
    };
    let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let input: crate::play::MinePlayLineInput = match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {e}")).into_response(),
    };
    match play.mine_play_line(input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(crate::db::DbError::NotFound(m)) => (StatusCode::NOT_FOUND, m).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn play_ws_handler(
    State(ctrl): State<ConnectController>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let peer_ip = IpAddr::V4(Ipv4Addr::UNSPECIFIED);
    if let Err(resp) = authenticate_request(&ctrl, &headers, peer_ip) {
        return resp;
    }
    ws.on_upgrade(move |socket| handle_play_ws_connection(ctrl, socket))
}

async fn handle_play_ws_connection(ctrl: ConnectController, mut socket: WebSocket) {
    // Send initial status snapshot on connect.
    if let Ok(json) = serde_json::to_string(&RemotePlayWsMessage::Status {
        state: ctrl.get_remote_play_status(),
    }) {
        let _ = socket.send(Message::Text(json.into())).await;
    }

    let mut line_rx = ctrl.play_controller().map(|p| p.subscribe_lines());

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(Ok(msg)) = incoming else {
                    break;
                };
                match msg {
                    Message::Text(txt) => {
                        if let Ok(parsed) = serde_json::from_str::<RemotePlayWsMessage>(txt.as_str()) {
                            match parsed {
                                RemotePlayWsMessage::Ping { ts_ms } => {
                                    if let Ok(resp) = serde_json::to_string(&RemotePlayWsMessage::Pong { ts_ms }) {
                                        let _ = socket.send(Message::Text(resp.into())).await;
                                    }
                                }
                                RemotePlayWsMessage::FallbackToTlsWs { reason } => {
                                    let state = ctrl.fallback_remote_play_to_tls_ws(&reason);
                                    if let Ok(resp) = serde_json::to_string(&RemotePlayWsMessage::Status { state }) {
                                        let _ = socket.send(Message::Text(resp.into())).await;
                                    }
                                }
                                RemotePlayWsMessage::Input { event } => {
                                    let _ = ctrl.send_remote_play_input(event);
                                }
                                RemotePlayWsMessage::Offer { .. }
                                | RemotePlayWsMessage::Answer { .. }
                                | RemotePlayWsMessage::IceCandidate { .. } => {
                                    // Acknowledge signaling state; clients without direct ICE reachability
                                    // automatically send FallbackToTlsWs on the same TLS port 19640.
                                    let state = ctrl.get_remote_play_status();
                                    if let Ok(resp) = serde_json::to_string(&RemotePlayWsMessage::Status { state }) {
                                        let _ = socket.send(Message::Text(resp.into())).await;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            line_ev = async {
                match line_rx.as_mut() {
                    Some(rx) => rx.recv().await.ok(),
                    None => std::future::pending().await,
                }
            } => {
                if let Some(ev) = line_ev {
                    if let Ok(payload) = serde_json::to_string(&RemotePlayWsMessage::Line {
                        line_id: ev.line_id,
                        text: ev.text,
                        source: ev.source,
                        timestamp_ms: ev.timestamp_ms,
                    }) {
                        if socket.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
}
