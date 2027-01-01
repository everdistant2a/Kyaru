#[cfg(not(desktop))]
use std::sync::atomic::AtomicBool;
#[cfg(not(desktop))]
use std::sync::Arc;

#[cfg(not(desktop))]
use crate::webnovel::providers::WebnovelProvider;

/// Wire protocol helpers for the CSP- and mixed-content-immune `document.title` + `eval()`
/// WebView bridge.
///
/// Format (JS -> Rust via `WebviewWindowBuilder::on_document_title_changed`):
/// - `KYARU_WN:<token>:R:<seq>` — page is ready (Cloudflare challenge cleared)
/// - `KYARU_WN:<token>:B:<job_id>:<index>:<total>:<attempt>:<b64_chunk>` — base64 UTF-8 JSON chunk
///
/// Because `document.title` updates never issue network requests and never expose `__TAURI__`
/// IPC to remote origins, this bridge works even on sites with strict `connect-src` CSP,
/// mixed-content blocking, or Private Network Access restrictions.
#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
mod protocol {
    use base64::engine::general_purpose::STANDARD as BASE64_STD;
    use base64::Engine as _;
    use serde::Deserialize;
    use std::collections::HashMap;

    pub const TITLE_PREFIX: &str = "KYARU_WN:";
    pub const MAX_CHUNKS: usize = 2048;
    pub const MAX_CHUNK_LEN: usize = 16 * 1024;
    pub const JS_CHUNK_LEN: usize = 8 * 1024;

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    pub struct FetchResultBody {
        pub ok: bool,
        #[serde(default)]
        pub status: u16,
        #[serde(default)]
        pub html: String,
        #[serde(default)]
        pub error: Option<String>,
    }

    impl FetchResultBody {
        pub fn into_result(self) -> Result<String, String> {
            if self.ok {
                Ok(self.html)
            } else {
                Err(self.error.unwrap_or_else(|| {
                    format!("Browser fetch failed with HTTP status {}", self.status)
                }))
            }
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    pub enum BridgeMessage<'a> {
        Ready,
        Chunk {
            job_id: &'a str,
            index: usize,
            total: usize,
            payload: &'a str,
        },
    }

    /// Parses and token-authenticates a `document.title` bridge frame.
    /// Returns `None` for normal page titles or frames with a mismatched token.
    pub fn parse_title_frame<'a>(title: &'a str, expected_token: &str) -> Option<BridgeMessage<'a>> {
        let rest = title.strip_prefix(TITLE_PREFIX)?;
        let (token, body) = rest.split_once(':')?;
        if token != expected_token {
            return None;
        }
        let mut parts = body.splitn(6, ':');
        match parts.next()? {
            "R" => {
                // Require a sequence number so repeated frames stay distinct.
                let _seq = parts.next()?;
                Some(BridgeMessage::Ready)
            }
            "B" => {
                let job_id = parts.next()?;
                let index: usize = parts.next()?.parse().ok()?;
                let total: usize = parts.next()?.parse().ok()?;
                let _attempt = parts.next()?;
                let payload = parts.next()?;
                if job_id.is_empty()
                    || total == 0
                    || total > MAX_CHUNKS
                    || index >= total
                    || payload.len() > MAX_CHUNK_LEN
                {
                    return None;
                }
                Some(BridgeMessage::Chunk {
                    job_id,
                    index,
                    total,
                    payload,
                })
            }
            _ => None,
        }
    }

    /// Reassembles out-of-order/retried base64 chunks into a decoded `FetchResultBody`.
    #[derive(Default)]
    pub struct ChunkAssembler {
        buffers: HashMap<String, (usize, Vec<Option<String>>)>,
    }

    impl ChunkAssembler {
        /// Stores a chunk and returns `Some(Result<String, String>)` once all chunks for
        /// `job_id` have arrived. Returns `None` if more chunks are still needed.
        pub fn push(
            &mut self,
            job_id: &str,
            index: usize,
            total: usize,
            payload: &str,
        ) -> Option<Result<String, String>> {
            if total == 0 || total > MAX_CHUNKS || index >= total {
                return None;
            }
            let entry = self
                .buffers
                .entry(job_id.to_string())
                .or_insert_with(|| (total, vec![None; total]));
            if entry.0 != total {
                // Reject inconsistent chunk headers for an in-flight job.
                self.buffers.remove(job_id);
                return Some(Err(
                    "Verification bridge received inconsistent chunk count.".to_string(),
                ));
            }
            entry.1[index] = Some(payload.to_string());
            if entry.1.iter().any(|slot| slot.is_none()) {
                return None;
            }

            let (_, slots) = self.buffers.remove(job_id)?;
            let mut combined = String::new();
            for slot in slots {
                combined.push_str(slot.as_deref().unwrap_or_default());
            }
            let bytes = match BASE64_STD.decode(combined.as_bytes()) {
                Ok(b) => b,
                Err(e) => {
                    return Some(Err(format!(
                        "Verification bridge failed to decode response payload: {e}"
                    )));
                }
            };
            let body: FetchResultBody = match serde_json::from_slice(&bytes) {
                Ok(b) => b,
                Err(e) => {
                    return Some(Err(format!(
                        "Verification bridge failed to parse response JSON: {e}"
                    )));
                }
            };
            Some(body.into_result())
        }

        pub fn remove(&mut self, job_id: &str) {
            self.buffers.remove(job_id);
        }
    }
}

#[cfg(desktop)]
mod desktop_impl {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tokio::sync::{oneshot, Notify};
    use uuid::Uuid;

    use crate::webnovel::providers::{is_allowed_webview_url, WebnovelProvider};
    use crate::webnovel::webview_fetch::protocol::{
        parse_title_frame, BridgeMessage, ChunkAssembler, JS_CHUNK_LEN, TITLE_PREFIX,
    };

    const VERIFICATION_TIMEOUT: Duration = Duration::from_secs(180);
    const SINGLE_FETCH_TIMEOUT: Duration = Duration::from_secs(45);

    type PendingFetchMap = HashMap<String, oneshot::Sender<Result<String, String>>>;

    #[derive(Clone)]
    struct BridgeState {
        expected_origin: String,
        ready: Arc<AtomicBool>,
        ready_notify: Arc<Notify>,
        pending: Arc<Mutex<PendingFetchMap>>,
        assembler: Arc<Mutex<ChunkAssembler>>,
    }

    fn escape_js_eval_call(fn_name: &str, args: &[serde_json::Value]) -> String {
        let rendered = args
            .iter()
            .filter_map(|v| serde_json::to_string(v).ok())
            .collect::<Vec<_>>()
            .join(", ");
        format!("if (typeof window.{fn_name} === 'function') {{ window.{fn_name}({rendered}); }}")
    }

    /// A live desktop WebView session communicating over a native `document.title` + `eval()`
    /// bridge (no loopback HTTP server, no `__TAURI__` exposure to remote origins).
    /// Lets the user clear Cloudflare Turnstile once and reuses the verified browser session
    /// across inspect -> download and subsequent chapter fetches on the same origin.
    pub struct WebviewFetchSession {
        provider: WebnovelProvider,
        state: BridgeState,
        window: tauri::WebviewWindow,
        closed: Arc<AtomicBool>,
    }

    impl WebviewFetchSession {
        pub fn provider(&self) -> WebnovelProvider {
            self.provider
        }

        pub fn is_closed(&self) -> bool {
            self.closed.load(Ordering::SeqCst)
        }

        pub fn mark_challenge_detected(&self) {
            self.state.ready.store(false, Ordering::SeqCst);
            let js = escape_js_eval_call("__kyaruWnResetReady", &[]);
            let _ = self.window.eval(&js);
        }

        /// Reads cookies stored in the WebView for the given URL so callers can reuse
        /// session cookies (including `cf_clearance`) when falling back to direct HTTP.
        pub fn extract_cookie_header(&self, url: &str) -> Option<String> {
            let parsed = tauri::Url::parse(url).ok()?;
            let cookies = self.window.cookies_for_url(parsed).ok()?;
            if cookies.is_empty() {
                return None;
            }
            let pairs: Vec<String> = cookies
                .into_iter()
                .map(|c| format!("{}={}", c.name(), c.value()))
                .collect();
            Some(pairs.join("; "))
        }

        pub async fn open(
            app_handle: &tauri::AppHandle,
            provider: WebnovelProvider,
            start_url: &str,
            cancel: &Arc<AtomicBool>,
        ) -> Result<Self, String> {
            let parsed_url = tauri::Url::parse(start_url)
                .map_err(|e| format!("Invalid verification URL: {e}"))?;
            if !is_allowed_webview_url(&parsed_url) {
                let host = parsed_url.host_str().unwrap_or("<none>");
                return Err(format!("Blocked verification host: {host}"));
            }

            let expected_origin = provider.canonical_origin().to_string();
            let token = Uuid::new_v4().simple().to_string();

            let state = BridgeState {
                expected_origin: expected_origin.clone(),
                ready: Arc::new(AtomicBool::new(false)),
                ready_notify: Arc::new(Notify::new()),
                pending: Arc::new(Mutex::new(HashMap::new())),
                assembler: Arc::new(Mutex::new(ChunkAssembler::default())),
            };

            // Only apply the R18 cookie after Cloudflare verification completes and only
            // when not already set, so we never mutate cookies mid-challenge.
            let r18_cookie_js = match provider.r18_cookie_header() {
                Some(cookie_kv) => {
                    let cookie_key = cookie_kv.split('=').next().unwrap_or(cookie_kv);
                    format!(
                        "try {{ if (!document.cookie.includes({cookie_key:?} + '=')) {{ document.cookie = {cookie_kv:?} + '; path=/; max-age=86400; SameSite=Lax'; }} }} catch (_) {{}}"
                    )
                }
                None => String::new(),
            };

            let init_script = format!(
                r#"(function() {{
  // Guard before touching any window property so Turnstile iframes and foreign origins
  // are completely untouched during Cloudflare verification.
  if (window.top !== window.self) return;
  const ORIGIN = {expected_origin:?};
  if (window.location.origin !== ORIGIN) return;
  if (window.__kyaruWebnovelBridgeStarted) return;
  window.__kyaruWebnovelBridgeStarted = true;
  const PREFIX = {TITLE_PREFIX:?};
  const TOKEN = {token:?};
  const CHUNK_LEN = {JS_CHUNK_LEN};
  let r18Applied = false;
  let readyAcked = false;
  let readySeq = 0;
  let sendingTitle = false;
  const pendingAcks = new Map();

  function applyDeferredCookies() {{
    if (r18Applied) return;
    r18Applied = true;
    {r18_cookie_js}
  }}

  function isChallengePage() {{
    const rawTitle = sendingTitle ? '' : (document.title || '');
    const t = rawTitle.toLowerCase();
    if (
      t.includes('just a moment') ||
      t.includes('attention required') ||
      rawTitle.includes('しばらくお待ちください') ||
      rawTitle.includes('しばらくお待ち下さい')
    ) {{
      return true;
    }}
    if (
      document.querySelector(
        '#challenge-running, #cf-please-wait, #challenge-form, #challenge-stage, .cf-error-details'
      )
    ) {{
      return true;
    }}
    // Only treat Turnstile widgets as active interstitials when the page itself has
    // very little content; resolved pages may retain hidden Turnstile iframes.
    if (document.querySelector('.cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) {{
      const textLen = ((document.body && document.body.innerText) || '').trim().length;
      if (textLen < 800) return true;
    }}
    return false;
  }}

  function toBase64Utf8(str) {{
    const bytes = new TextEncoder().encode(str);
    const step = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += step) {{
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }}
    return btoa(binary);
  }}

  function waitForChunkAck(key, timeoutMs) {{
    return new Promise((resolve) => {{
      const timer = setTimeout(() => {{
        pendingAcks.delete(key);
        resolve(false);
      }}, timeoutMs);
      pendingAcks.set(key, () => {{
        clearTimeout(timer);
        pendingAcks.delete(key);
        resolve(true);
      }});
    }});
  }}

  window.__kyaruWnAck = function(id, index) {{
    const resolver = pendingAcks.get(id + ':' + index);
    if (resolver) resolver();
  }};

  window.__kyaruWnReadyAck = function() {{
    readyAcked = true;
  }};

  window.__kyaruWnResetReady = function() {{
    readyAcked = false;
  }};

  // Serialize title-frame writes so concurrent fetches never interleave `document.title`.
  let sendQueue = Promise.resolve();
  function sendResult(id, payloadObj) {{
    sendQueue = sendQueue.then(async () => {{
      const origTitle = document.title;
      sendingTitle = true;
      try {{
        const b64 = toBase64Utf8(JSON.stringify(payloadObj));
        const total = Math.max(1, Math.ceil(b64.length / CHUNK_LEN));
        for (let i = 0; i < total; i++) {{
          const chunk = b64.slice(i * CHUNK_LEN, (i + 1) * CHUNK_LEN);
          const key = id + ':' + i;
          let acked = false;
          for (let attempt = 0; attempt < 10 && !acked; attempt++) {{
            const ackPromise = waitForChunkAck(key, 350);
            document.title = PREFIX + TOKEN + ':B:' + id + ':' + i + ':' + total + ':' + attempt + ':' + chunk;
            acked = await ackPromise;
          }}
          if (!acked) break;
        }}
      }} catch (err) {{
        try {{
          console.warn('[kyaru-webnovel-bridge] Failed to send chunked result:', err);
        }} catch (_) {{}}
      }} finally {{
        sendingTitle = false;
        try {{
          if (!document.title || document.title.startsWith(PREFIX)) {{
            document.title = origTitle;
          }}
        }} catch (_) {{}}
      }}
    }});
    return sendQueue;
  }}

  window.__kyaruWnFetch = function(id, url) {{
    void (async () => {{
      if (typeof url !== 'string' || !url.startsWith(ORIGIN + '/')) {{
        await sendResult(id, {{ ok: false, status: 403, html: '', error: 'Cross-origin fetch blocked' }});
        return;
      }}
      try {{
        const pageRes = await fetch(url, {{ credentials: 'include' }});
        const html = await pageRes.text();
        await sendResult(id, {{ ok: pageRes.ok, status: pageRes.status, html, error: null }});
      }} catch (err) {{
        await sendResult(id, {{ ok: false, status: 0, html: '', error: String(err) }});
      }}
    }})();
  }};

  async function readyLoop() {{
    while (true) {{
      if (readyAcked || sendingTitle || isChallengePage()) {{
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }}
      applyDeferredCookies();
      readySeq += 1;
      const origTitle = document.title;
      sendingTitle = true;
      try {{
        document.title = PREFIX + TOKEN + ':R:' + readySeq;
      }} finally {{
        sendingTitle = false;
      }}
      await new Promise((r) => setTimeout(r, 250));
      if (document.title.startsWith(PREFIX + TOKEN + ':R:')) {{
        try {{ document.title = origTitle; }} catch (_) {{}}
      }}
      await new Promise((r) => setTimeout(r, 950));
    }}
  }}

  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', () => {{ void readyLoop(); }});
  }} else {{
    void readyLoop();
  }}
}})();"#,
            );

            let state_for_title = state.clone();
            let token_for_title = token.clone();

            let label = format!("kyaru-wn-{}", &Uuid::new_v4().simple().to_string()[..10]);
            let window = tauri::WebviewWindowBuilder::new(
                app_handle,
                &label,
                tauri::WebviewUrl::External(parsed_url.clone()),
            )
            // Hyprland-safe title: starts with "Kyaru", never "Library" or "dialog".
            .title("Kyaru — Site Verification")
            .inner_size(960.0, 720.0)
            .resizable(true)
            .initialization_script(&init_script)
            .on_navigation(is_allowed_webview_url)
            .on_document_title_changed(move |win, title| {
                let Some(msg) = parse_title_frame(&title, &token_for_title) else {
                    return;
                };
                match msg {
                    BridgeMessage::Ready => {
                        state_for_title.ready.store(true, Ordering::SeqCst);
                        state_for_title.ready_notify.notify_waiters();
                        let ack_js = escape_js_eval_call("__kyaruWnReadyAck", &[]);
                        let _ = win.eval(&ack_js);
                    }
                    BridgeMessage::Chunk {
                        job_id,
                        index,
                        total,
                        payload,
                    } => {
                        let ack_js = escape_js_eval_call(
                            "__kyaruWnAck",
                            &[
                                serde_json::Value::String(job_id.to_string()),
                                serde_json::Value::Number(index.into()),
                            ],
                        );
                        let _ = win.eval(&ack_js);

                        let completed = state_for_title
                            .assembler
                            .lock()
                            .ok()
                            .and_then(|mut asm| asm.push(job_id, index, total, payload));
                        if let Some(res) = completed {
                            let sender = state_for_title
                                .pending
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(job_id));
                            if let Some(tx) = sender {
                                let _ = tx.send(res);
                            }
                        }
                    }
                }
            })
            .build()
            .map_err(|e| format!("Could not open site verification window: {e}"))?;

            let closed = Arc::new(AtomicBool::new(false));
            let closed_for_event = Arc::clone(&closed);
            window.on_window_event(move |event| {
                if matches!(
                    event,
                    tauri::WindowEvent::Destroyed | tauri::WindowEvent::CloseRequested { .. }
                ) {
                    closed_for_event.store(true, Ordering::SeqCst);
                }
            });

            let session = Self {
                provider,
                state,
                window,
                closed,
            };

            session.wait_until_ready(cancel).await?;
            Ok(session)
        }

        /// Waits until the WebView reports via `document.title` that Cloudflare verification
        /// has cleared.
        pub async fn wait_until_ready(&self, cancel: &Arc<AtomicBool>) -> Result<(), String> {
            let deadline = tokio::time::Instant::now() + VERIFICATION_TIMEOUT;

            while !self.state.ready.load(Ordering::SeqCst) {
                if cancel.load(Ordering::SeqCst) {
                    return Err("Download cancelled.".to_string());
                }
                if self.closed.load(Ordering::SeqCst) {
                    return Err(
                        "Site verification window was closed before verification completed."
                            .to_string(),
                    );
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(
                        "Timed out waiting for site verification to complete. On Linux, WebKitGTK may be blocked by Cloudflare Turnstile for this site."
                            .to_string(),
                    );
                }
                let _ = tokio::time::timeout(
                    Duration::from_millis(350),
                    self.state.ready_notify.notified(),
                )
                .await;
            }
            Ok(())
        }

        pub async fn fetch_text(
            &self,
            url: &str,
            cancel: &Arc<AtomicBool>,
        ) -> Result<String, String> {
            if !url.starts_with(&format!("{}/", self.state.expected_origin)) {
                return Err(format!(
                    "Verification session cannot fetch cross-origin URL: {url}"
                ));
            }
            if self.closed.load(Ordering::SeqCst) {
                return Err("Site verification window was closed.".to_string());
            }

            let job_id = Uuid::new_v4().simple().to_string();
            let (tx, mut rx) = oneshot::channel::<Result<String, String>>();
            {
                let mut pending = self
                    .state
                    .pending
                    .lock()
                    .map_err(|_| "Verification bridge lock poisoned".to_string())?;
                pending.insert(job_id.clone(), tx);
            }

            let js = escape_js_eval_call(
                "__kyaruWnFetch",
                &[
                    serde_json::Value::String(job_id.clone()),
                    serde_json::Value::String(url.to_string()),
                ],
            );
            if let Err(e) = self.window.eval(&js) {
                if let Ok(mut pending) = self.state.pending.lock() {
                    pending.remove(&job_id);
                }
                return Err(format!("Failed to dispatch browser fetch: {e}"));
            }

            let deadline = tokio::time::Instant::now() + SINGLE_FETCH_TIMEOUT;
            loop {
                if cancel.load(Ordering::SeqCst) {
                    if let Ok(mut pending) = self.state.pending.lock() {
                        pending.remove(&job_id);
                    }
                    if let Ok(mut asm) = self.state.assembler.lock() {
                        asm.remove(&job_id);
                    }
                    return Err("Download cancelled.".to_string());
                }
                if self.closed.load(Ordering::SeqCst) {
                    return Err("Site verification window was closed.".to_string());
                }
                match tokio::time::timeout(Duration::from_millis(250), &mut rx).await {
                    Ok(Ok(res)) => return res,
                    Ok(Err(_)) => {
                        return Err("Site verification bridge dropped the request.".to_string())
                    }
                    Err(_) => {
                        if tokio::time::Instant::now() >= deadline {
                            if let Ok(mut pending) = self.state.pending.lock() {
                                pending.remove(&job_id);
                            }
                            if let Ok(mut asm) = self.state.assembler.lock() {
                                asm.remove(&job_id);
                            }
                            return Err(format!("Timed out fetching {url} via verification window."));
                        }
                    }
                }
            }
        }
    }

    impl Drop for WebviewFetchSession {
        fn drop(&mut self) {
            let _ = self.window.close();
        }
    }
}

#[cfg(desktop)]
pub use desktop_impl::WebviewFetchSession;

#[cfg(not(desktop))]
pub struct WebviewFetchSession;

#[cfg(not(desktop))]
impl WebviewFetchSession {
    pub fn provider(&self) -> WebnovelProvider {
        unreachable!("WebviewFetchSession cannot be constructed on non-desktop targets")
    }

    pub fn is_closed(&self) -> bool {
        true
    }

    pub fn mark_challenge_detected(&self) {}

    pub fn extract_cookie_header(&self, _url: &str) -> Option<String> {
        None
    }

    pub async fn wait_until_ready(&self, _cancel: &Arc<AtomicBool>) -> Result<(), String> {
        Err("Interactive browser verification is unavailable on this platform.".to_string())
    }

    pub async fn open(
        _provider: WebnovelProvider,
        _start_url: &str,
        _cancel: &Arc<AtomicBool>,
    ) -> Result<Self, String> {
        Err(
            "This site requires interactive browser verification, which is only available in the Kyaru desktop app."
                .to_string(),
        )
    }

    pub async fn fetch_text(
        &self,
        _url: &str,
        _cancel: &Arc<AtomicBool>,
    ) -> Result<String, String> {
        Err("Interactive browser verification is unavailable on this platform.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::protocol::{parse_title_frame, BridgeMessage, ChunkAssembler, JS_CHUNK_LEN};
    use base64::engine::general_purpose::STANDARD as BASE64_STD;
    use base64::Engine as _;

    #[test]
    fn parses_ready_and_rejects_wrong_token() {
        assert_eq!(parse_title_frame("Normal Page Title", "tok123"), None);
        assert_eq!(parse_title_frame("KYARU_WN:wrong:R:1", "tok123"), None);
        assert_eq!(
            parse_title_frame("KYARU_WN:tok123:R:42", "tok123"),
            Some(BridgeMessage::Ready)
        );
    }

    #[test]
    fn reassembles_chunked_utf8_html_response() {
        let html = "<html><body><h1>第1話 異世界転生</h1>".repeat(400) + "</body></html>";
        let json = serde_json::json!({
            "ok": true,
            "status": 200,
            "html": html,
            "error": null
        })
        .to_string();
        let b64 = BASE64_STD.encode(json.as_bytes());
        let chunks: Vec<&str> = b64
            .as_bytes()
            .chunks(JS_CHUNK_LEN)
            .map(|c| std::str::from_utf8(c).unwrap())
            .collect();
        assert!(chunks.len() >= 2);

        let mut asm = ChunkAssembler::default();
        for (i, chunk) in chunks.iter().enumerate() {
            let frame = format!("KYARU_WN:tok:B:job1:{i}:{}:0:{chunk}", chunks.len());
            let Some(BridgeMessage::Chunk {
                job_id,
                index,
                total,
                payload,
            }) = parse_title_frame(&frame, "tok")
            else {
                panic!("failed to parse chunk frame {i}");
            };
            let out = asm.push(job_id, index, total, payload);
            if i + 1 < chunks.len() {
                assert!(out.is_none());
            } else {
                assert_eq!(out, Some(Ok(html.clone())));
            }
        }
    }

    #[test]
    fn returns_error_payload_from_bridge() {
        let json = serde_json::json!({
            "ok": false,
            "status": 403,
            "html": "",
            "error": "Cross-origin fetch blocked"
        })
        .to_string();
        let b64 = BASE64_STD.encode(json.as_bytes());
        let mut asm = ChunkAssembler::default();
        let out = asm.push("job2", 0, 1, &b64);
        assert_eq!(out, Some(Err("Cross-origin fetch blocked".to_string())));
    }
}
