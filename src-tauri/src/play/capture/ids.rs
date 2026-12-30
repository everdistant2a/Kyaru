//! Canonical capture source ID codec and session environment detection.
//!
//! Source IDs are session-scoped opaque strings with structured prefixes:
//! - `wayland:window:<encoded_handle>:<pid_or_0>`
//! - `wayland:display:<encoded_handle>`
//! - `portal:window:<node_id>`
//! - `portal:display:<node_id>`
//! - `x11:window:<xid_hex>:<pid_or_0>`
//! - `x11:display:<encoded_name>`
//! - `windows:window:<hwnd_hex>:<pid_or_0>`
//! - `windows:display:<hmon_hex>`

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapturePlatform {
    Wayland,
    Portal,
    X11,
    Windows,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureSourceKind {
    Window,
    Display,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ParsedSourceId {
    pub platform: CapturePlatform,
    pub kind: CaptureSourceKind,
    pub handle: String,
    pub pid: Option<u32>,
}

/// Encodes an arbitrary compositor handle so it never contains `:` and is never
/// empty, preserving simple ASCII identifiers verbatim when safe.
pub fn encode_handle(raw: &str) -> String {
    let safe_plain = !raw.is_empty()
        && !raw.starts_with('x')
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'{' | b'}'));
    if safe_plain {
        return raw.to_string();
    }
    format!("x{}", hex::encode(raw.as_bytes()))
}

/// Reverses [`encode_handle`].
pub fn decode_handle(encoded: &str) -> Option<String> {
    if let Some(hex_part) = encoded.strip_prefix('x') {
        let bytes = hex::decode(hex_part).ok()?;
        String::from_utf8(bytes).ok()
    } else if !encoded.is_empty() {
        Some(encoded.to_string())
    } else {
        None
    }
}

pub fn format_source_id(
    platform: CapturePlatform,
    kind: CaptureSourceKind,
    raw_handle: &str,
    pid: Option<u32>,
) -> String {
    let plat = match platform {
        CapturePlatform::Wayland => "wayland",
        CapturePlatform::Portal => "portal",
        CapturePlatform::X11 => "x11",
        CapturePlatform::Windows => "windows",
    };
    let kind_str = match kind {
        CaptureSourceKind::Window => "window",
        CaptureSourceKind::Display => "display",
    };
    let handle = match platform {
        CapturePlatform::Wayland | CapturePlatform::X11 if kind == CaptureSourceKind::Display => {
            encode_handle(raw_handle)
        }
        CapturePlatform::Wayland => encode_handle(raw_handle),
        _ => raw_handle.to_string(),
    };
    match (kind, pid) {
        (CaptureSourceKind::Window, Some(p)) if platform != CapturePlatform::Portal => {
            format!("{plat}:{kind_str}:{handle}:{p}")
        }
        (CaptureSourceKind::Window, None) if platform != CapturePlatform::Portal => {
            format!("{plat}:{kind_str}:{handle}:0")
        }
        _ => format!("{plat}:{kind_str}:{handle}"),
    }
}

pub fn parse_source_id(id: &str) -> Option<ParsedSourceId> {
    let mut parts = id.split(':');
    let platform = match parts.next()? {
        "wayland" => CapturePlatform::Wayland,
        "portal" => CapturePlatform::Portal,
        "x11" => CapturePlatform::X11,
        "windows" => CapturePlatform::Windows,
        _ => return None,
    };
    let kind = match parts.next()? {
        "window" => CaptureSourceKind::Window,
        "display" => CaptureSourceKind::Display,
        _ => return None,
    };
    let raw_handle = parts.next()?;
    if raw_handle.is_empty() {
        return None;
    }
    let handle = match platform {
        CapturePlatform::Wayland => decode_handle(raw_handle)?,
        CapturePlatform::X11 if kind == CaptureSourceKind::Display => decode_handle(raw_handle)?,
        _ => raw_handle.to_string(),
    };
    let pid = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0);
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSourceId {
        platform,
        kind,
        handle,
        pid,
    })
}

/// Determines whether the current Linux desktop session should use Wayland
/// capture backends rather than X11.
///
/// Explicit `GDK_BACKEND=x11` forces X11/XWayland. Otherwise `XDG_SESSION_TYPE`
/// wins (`wayland` vs `x11`), falling back to whether `WAYLAND_DISPLAY` is set.
pub fn is_wayland_session(
    session_type: Option<&str>,
    wayland_display: Option<&str>,
    gdk_backend: Option<&str>,
) -> bool {
    if gdk_backend.is_some_and(|b| b.trim().eq_ignore_ascii_case("x11")) {
        return false;
    }
    match session_type
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("wayland") => true,
        Some("x11") => false,
        _ => wayland_display.is_some_and(|s| !s.trim().is_empty()),
    }
}

pub fn wayland_session_now() -> bool {
    is_wayland_session(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
        std::env::var("GDK_BACKEND").ok().as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_decodes_handles_with_colons_and_unicode() {
        for raw in ["abc", "a:b", "", "x12", "0x55a1:1", "{1c2f-aa}", "日本語"] {
            let enc = encode_handle(raw);
            assert!(!enc.is_empty() && !enc.contains(':'));
            assert_eq!(decode_handle(&enc).as_deref(), Some(raw));
        }
        assert_eq!(encode_handle("DP-1"), "DP-1");
    }

    #[test]
    fn round_trips_structured_source_ids() {
        let wid = format_source_id(
            CapturePlatform::Wayland,
            CaptureSourceKind::Window,
            "0x55ab:1",
            Some(4242),
        );
        let parsed = parse_source_id(&wid).expect("parse wayland window");
        assert_eq!(parsed.platform, CapturePlatform::Wayland);
        assert_eq!(parsed.kind, CaptureSourceKind::Window);
        assert_eq!(parsed.handle, "0x55ab:1");
        assert_eq!(parsed.pid, Some(4242));

        let pid_portal = format_source_id(
            CapturePlatform::Portal,
            CaptureSourceKind::Display,
            "87",
            None,
        );
        assert_eq!(pid_portal, "portal:display:87");
        let parsed_portal = parse_source_id(&pid_portal).expect("parse portal");
        assert_eq!(parsed_portal.handle, "87");
        assert_eq!(parsed_portal.pid, None);
    }

    #[test]
    fn detects_wayland_vs_x11_sessions() {
        assert!(is_wayland_session(Some("wayland"), Some("wayland-1"), None));
        assert!(!is_wayland_session(Some("wayland"), Some("wayland-1"), Some("x11")));
        assert!(!is_wayland_session(Some("x11"), Some("wayland-1"), None));
        assert!(is_wayland_session(None, Some("wayland-0"), None));
        assert!(!is_wayland_session(None, None, None));
    }
}
