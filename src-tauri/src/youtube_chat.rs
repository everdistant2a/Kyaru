//! Read-only YouTube Live Chat & VOD Chat Replay client via YouTube InnerTube.
//!
//! Fetches the watch page through Kyaru's SSRF-hardened `remote_fetch` proxy to
//! extract `INNERTUBE_API_KEY` and the initial live-chat / replay continuation
//! token, then polls `get_live_chat` or `get_live_chat_replay` with zero Google
//! API keys or OAuth login required.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::db::error::DbError;
use crate::remote_fetch::{fetch_public_bytes, FetchMethod, MAX_TEXT_BYTES};

const DEFAULT_CLIENT_VERSION: &str = "2.20260101.00.00";
const YOUTUBE_USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const MIN_POLL_TIMEOUT_MS: u64 = 1_500;
const MAX_POLL_TIMEOUT_MS: u64 = 15_000;
const DEFAULT_POLL_TIMEOUT_MS: u64 = 4_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum YoutubeChatRun {
    Text {
        text: String,
    },
    Emoji {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        image_url: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeChatMessage {
    pub id: String,
    pub author_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_photo_url: Option<String>,
    #[serde(default)]
    pub is_owner: bool,
    #[serde(default)]
    pub is_moderator: bool,
    #[serde(default)]
    pub is_member: bool,
    pub runs: Vec<YoutubeChatRun>,
    pub plain_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superchat_amount: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_usec: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_offset_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeChatSession {
    pub video_id: String,
    pub api_key: String,
    pub client_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visitor_data: Option<String>,
    pub is_replay: bool,
    pub continuation: Option<String>,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollYoutubeChatInput {
    pub api_key: String,
    pub client_version: String,
    pub continuation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visitor_data: Option<String>,
    #[serde(default)]
    pub is_replay: bool,
    #[serde(default)]
    pub player_offset_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PollYoutubeChatResult {
    pub messages: Vec<YoutubeChatMessage>,
    pub next_continuation: Option<String>,
    pub timeout_ms: u64,
    pub is_replay: bool,
    pub ended: bool,
}

/// Extracts an 11-character YouTube video ID from standard watch, short, live,
/// embed, or raw-ID inputs.
pub fn extract_youtube_video_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() == 11
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Some(trimmed.to_string());
    }

    let parsed = Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "youtu.be" {
        let seg = parsed.path_segments()?.find(|s| !s.is_empty())?;
        return validate_video_id(seg);
    }
    if host == "youtube.com" || host.ends_with(".youtube.com") {
        if let Some((_, v)) = parsed.query_pairs().find(|(k, _)| k == "v") {
            return validate_video_id(&v);
        }
        let segs: Vec<&str> = parsed
            .path_segments()
            .map(|it| it.filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        if segs.len() >= 2
            && matches!(segs[0], "live" | "shorts" | "embed" | "v")
        {
            return validate_video_id(segs[1]);
        }
    }
    None
}

fn validate_video_id(candidate: &str) -> Option<String> {
    let c = candidate.trim();
    if c.len() == 11
        && c.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(c.to_string())
    } else {
        None
    }
}

fn extract_quoted_json_field(html: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = html.find(&needle)? + needle.len();
    let rest = &html[start..];
    let end = rest.find('"')?;
    let val = rest[..end].trim();
    if val.is_empty() {
        None
    } else {
        Some(val.to_string())
    }
}

fn extract_yt_initial_data(html: &str) -> Option<Value> {
    const MARKERS: &[&str] = &[
        "var ytInitialData = ",
        "window[\"ytInitialData\"] = ",
        "ytInitialData = ",
    ];
    for marker in MARKERS {
        if let Some(pos) = html.find(marker) {
            let after = &html[pos + marker.len()..];
            let trimmed = after.trim_start();
            if !trimmed.starts_with('{') {
                continue;
            }
            if let Some(json_slice) = extract_balanced_json_object(trimmed) {
                if let Ok(val) = serde_json::from_str::<Value>(json_slice) {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn extract_balanced_json_object(s: &str) -> Option<&str> {
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(&s[..=idx]);
                }
            }
            _ => {}
        }
    }
    None
}

fn normalize_web_client_version(raw: Option<String>) -> String {
    match raw {
        Some(v) if v.trim().starts_with("2.") => v.trim().to_string(),
        _ => DEFAULT_CLIENT_VERSION.to_string(),
    }
}

/// Parses `INNERTUBE_API_KEY`, `INNERTUBE_CLIENT_VERSION`, `VISITOR_DATA`, and
/// initial live-chat or replay continuation token from a YouTube watch page HTML document.
pub fn parse_watch_page_chat_session(video_id: &str, html: &str) -> YoutubeChatSession {
    let api_key = extract_quoted_json_field(html, "INNERTUBE_API_KEY").unwrap_or_default();
    let client_version =
        normalize_web_client_version(extract_quoted_json_field(html, "INNERTUBE_CLIENT_VERSION"));
    let visitor_data = extract_quoted_json_field(html, "VISITOR_DATA")
        .or_else(|| extract_quoted_json_field(html, "visitorData"));

    if api_key.is_empty() {
        return YoutubeChatSession {
            video_id: video_id.to_string(),
            api_key,
            client_version,
            visitor_data,
            is_replay: false,
            continuation: None,
            available: false,
            unavailable_reason: Some(
                "Could not locate YouTube InnerTube API key on watch page.".to_string(),
            ),
        };
    }

    let Some(initial_data) = extract_yt_initial_data(html) else {
        return YoutubeChatSession {
            video_id: video_id.to_string(),
            api_key,
            client_version,
            visitor_data,
            is_replay: false,
            continuation: None,
            available: false,
            unavailable_reason: Some(
                "No chat metadata found on this YouTube page.".to_string(),
            ),
        };
    };

    let live_chat_renderer = initial_data
        .pointer("/contents/twoColumnWatchNextResults/conversationBar/liveChatRenderer")
        .or_else(|| find_key_recursive(&initial_data, "liveChatRenderer"));

    let Some(renderer) = live_chat_renderer else {
        return YoutubeChatSession {
            video_id: video_id.to_string(),
            api_key,
            client_version,
            visitor_data,
            is_replay: false,
            continuation: None,
            available: false,
            unavailable_reason: Some(
                "Live chat and chat replay are not available for this video.".to_string(),
            ),
        };
    };

    let has_replay_continuation = renderer
        .get("continuations")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter()
                .any(|c| c.get("liveChatReplayContinuationData").is_some())
        });
    let is_replay = renderer
        .get("isReplay")
        .and_then(Value::as_bool)
        .unwrap_or(has_replay_continuation)
        || has_replay_continuation;

    // Prefer `liveChatRenderer.continuations[0]` (reload/replay token) which is
    // accepted by `get_live_chat` / `get_live_chat_replay`; `subMenuItems[1]`
    // from the initial watch page is rejected by InnerTube with HTTP 400.
    let continuation = extract_initial_continuation(renderer);
    let available = continuation.is_some();

    YoutubeChatSession {
        video_id: video_id.to_string(),
        api_key,
        client_version,
        visitor_data,
        is_replay,
        continuation,
        available,
        unavailable_reason: if available {
            None
        } else {
            Some("Live chat continuation token was not present.".to_string())
        },
    }
}

fn find_key_recursive<'a>(value: &'a Value, target: &str) -> Option<&'a Value> {
    match value {
        Value::Object(map) => {
            if let Some(found) = map.get(target) {
                return Some(found);
            }
            for v in map.values() {
                if let Some(found) = find_key_recursive(v, target) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(found) = find_key_recursive(item, target) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn extract_initial_continuation(renderer: &Value) -> Option<String> {
    // 1. Prefer `liveChatRenderer.continuations` first: InnerTube's `get_live_chat`
    // accepts `continuations[0].reloadContinuationData.continuation` (200 OK),
    // whereas `subMenuItems[1]` from the initial watch page can return 400 INVALID_ARGUMENT.
    if let Some(conts) = renderer.get("continuations").and_then(Value::as_array) {
        for c in conts {
            if let Some(token) = c
                .pointer("/reloadContinuationData/continuation")
                .or_else(|| c.pointer("/invalidationContinuationData/continuation"))
                .or_else(|| c.pointer("/timedContinuationData/continuation"))
                .or_else(|| c.pointer("/liveChatReplayContinuationData/continuation"))
                .and_then(Value::as_str)
                .filter(|t| !t.trim().is_empty())
            {
                return Some(token.to_string());
            }
        }
    }

    // 2. Fall back to header viewSelector subMenuItems (prefer index 0, then later items).
    if let Some(items) = renderer
        .pointer("/header/liveChatHeaderRenderer/viewSelector/sortFilterSubMenuRenderer/subMenuItems")
        .and_then(Value::as_array)
    {
        fn extract_item_token(item: &Value) -> Option<&str> {
            item.pointer("/continuation/reloadContinuationData/continuation")
                .or_else(|| {
                    item.pointer("/continuation/liveChatReplayContinuationData/continuation")
                })
                .and_then(Value::as_str)
        }
        let fallback = items
            .first()
            .and_then(extract_item_token)
            .or_else(|| items.iter().skip(1).find_map(extract_item_token));
        if let Some(token) = fallback.filter(|t| !t.trim().is_empty()) {
            return Some(token.to_string());
        }
    }
    None
}

fn normalize_emote_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("//") {
        Some(format!("https:{trimmed}"))
    } else if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn parse_runs(runs_val: Option<&Value>) -> (Vec<YoutubeChatRun>, String) {
    let mut runs = Vec::new();
    let mut plain = String::new();
    let Some(arr) = runs_val.and_then(Value::as_array) else {
        return (runs, plain);
    };

    for item in arr {
        if let Some(text) = item.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                plain.push_str(text);
                runs.push(YoutubeChatRun::Text {
                    text: text.to_string(),
                });
            }
            continue;
        }
        if let Some(emoji) = item.get("emoji") {
            let is_custom = emoji.get("isCustomEmoji").and_then(Value::as_bool);
            let emoji_id = emoji.get("emojiId").and_then(Value::as_str).map(str::trim);
            // Render standard Unicode emojis natively as text instead of fetching external PNGs.
            if is_custom == Some(false) {
                if let Some(glyph) = emoji_id.filter(|s| !s.is_empty()) {
                    plain.push_str(glyph);
                    runs.push(YoutubeChatRun::Text {
                        text: glyph.to_string(),
                    });
                    continue;
                }
            }
            let label = emoji
                .get("shortcuts")
                .and_then(Value::as_array)
                .and_then(|s| s.first())
                .and_then(Value::as_str)
                .or(emoji_id)
                .or_else(|| {
                    emoji
                        .pointer("/image/accessibility/accessibilityData/label")
                        .and_then(Value::as_str)
                })
                .unwrap_or("")
                .to_string();
            let image_url = emoji
                .pointer("/image/thumbnails")
                .and_then(Value::as_array)
                .and_then(|thumbs| {
                    thumbs
                        .last()
                        .and_then(|t| t.get("url"))
                        .and_then(Value::as_str)
                        .and_then(normalize_emote_url)
                        .or_else(|| {
                            thumbs
                                .first()
                                .and_then(|t| t.get("url"))
                                .and_then(Value::as_str)
                                .and_then(normalize_emote_url)
                        })
                });
            if !label.is_empty() || image_url.is_some() {
                if !label.is_empty() && !label.starts_with(':') {
                    plain.push_str(&label);
                }
                runs.push(YoutubeChatRun::Emoji { label, image_url });
            }
        }
    }

    (runs, plain.trim().to_string())
}

fn parse_author_badges(badges: Option<&Value>) -> (bool, bool, bool) {
    let mut is_owner = false;
    let mut is_moderator = false;
    let mut is_member = false;
    let Some(arr) = badges.and_then(Value::as_array) else {
        return (false, false, false);
    };
    for badge in arr {
        let Some(r) = badge.get("liveChatAuthorBadgeRenderer") else {
            continue;
        };
        if let Some(icon_type) = r.pointer("/icon/iconType").and_then(Value::as_str) {
            match icon_type {
                "OWNER" => is_owner = true,
                "MODERATOR" => is_moderator = true,
                _ => {}
            }
        }
        if r.get("customThumbnail").is_some() {
            is_member = true;
        } else if let Some(tip) = r.get("tooltip").and_then(Value::as_str) {
            let lower = tip.to_ascii_lowercase();
            if lower.contains("member") || tip.contains("メンバー") {
                is_member = true;
            } else if lower.contains("moderator") || tip.contains("モデレーター") {
                is_moderator = true;
            } else if lower.contains("owner") || tip.contains("所有者") {
                is_owner = true;
            }
        }
    }
    (is_owner, is_moderator, is_member)
}

fn parse_chat_item_renderer(
    item: &Value,
    video_offset_ms: Option<i64>,
) -> Option<YoutubeChatMessage> {
    let (renderer, superchat_amount, is_membership) =
        if let Some(r) = item.get("liveChatTextMessageRenderer") {
            (r, None, false)
        } else if let Some(r) = item.get("liveChatPaidMessageRenderer") {
            let amt = r
                .pointer("/purchaseAmountText/simpleText")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            (r, amt, false)
        } else {
            let r = item.get("liveChatMembershipItemRenderer")?;
            (r, None, true)
        };

    let id = renderer
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_string();
    let author_name = renderer
        .pointer("/authorName/simpleText")
        .and_then(Value::as_str)
        .unwrap_or("Viewer")
        .to_string();
    let author_photo_url = renderer
        .pointer("/authorPhoto/thumbnails")
        .and_then(Value::as_array)
        .and_then(|t| t.first())
        .and_then(|t| t.get("url"))
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let (is_owner, is_moderator, mut is_member) =
        parse_author_badges(renderer.get("authorBadges"));
    if is_membership {
        is_member = true;
    }

    let (mut runs, mut plain_text) = parse_runs(renderer.pointer("/message/runs"));
    if runs.is_empty() && is_membership {
        let (h_runs, h_plain) = parse_runs(renderer.pointer("/headerSubtext/runs"));
        runs = h_runs;
        plain_text = h_plain;
    }
    if runs.is_empty() && superchat_amount.is_none() {
        return None;
    }

    let timestamp_text = renderer
        .pointer("/timestampText/simpleText")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let timestamp_usec = renderer
        .get("timestampUsec")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<i64>().ok());

    Some(YoutubeChatMessage {
        id,
        author_name,
        author_photo_url,
        is_owner,
        is_moderator,
        is_member,
        runs,
        plain_text,
        superchat_amount,
        timestamp_text,
        timestamp_usec,
        video_offset_ms,
    })
}

/// Parses an InnerTube `get_live_chat` or `get_live_chat_replay` JSON response.
pub fn parse_poll_chat_response(body: &Value, is_replay: bool) -> PollYoutubeChatResult {
    let cont_obj = body.pointer("/continuationContents/liveChatContinuation");
    let mut messages = Vec::new();

    if let Some(actions) = cont_obj
        .and_then(|c| c.get("actions"))
        .and_then(Value::as_array)
    {
        for action in actions {
            if let Some(replay_action) = action.get("replayChatItemAction") {
                let offset_ms = replay_action
                    .get("videoOffsetTimeMsec")
                    .and_then(Value::as_str)
                    .and_then(|s| s.parse::<i64>().ok());
                if let Some(sub_actions) = replay_action
                    .get("actions")
                    .and_then(Value::as_array)
                {
                    for sub in sub_actions {
                        if let Some(item) = sub.pointer("/addChatItemAction/item") {
                            if let Some(msg) = parse_chat_item_renderer(item, offset_ms) {
                                messages.push(msg);
                            }
                        }
                    }
                }
            } else if let Some(item) = action.pointer("/addChatItemAction/item") {
                if let Some(msg) = parse_chat_item_renderer(item, None) {
                    messages.push(msg);
                }
            }
        }
    }

    let mut next_continuation: Option<String> = None;
    let mut timeout_ms = DEFAULT_POLL_TIMEOUT_MS;

    if let Some(conts) = cont_obj
        .and_then(|c| c.get("continuations"))
        .and_then(Value::as_array)
    {
        let mut fallback_seek: Option<(String, Option<u64>)> = None;
        for c in conts {
            let sequential = c
                .get("invalidationContinuationData")
                .or_else(|| c.get("timedContinuationData"))
                .or_else(|| c.get("liveChatReplayContinuationData"))
                .or_else(|| c.get("reloadContinuationData"));
            if let Some(d) = sequential {
                if let Some(tok) = d
                    .get("continuation")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    next_continuation = Some(tok.to_string());
                    if let Some(ms) = d
                        .get("timeoutMs")
                        .or_else(|| d.get("timeUntilLastMessageMsec"))
                        .and_then(Value::as_u64)
                    {
                        timeout_ms = ms.clamp(MIN_POLL_TIMEOUT_MS, MAX_POLL_TIMEOUT_MS);
                    }
                    break;
                }
            }
            if fallback_seek.is_none() {
                if let Some(d) = c.get("playerSeekContinuationData") {
                    if let Some(tok) = d
                        .get("continuation")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    {
                        let ms = d
                            .get("timeoutMs")
                            .or_else(|| d.get("timeUntilLastMessageMsec"))
                            .and_then(Value::as_u64);
                        fallback_seek = Some((tok.to_string(), ms));
                    }
                }
            }
        }
        if next_continuation.is_none() {
            if let Some((tok, ms)) = fallback_seek {
                next_continuation = Some(tok);
                if let Some(v) = ms {
                    timeout_ms = v.clamp(MIN_POLL_TIMEOUT_MS, MAX_POLL_TIMEOUT_MS);
                }
            }
        }
    }

    let ended = next_continuation.is_none();
    PollYoutubeChatResult {
        messages,
        next_continuation,
        timeout_ms,
        is_replay,
        ended,
    }
}

/// Initializes a YouTube live chat or VOD chat replay session for a video URL or ID.
pub async fn init_youtube_chat(raw_url_or_id: &str) -> Result<YoutubeChatSession, DbError> {
    let video_id = extract_youtube_video_id(raw_url_or_id).ok_or_else(|| {
        DbError::Validation("Could not extract a valid YouTube video ID".to_string())
    })?;
    let watch_url = format!("https://www.youtube.com/watch?v={video_id}&hl=ja");
    let mut headers = HashMap::new();
    headers.insert("User-Agent".to_string(), YOUTUBE_USER_AGENT.to_string());
    headers.insert(
        "Accept-Language".to_string(),
        "ja,en-US;q=0.9,en;q=0.8".to_string(),
    );
    let bytes = fetch_public_bytes(
        &watch_url,
        FetchMethod::Get,
        None,
        Some(headers),
        MAX_TEXT_BYTES,
    )
    .await
    .map_err(|e| DbError::Validation(format!("Failed to load YouTube watch page: {e}")))?;

    let html = String::from_utf8_lossy(&bytes);
    Ok(parse_watch_page_chat_session(&video_id, &html))
}

fn build_poll_payload(
    client_version: &str,
    continuation: &str,
    visitor_data: Option<&str>,
    include_player_offset_ms: Option<i64>,
) -> Value {
    let mut client = serde_json::json!({
        "clientName": "WEB",
        "clientVersion": client_version,
        "hl": "ja",
        "gl": "JP"
    });
    if let Some(vd) = visitor_data.map(str::trim).filter(|s| !s.is_empty()) {
        client["visitorData"] = Value::String(vd.to_string());
    }

    let mut payload = serde_json::json!({
        "context": {
            "client": client
        },
        "continuation": continuation
    });

    if let Some(offset_ms) = include_player_offset_ms.filter(|&ms| ms >= 0) {
        payload["currentPlayerState"] = serde_json::json!({
            "playerOffsetMs": offset_ms.to_string()
        });
    }

    payload
}

fn is_invalid_argument_error(err_text: &str) -> bool {
    err_text.contains("HTTP 400") || err_text.contains("INVALID_ARGUMENT")
}

/// Polls the next batch of live chat or VOD replay messages from YouTube InnerTube.
pub async fn poll_youtube_chat(
    input: PollYoutubeChatInput,
) -> Result<PollYoutubeChatResult, DbError> {
    let api_key = input.api_key.trim();
    let continuation = input.continuation.trim();
    if api_key.is_empty() || continuation.is_empty() {
        return Err(DbError::Validation(
            "apiKey and continuation are required to poll YouTube chat".to_string(),
        ));
    }
    if !api_key
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(DbError::Validation(
            "Invalid YouTube InnerTube API key".to_string(),
        ));
    }

    let client_version = normalize_web_client_version(
        (!input.client_version.trim().is_empty()).then(|| input.client_version.trim().to_string()),
    );
    let visitor_data = input
        .visitor_data
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut headers = HashMap::new();
    headers.insert("User-Agent".to_string(), YOUTUBE_USER_AGENT.to_string());
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    headers.insert("Origin".to_string(), "https://www.youtube.com".to_string());
    headers.insert("Referer".to_string(), "https://www.youtube.com/".to_string());
    headers.insert(
        "Accept-Language".to_string(),
        "ja,en-US;q=0.9,en;q=0.8".to_string(),
    );
    headers.insert("X-YouTube-Client-Name".to_string(), "1".to_string());
    headers.insert(
        "X-YouTube-Client-Version".to_string(),
        client_version.clone(),
    );
    if let Some(vd) = visitor_data {
        headers.insert("X-Goog-Visitor-Id".to_string(), vd.to_string());
    }

    // Build ordered fallback attempts so HTTP 400 INVALID_ARGUMENT caused by
    // `currentPlayerState.playerOffsetMs` on reload tokens or live/replay endpoint
    // mismatches recovers automatically.
    let mut attempts: Vec<(bool, Option<i64>)> = Vec::new();
    let initial_offset = if input.is_replay {
        input.player_offset_ms.filter(|&ms| ms >= 0)
    } else {
        None
    };
    attempts.push((input.is_replay, initial_offset));
    if input.is_replay && initial_offset.is_some() {
        attempts.push((true, None));
    }
    attempts.push((!input.is_replay, None));

    let mut last_err: Option<String> = None;
    for (attempt_is_replay, attempt_offset) in attempts {
        let endpoint = if attempt_is_replay {
            "get_live_chat_replay"
        } else {
            "get_live_chat"
        };
        let url = format!("https://www.youtube.com/youtubei/v1/live_chat/{endpoint}?key={api_key}");
        let payload = build_poll_payload(
            &client_version,
            continuation,
            visitor_data,
            attempt_offset,
        );

        match fetch_public_bytes(
            &url,
            FetchMethod::Post,
            Some(payload.to_string()),
            Some(headers.clone()),
            MAX_TEXT_BYTES,
        )
        .await
        {
            Ok(bytes) => {
                let val: Value = serde_json::from_slice(&bytes)
                    .map_err(|e| DbError::Validation(format!("Invalid YouTube chat JSON: {e}")))?;
                return Ok(parse_poll_chat_response(&val, attempt_is_replay));
            }
            Err(e) => {
                let msg = e.to_string();
                let retryable = is_invalid_argument_error(&msg);
                last_err = Some(msg);
                if !retryable {
                    break;
                }
            }
        }
    }

    Err(DbError::Validation(format!(
        "YouTube chat poll failed: {}",
        last_err.unwrap_or_else(|| "Unknown error".to_string())
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_video_id_from_all_youtube_url_shapes() {
        assert_eq!(
            extract_youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".to_string())
        );
        assert_eq!(
            extract_youtube_video_id("https://youtu.be/dQw4w9WgXcQ?t=42"),
            Some("dQw4w9WgXcQ".to_string())
        );
        assert_eq!(
            extract_youtube_video_id("https://www.youtube.com/live/abc123XYZ_-?si=foo"),
            Some("abc123XYZ_-".to_string())
        );
        assert_eq!(
            extract_youtube_video_id("dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".to_string())
        );
        assert_eq!(extract_youtube_video_id("https://example.com/video.mp4"), None);
    }

    #[test]
    fn parses_watch_page_for_live_and_replay_chat_sessions() {
        let html = r#"
            <script>ytcfg.set({"INNERTUBE_API_KEY":"AIzaSyTestKey123","INNERTUBE_CLIENT_VERSION":"2.20260101.00.00","VISITOR_DATA":"CgtTESTVISITOR"});</script>
            <script>var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"isReplay":true,"continuations":[{"reloadContinuationData":{"continuation":"CONT_DEFAULT"}}],"header":{"liveChatHeaderRenderer":{"viewSelector":{"sortFilterSubMenuRenderer":{"subMenuItems":[{"continuation":{"reloadContinuationData":{"continuation":"CONT_TOP"}}},{"continuation":{"reloadContinuationData":{"continuation":"CONT_ALL"}}}]}}}}}}}}};</script>
        "#;
        let session = parse_watch_page_chat_session("dQw4w9WgXcQ", html);
        assert!(session.available);
        assert!(session.is_replay);
        assert_eq!(session.api_key, "AIzaSyTestKey123");
        assert_eq!(session.visitor_data.as_deref(), Some("CgtTESTVISITOR"));
        // `continuations[0]` must take precedence over `subMenuItems[1]` which
        // InnerTube rejects with HTTP 400 INVALID_ARGUMENT on initial polls.
        assert_eq!(session.continuation.as_deref(), Some("CONT_DEFAULT"));

        // Falls back to subMenuItems[0] when `continuations` is absent.
        let fallback_html = r#"
            <script>ytcfg.set({"INNERTUBE_API_KEY":"AIzaSyTestKey123","INNERTUBE_CLIENT_VERSION":"2.20260101.00.00"});</script>
            <script>var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"header":{"liveChatHeaderRenderer":{"viewSelector":{"sortFilterSubMenuRenderer":{"subMenuItems":[{"continuation":{"reloadContinuationData":{"continuation":"CONT_TOP"}}},{"continuation":{"reloadContinuationData":{"continuation":"CONT_ALL"}}}]}}}}}}}}};</script>
        "#;
        let fallback_session = parse_watch_page_chat_session("dQw4w9WgXcQ", fallback_html);
        assert_eq!(fallback_session.continuation.as_deref(), Some("CONT_TOP"));
        assert_eq!(fallback_session.visitor_data, None);
    }

    #[test]
    fn parses_live_and_replay_chat_messages_including_superchat_and_emoji() {
        let json = serde_json::json!({
            "continuationContents": {
                "liveChatContinuation": {
                    "continuations": [
                        {
                            "timedContinuationData": {
                                "continuation": "NEXT_CONT_1",
                                "timeoutMs": 3200
                            }
                        }
                    ],
                    "actions": [
                        {
                            "replayChatItemAction": {
                                "videoOffsetTimeMsec": "12500",
                                "actions": [
                                    {
                                        "addChatItemAction": {
                                            "item": {
                                                "liveChatTextMessageRenderer": {
                                                    "id": "msg-1",
                                                    "authorName": { "simpleText": "たろう" },
                                                    "authorBadges": [
                                                        { "liveChatAuthorBadgeRenderer": { "icon": { "iconType": "MODERATOR" } } }
                                                    ],
                                                    "timestampText": { "simpleText": "0:12" },
                                                    "timestampUsec": "1700000012500000",
                                                    "message": {
                                                        "runs": [
                                                            { "text": "初見です！" },
                                                            { "emoji": { "shortcuts": [":heart:"], "image": { "thumbnails": [{ "url": "https://yt3.ggpht.com/heart.png" }] } } }
                                                        ]
                                                    }
                                                }
                                            }
                                        }
                                    }
                                ]
                            }
                        },
                        {
                            "addChatItemAction": {
                                "item": {
                                    "liveChatPaidMessageRenderer": {
                                        "id": "msg-2",
                                        "authorName": { "simpleText": "ゆい" },
                                        "purchaseAmountText": { "simpleText": "¥500" },
                                        "message": {
                                            "runs": [{ "text": "配信お疲れ様！" }]
                                        }
                                    }
                                }
                            }
                        }
                    ]
                }
            }
        });

        let res = parse_poll_chat_response(&json, true);
        assert!(!res.ended);
        assert_eq!(res.next_continuation.as_deref(), Some("NEXT_CONT_1"));
        assert_eq!(res.timeout_ms, 3200);
        assert_eq!(res.messages.len(), 2);

        let m1 = &res.messages[0];
        assert_eq!(m1.id, "msg-1");
        assert!(m1.is_moderator);
        assert_eq!(m1.video_offset_ms, Some(12_500));
        assert_eq!(m1.plain_text, "初見です！");
        assert_eq!(m1.runs.len(), 2);

        let m2 = &res.messages[1];
        assert_eq!(m2.superchat_amount.as_deref(), Some("¥500"));
        assert_eq!(m2.plain_text, "配信お疲れ様！");
    }

    #[test]
    fn normalizes_client_version_and_prefers_sequential_replay_continuation() {
        assert_eq!(
            normalize_web_client_version(Some("1.20240101.00.00".to_string())),
            DEFAULT_CLIENT_VERSION
        );
        assert_eq!(
            normalize_web_client_version(Some("2.20261228.01.00".to_string())),
            "2.20261228.01.00"
        );

        let no_offset = build_poll_payload("2.20261228.01.00", "CONT_1", None, None);
        assert!(no_offset.get("currentPlayerState").is_none());
        assert!(no_offset.pointer("/context/client/visitorData").is_none());
        let with_offset = build_poll_payload(
            "2.20261228.01.00",
            "CONT_1",
            Some("CgtVISITOR"),
            Some(12_345),
        );
        assert_eq!(
            with_offset
                .pointer("/context/client/visitorData")
                .and_then(Value::as_str),
            Some("CgtVISITOR")
        );
        assert_eq!(
            with_offset
                .pointer("/currentPlayerState/playerOffsetMs")
                .and_then(Value::as_str),
            Some("12345")
        );

        let json = serde_json::json!({
            "continuationContents": {
                "liveChatContinuation": {
                    "continuations": [
                        { "playerSeekContinuationData": { "continuation": "SEEK_ONLY" } },
                        { "liveChatReplayContinuationData": { "continuation": "SEQ_REPLAY", "timeUntilLastMessageMsec": 2500 } }
                    ],
                    "actions": []
                }
            }
        });
        let res = parse_poll_chat_response(&json, true);
        assert_eq!(res.next_continuation.as_deref(), Some("SEQ_REPLAY"));
        assert_eq!(res.timeout_ms, 2500);
    }

    #[test]
    fn normalizes_emote_urls_and_renders_standard_unicode_emoji_natively() {
        let runs = serde_json::json!([
            {
                "emoji": {
                    "emojiId": "🔥",
                    "isCustomEmoji": false,
                    "image": { "thumbnails": [{ "url": "https://fonts.gstatic.com/fire.png" }] }
                }
            },
            {
                "emoji": {
                    "shortcuts": [":kyaru:"],
                    "isCustomEmoji": true,
                    "image": { "thumbnails": [{ "url": "//yt3.ggpht.com/kyaru.png" }] }
                }
            }
        ]);
        let (parsed, plain) = parse_runs(Some(&runs));
        assert_eq!(plain, "🔥");
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed[0],
            YoutubeChatRun::Text {
                text: "🔥".to_string()
            }
        );
        assert_eq!(
            parsed[1],
            YoutubeChatRun::Emoji {
                label: ":kyaru:".to_string(),
                image_url: Some("https://yt3.ggpht.com/kyaru.png".to_string())
            }
        );
    }
}
