use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;
use walkdir::WalkDir;

use crate::db::error::DbError;
use crate::db::library::{create_work, get_work_detail, unit_from_row, upsert_unit};
use crate::db::models::{
    CreateWorkInput, MediaCategory, TrackingStatus, Unit, UnitKind, UpsertUnitInput, WorkStatus,
};
use crate::db::priority_writer::{DbHandle, DbPriority};
use crate::media_assets::{
    bind_unit_local_path, bind_unit_local_path_conn, bind_unit_stream_url,
    infer_asset_kind_and_mime, is_local_filesystem_uri, parse_managed_uri, parse_unit_progress,
    redact_local_path, MediaAssetSourceKind, MediaAssetStore, MediaPlaybackProgress,
    UnitReaderProgress, MANAGED_URI_PREFIX,
};
use crate::torrent::episodes::{
    clean_release_title, detect_episode_number, episode_label, subtitle_language, SubtitleLang,
};

const MAX_SUBTITLE_BYTES: usize = 20 * 1024 * 1024; // 20 MiB cap for subtitle files
const MAX_VIDEO_SCAN_ENTRIES: usize = 500_000;
const SCAN_VIDEO_EXTS: &[&str] = &[
    "mkv", "mp4", "m4v", "webm", "mov", "avi", "ts", "m2ts", "ogv", "flv", "wmv", "mpg", "mpeg",
    "rmvb", "ogm", "3gp", "divx", "asf", "vob",
];
const SCAN_SUBTITLE_EXTS: &[&str] = &["srt", "ass", "ssa", "vtt"];
const SKIPPED_SCAN_DIRS_LOWER: &[&str] = &[
    "@eadir",
    "#recycle",
    "$recycle.bin",
    "system volume information",
    "extrafanart",
    "extrathumbs",
    "theme-music",
    "clipinf",
    "backup",
    "auxdata",
    "meta",
    "jar",
    "certificate",
    ".git",
    "node_modules",
];
const YTDLP_INSPECT_TIMEOUT_SECS: u64 = 45;
const YTDLP_DOWNLOAD_TIMEOUT_SECS: u64 = 900;
const YTDLP_COOKIES_FILENAME: &str = "ytdlp_cookies.json";
const ALLOWED_COOKIE_BROWSERS: &[&str] = &[
    "firefox",
    "chrome",
    "chromium",
    "brave",
    "edge",
    "vivaldi",
    "opera",
    "safari",
    "whale",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum YtdlpCookieMode {
    #[default]
    None,
    Browser,
    File,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpCookieConfig {
    #[serde(default)]
    pub mode: YtdlpCookieMode,
    #[serde(default)]
    pub browser: String,
    #[serde(default)]
    pub browser_profile: String,
    #[serde(default)]
    pub cookies_file_path: String,
}

fn ytdlp_cookie_state() -> &'static std::sync::RwLock<(Option<PathBuf>, YtdlpCookieConfig)> {
    static STATE: OnceLock<std::sync::RwLock<(Option<PathBuf>, YtdlpCookieConfig)>> =
        OnceLock::new();
    STATE.get_or_init(|| std::sync::RwLock::new((None, YtdlpCookieConfig::default())))
}

/// Initializes device-local `yt-dlp` cookie settings from `<app_data_dir>/ytdlp_cookies.json`.
pub fn init_ytdlp_cookie_config(app_data_dir: &Path) {
    let path = app_data_dir.join(YTDLP_COOKIES_FILENAME);
    let loaded = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<YtdlpCookieConfig>(&raw).ok())
        .unwrap_or_default();
    if let Ok(mut guard) = ytdlp_cookie_state().write() {
        *guard = (Some(path), loaded);
    }
}

pub fn get_ytdlp_cookie_config() -> YtdlpCookieConfig {
    ytdlp_cookie_state()
        .read()
        .map(|g| g.1.clone())
        .unwrap_or_default()
}

fn validate_and_normalize_cookie_config(
    mut cfg: YtdlpCookieConfig,
) -> Result<YtdlpCookieConfig, DbError> {
    cfg.browser = cfg.browser.trim().to_ascii_lowercase();
    cfg.browser_profile = cfg.browser_profile.trim().to_string();
    cfg.cookies_file_path = cfg.cookies_file_path.trim().to_string();

    match cfg.mode {
        YtdlpCookieMode::None => {
            Ok(cfg)
        }
        YtdlpCookieMode::Browser => {
            if !ALLOWED_COOKIE_BROWSERS.contains(&cfg.browser.as_str()) {
                return Err(DbError::Validation(format!(
                    "Unsupported browser '{}'. Choose one of: {}",
                    cfg.browser,
                    ALLOWED_COOKIE_BROWSERS.join(", ")
                )));
            }
            if cfg.browser_profile.contains('\n')
                || cfg.browser_profile.contains('\r')
                || cfg.browser_profile.contains('\0')
                || cfg.browser_profile.starts_with('-')
            {
                return Err(DbError::Validation(
                    "Invalid browser profile name".to_string(),
                ));
            }
            Ok(cfg)
        }
        YtdlpCookieMode::File => {
            if cfg.cookies_file_path.is_empty() {
                return Err(DbError::Validation(
                    "Please choose a cookies.txt file path".to_string(),
                ));
            }
            if cfg.cookies_file_path.contains('\n')
                || cfg.cookies_file_path.contains('\r')
                || cfg.cookies_file_path.contains('\0')
            {
                return Err(DbError::Validation(
                    "Invalid cookies file path".to_string(),
                ));
            }
            let p = Path::new(&cfg.cookies_file_path);
            if !p.is_file() {
                return Err(DbError::Validation(format!(
                    "Cookies file not found: {}",
                    cfg.cookies_file_path
                )));
            }
            Ok(cfg)
        }
    }
}

pub fn update_ytdlp_cookie_config(cfg: YtdlpCookieConfig) -> Result<YtdlpCookieConfig, DbError> {
    let normalized = validate_and_normalize_cookie_config(cfg)?;
    let path_opt = ytdlp_cookie_state()
        .read()
        .ok()
        .and_then(|g| g.0.clone());

    if let Some(path) = path_opt {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let json = serde_json::to_string_pretty(&normalized).map_err(|e| {
            DbError::Validation(format!("Failed to serialize yt-dlp cookie config: {e}"))
        })?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, json.as_bytes()).map_err(|e| {
            DbError::Validation(format!("Failed to write yt-dlp cookie config: {e}"))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            DbError::Validation(format!("Failed to persist yt-dlp cookie config: {e}"))
        })?;
    }

    if let Ok(mut guard) = ytdlp_cookie_state().write() {
        guard.1 = normalized.clone();
    }
    // Clear cached format catalogs so subsequent requests pick up the updated cookies.
    if let Ok(mut cache) = youtube_catalog_cache().lock() {
        cache.clear();
    }
    Ok(normalized)
}

fn ytdlp_cookie_args(cfg: &YtdlpCookieConfig) -> Vec<String> {
    match cfg.mode {
        YtdlpCookieMode::None => Vec::new(),
        YtdlpCookieMode::Browser => {
            let browser = cfg.browser.trim();
            if browser.is_empty() || !ALLOWED_COOKIE_BROWSERS.contains(&browser) {
                return Vec::new();
            }
            let spec = if cfg.browser_profile.trim().is_empty() {
                browser.to_string()
            } else {
                format!("{browser}:{}", cfg.browser_profile.trim())
            };
            vec!["--cookies-from-browser".to_string(), spec]
        }
        YtdlpCookieMode::File => {
            let path = cfg.cookies_file_path.trim();
            if path.is_empty() || !Path::new(path).is_file() {
                return Vec::new();
            }
            vec!["--cookies".to_string(), path.to_string()]
        }
    }
}

async fn run_ytdlp(args: Vec<String>, timeout_secs: u64) -> Result<std::process::Output, DbError> {
    let is_version_check = args.first().map(String::as_str) == Some("--version");
    let final_args = if is_version_check {
        args
    } else {
        let mut combined = ytdlp_cookie_args(&get_ytdlp_cookie_config());
        combined.extend(args);
        combined
    };
    let join = tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        tokio::task::spawn_blocking(move || {
            crate::fs_utils::silent_std_command("yt-dlp")
                .env("PYTHONUTF8", "1")
                .env("PYTHONIOENCODING", "utf-8")
                .args(final_args)
                .output()
        }),
    )
    .await
    .map_err(|_| DbError::Validation("yt-dlp timed out".into()))?
    .map_err(|e| DbError::Validation(format!("yt-dlp task failed: {e}")))?;

    join.map_err(|e| {
        DbError::Validation(format!(
            "Failed to launch yt-dlp (is it installed on PATH?): {e}"
        ))
    })
}

// =========================================================================
// Public DTOs
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleCue {
    pub index: usize,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubtitleSlot {
    #[default]
    Primary,
    Secondary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSubtitleTrack {
    pub unit_uid: String,
    pub subtitle_asset_uri: Option<String>,
    pub file_name: Option<String>,
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub cues: Vec<SubtitleCue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchShelfUnit {
    pub uid: String,
    pub work_uid: String,
    pub number_label: String,
    pub title: String,
    pub sort_index: i64,
    pub duration_seconds: f64,
    pub position_seconds: f64,
    pub percent_complete: f64,
    pub last_opened_at: Option<i64>,
    pub has_subtitles: bool,
    pub subtitle_file_name: Option<String>,
    pub media_asset_uri: Option<String>,
    pub source_kind: MediaAssetSourceKind,
    pub is_youtube_stream: bool,
    #[serde(default)]
    pub is_media_server_stream: bool,
    #[serde(default)]
    pub is_connect_host_stream: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_host_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_file_size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchShelfWork {
    pub uid: String,
    pub title: String,
    pub variant: String,
    pub subcategory: String,
    pub description: String,
    pub cover_blob_sha256: Option<String>,
    pub updated_at: i64,
    pub episode_count: usize,
    pub subtitled_count: usize,
    pub resume_unit_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_server_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_server_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_host_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series_order: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series_label: Option<String>,
    pub units: Vec<WatchShelfUnit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpStatus {
    pub available: bool,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeInspectResult {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub duration_seconds: f64,
    pub thumbnail_url: Option<String>,
    pub webpage_url: String,
    pub manual_ja_subs: bool,
    pub auto_ja_subs: bool,
    pub available_ja_langs: Vec<String>,
    #[serde(default)]
    pub is_live: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeImportRequest {
    pub url: String,
    /// `"stream"` (fast stream via yt-dlp URL resolution) or `"download"` (local MP4 in managed store)
    pub mode: String,
    #[serde(default)]
    pub work_uid: Option<String>,
    #[serde(default)]
    pub work_title: Option<String>,
    #[serde(default)]
    pub subcategory: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeImportResult {
    pub work_uid: String,
    pub unit_uid: String,
    pub title: String,
    pub mode: String,
    pub subtitle_count: usize,
    pub media_asset_uri: String,
    pub subtitle_asset_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVideoImportRequest {
    pub video_path: String,
    #[serde(default)]
    pub subtitle_path: Option<String>,
    #[serde(default)]
    pub work_uid: Option<String>,
    #[serde(default)]
    pub work_title: Option<String>,
    #[serde(default)]
    pub number_label: Option<String>,
    #[serde(default)]
    pub unit_title: Option<String>,
    #[serde(default)]
    pub subcategory: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedVideoStream {
    pub unit_uid: String,
    pub stream_url: String,
    pub is_external: bool,
    #[serde(default)]
    pub is_connect_host_stream: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_video_quality: Option<crate::connect::ConnectVideoQuality>,
    #[serde(default)]
    pub supports_transcode: bool,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanLocalVideoFolderInput {
    pub folder_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedVideoEpisode {
    pub video_path: String,
    pub file_name: String,
    pub relative_path: String,
    pub file_size_bytes: u64,
    pub episode_number: Option<i32>,
    pub season_number: Option<i32>,
    pub number_label: String,
    pub title: String,
    pub sort_index: i64,
    pub subtitle_path: Option<String>,
    pub subtitle_file_name: Option<String>,
    pub already_imported_unit_uid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedVideoShow {
    pub key: String,
    pub suggested_title: String,
    pub subcategory: String,
    pub folder_path: String,
    pub matched_work_uid: Option<String>,
    pub matched_work_title: Option<String>,
    pub episodes: Vec<ScannedVideoEpisode>,
    pub subtitled_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedVideoFolderResult {
    pub root_folder_path: String,
    pub shows: Vec<ScannedVideoShow>,
    pub total_video_count: usize,
    pub total_subtitle_count: usize,
    pub matched_subtitle_count: usize,
    pub unmatched_subtitles: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub scanned_entries: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportScannedEpisodeSpec {
    pub video_path: String,
    pub number_label: String,
    pub title: String,
    pub sort_index: i64,
    #[serde(default)]
    pub subtitle_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportScannedShowSpec {
    #[serde(default)]
    pub work_uid: Option<String>,
    pub title: String,
    #[serde(default)]
    pub subcategory: String,
    pub episodes: Vec<ImportScannedEpisodeSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportScannedVideoShowsInput {
    pub shows: Vec<ImportScannedShowSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportedScannedShowSummary {
    pub work_uid: String,
    pub title: String,
    pub imported_episodes: usize,
    pub updated_episodes: usize,
    pub paired_subtitles: usize,
    pub first_unit_uid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportScannedVideoShowsResult {
    pub shows: Vec<ImportedScannedShowSummary>,
    pub total_imported_episodes: usize,
    pub total_updated_episodes: usize,
    pub total_paired_subtitles: usize,
}

// =========================================================================
// URL & Subtitle Helpers
// =========================================================================

pub fn validate_video_url(raw: &str) -> Result<String, DbError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DbError::Validation("Video URL cannot be empty".into()));
    }
    if trimmed.starts_with('-') {
        return Err(DbError::Validation("Invalid video URL".into()));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|e| DbError::Validation(format!("Invalid video URL: {e}")))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(DbError::Validation(
            "Video URL must use http:// or https://".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DbError::Validation(
            "Video URL must not contain embedded credentials".into(),
        ));
    }
    if parsed.host_str().is_none() {
        return Err(DbError::Validation("Video URL must include a host".into()));
    }
    Ok(parsed.to_string())
}

pub fn is_youtube_url(uri: &str) -> bool {
    if let Ok(u) = Url::parse(uri.trim()) {
        if let Some(host) = u.host_str() {
            let h = host.to_ascii_lowercase();
            return h == "youtube.com"
                || h.ends_with(".youtube.com")
                || h == "youtu.be"
                || h == "music.youtube.com";
        }
    }
    false
}

fn normalize_subtitle_ext(file_name: &str) -> Option<&'static str> {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "srt" => Some("srt"),
        "vtt" => Some("vtt"),
        "ass" => Some("ass"),
        "ssa" => Some("ssa"),
        _ => None,
    }
}

fn parse_hms_timestamp(raw: &str) -> Option<f64> {
    let clean = raw
        .split_whitespace()
        .next()?
        .replace(',', ".");
    let parts: Vec<&str> = clean.split(':').collect();
    match parts.as_slice() {
        [h, m, s] => {
            let hh: f64 = h.parse().ok()?;
            let mm: f64 = m.parse().ok()?;
            let ss: f64 = s.parse().ok()?;
            Some(hh * 3600.0 + mm * 60.0 + ss)
        }
        [m, s] => {
            let mm: f64 = m.parse().ok()?;
            let ss: f64 = s.parse().ok()?;
            Some(mm * 60.0 + ss)
        }
        _ => None,
    }
}

fn strip_html_and_vtt_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn strip_ass_override_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_brace = false;
    for ch in raw.chars() {
        match ch {
            '{' => in_brace = true,
            '}' => in_brace = false,
            _ if !in_brace => out.push(ch),
            _ => {}
        }
    }
    out.replace("\\N", " ")
        .replace("\\n", " ")
        .replace("\\h", " ")
}

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Deduplicates YouTube's rolling 2-line auto-caption overlaps where cue N+1
/// repeats the trailing line/phrase of cue N.
fn deduplicate_rolling_cues(raw_cues: Vec<SubtitleCue>) -> Vec<SubtitleCue> {
    let mut out: Vec<SubtitleCue> = Vec::with_capacity(raw_cues.len());
    for mut cue in raw_cues {
        let text = cue.text.trim().to_string();
        if text.is_empty() {
            continue;
        }
        if let Some(prev) = out.last_mut() {
            // Exact duplicate of previous cue (common in YouTube VTT)
            if prev.text == text {
                if cue.end_seconds > prev.end_seconds {
                    prev.end_seconds = cue.end_seconds;
                }
                continue;
            }
            // Rolling overlap: current cue starts with the entire previous cue text
            if let Some(stripped) = text.strip_prefix(&prev.text) {
                let remainder = stripped.trim();
                if remainder.is_empty() {
                    if cue.end_seconds > prev.end_seconds {
                        prev.end_seconds = cue.end_seconds;
                    }
                    continue;
                }
                // Very short rolling step (<0.15s) -> extend previous cue instead of spawning micro-cue
                if (cue.start_seconds - prev.start_seconds).abs() < 0.15 {
                    prev.text = text;
                    if cue.end_seconds > prev.end_seconds {
                        prev.end_seconds = cue.end_seconds;
                    }
                    continue;
                }
                cue.text = remainder.to_string();
            } else {
                cue.text = text;
            }
        } else {
            cue.text = text;
        }
        cue.index = out.len();
        out.push(cue);
    }
    out
}

pub fn parse_subtitle_content(raw: &str, format_hint: &str) -> Vec<SubtitleCue> {
    let normalized = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let fmt = format_hint.trim().to_ascii_lowercase();

    if fmt == "ass" || fmt == "ssa" || normalized.contains("[Events]") {
        let mut cues = Vec::new();
        for line in normalized.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("Dialogue:") {
                let parts: Vec<&str> = rest.splitn(10, ',').collect();
                if parts.len() < 10 {
                    continue;
                }
                let Some(start) = parse_hms_timestamp(parts[1]) else {
                    continue;
                };
                let Some(end) = parse_hms_timestamp(parts[2]) else {
                    continue;
                };
                let text = collapse_whitespace(&strip_ass_override_tags(parts[9]));
                if !text.is_empty() && end >= start {
                    cues.push(SubtitleCue {
                        index: cues.len(),
                        start_seconds: start,
                        end_seconds: end,
                        text,
                    });
                }
            }
        }
        cues.sort_by(|a, b| {
            a.start_seconds
                .partial_cmp(&b.start_seconds)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        return deduplicate_rolling_cues(cues);
    }

    // SRT / WebVTT block parser
    let mut cues = Vec::new();
    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        if lines[0].starts_with("WEBVTT")
            || lines[0].starts_with("NOTE")
            || lines[0].starts_with("STYLE")
            || lines[0].starts_with("REGION")
        {
            continue;
        }
        let Some(time_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start_raw, end_raw)) = lines[time_idx].split_once("-->") else {
            continue;
        };
        let Some(start) = parse_hms_timestamp(start_raw) else {
            continue;
        };
        let Some(end) = parse_hms_timestamp(end_raw) else {
            continue;
        };
        let body = lines[(time_idx + 1)..]
            .iter()
            .map(|l| strip_html_and_vtt_tags(l))
            .collect::<Vec<_>>()
            .join(" ");
        let text = collapse_whitespace(&body);
        if !text.is_empty() && end >= start {
            cues.push(SubtitleCue {
                index: cues.len(),
                start_seconds: start,
                end_seconds: end,
                text,
            });
        }
    }
    deduplicate_rolling_cues(cues)
}

fn store_managed_subtitle_bytes(
    media_store: &MediaAssetStore,
    file_name: &str,
    bytes: &[u8],
) -> Result<(String, &'static str), DbError> {
    if bytes.is_empty() {
        return Err(DbError::Validation(
            "Subtitle file cannot be empty".to_string(),
        ));
    }
    if bytes.len() > MAX_SUBTITLE_BYTES {
        return Err(DbError::Validation(format!(
            "Subtitle file exceeds {} MiB limit",
            MAX_SUBTITLE_BYTES / (1024 * 1024)
        )));
    }
    let ext = normalize_subtitle_ext(file_name).ok_or_else(|| {
        DbError::Validation(format!(
            "Unsupported subtitle format for '{}'. Expected .srt, .vtt, or .ass",
            file_name.trim()
        ))
    })?;
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let sha_hex = format!("{:x}", hasher.finalize());
    let target = media_store.dir().join(format!("{sha_hex}.{ext}"));
    if !target.exists() {
        let tmp = media_store
            .dir()
            .join(format!(".tmp-sub-{}-{}.{ext}", sha_hex, Uuid::new_v4()));
        std::fs::write(&tmp, bytes)?;
        crate::fs_utils::rename_with_retry(&tmp, &target)?;
    }
    Ok((format!("{MANAGED_URI_PREFIX}{sha_hex}.{ext}"), ext))
}

fn find_sibling_subtitle_path(video_path: &Path) -> Option<PathBuf> {
    let parent = video_path.parent()?;
    let stem = video_path.file_stem()?.to_str()?;
    let candidates = [
        format!("{stem}.ja.srt"),
        format!("{stem}.ja.vtt"),
        format!("{stem}.ja.ass"),
        format!("{stem}.jp.srt"),
        format!("{stem}.jpn.srt"),
        format!("{stem}.srt"),
        format!("{stem}.vtt"),
        format!("{stem}.ass"),
    ];
    for name in candidates {
        let p = parent.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn default_playback_progress() -> MediaPlaybackProgress {
    MediaPlaybackProgress {
        position_seconds: 0.0,
        duration_seconds: 0.0,
        playback_rate: 1.0,
        subtitle_track: None,
        audio_track: None,
        subtitle_offset_seconds: None,
        subtitle_asset_uri: None,
        secondary_subtitle_track: None,
        secondary_subtitle_asset_uri: None,
        secondary_subtitle_offset_seconds: None,
    }
}

fn update_unit_subtitle_uri(
    conn: &Connection,
    device_id: &str,
    unit_uid: &str,
    subtitle_uri: Option<String>,
    subtitle_track_label: Option<String>,
) -> Result<(), DbError> {
    let existing_json: String = conn
        .query_row(
            "SELECT reader_progress_json FROM units WHERE uid = ?1",
            params![unit_uid],
            |r| r.get(0),
        )
        .map_err(|_| DbError::NotFound(format!("Unit '{unit_uid}' not found")))?;

    let mut progress: UnitReaderProgress = parse_unit_progress(&existing_json);
    let mut playback = progress.playback.unwrap_or_else(default_playback_progress);
    playback.subtitle_asset_uri = subtitle_uri;
    if let Some(label) = subtitle_track_label {
        playback.subtitle_track = Some(label);
    }
    progress.playback = Some(playback);
    if progress.active_surface.is_none() {
        progress.active_surface = Some("video".to_string());
    }
    let now = chrono::Utc::now().timestamp_millis();
    progress.updated_at = now;
    let serialized = serde_json::to_string(&progress)
        .map_err(|e| DbError::Validation(format!("Failed to serialize progress: {e}")))?;

    conn.execute(
        "UPDATE units
         SET reader_progress_json = ?1,
             updated_at = ?2,
             updated_by_device_id = ?3
         WHERE uid = ?4",
        params![serialized, now, device_id, unit_uid],
    )?;
    Ok(())
}

fn update_unit_secondary_subtitle_uri(
    conn: &Connection,
    device_id: &str,
    unit_uid: &str,
    secondary_subtitle_uri: Option<String>,
    secondary_subtitle_track_label: Option<String>,
) -> Result<(), DbError> {
    let existing_json: String = conn
        .query_row(
            "SELECT reader_progress_json FROM units WHERE uid = ?1",
            params![unit_uid],
            |r| r.get(0),
        )
        .map_err(|_| DbError::NotFound(format!("Unit '{unit_uid}' not found")))?;

    let mut progress: UnitReaderProgress = parse_unit_progress(&existing_json);
    let mut playback = progress.playback.unwrap_or_else(default_playback_progress);
    playback.secondary_subtitle_asset_uri = secondary_subtitle_uri;
    if let Some(label) = secondary_subtitle_track_label {
        playback.secondary_subtitle_track = Some(label);
    }
    progress.playback = Some(playback);
    if progress.active_surface.is_none() {
        progress.active_surface = Some("video".to_string());
    }
    let now = chrono::Utc::now().timestamp_millis();
    progress.updated_at = now;
    let serialized = serde_json::to_string(&progress)
        .map_err(|e| DbError::Validation(format!("Failed to serialize progress: {e}")))?;

    conn.execute(
        "UPDATE units
         SET reader_progress_json = ?1,
             updated_at = ?2,
             updated_by_device_id = ?3
         WHERE uid = ?4",
        params![serialized, now, device_id, unit_uid],
    )?;
    Ok(())
}

// =========================================================================
// Watch Shelf Query (Stat-Free)
// =========================================================================

pub fn list_watch_shelf(
    conn: &Connection,
    redact_lan: bool,
) -> Result<Vec<WatchShelfWork>, DbError> {
    struct RawRow {
        work_uid: String,
        work_title: String,
        work_variant: String,
        subcategory: String,
        description: String,
        work_cover_blob_sha256: Option<String>,
        work_updated_at: i64,
        work_extra_data_json: String,
        series_uid: Option<String>,
        series_title: Option<String>,
        series_order: Option<f64>,
        series_label: Option<String>,
        unit: Unit,
    }

    let mut stmt = conn.prepare_cached(
        "SELECT
            w.uid AS work_uid,
            w.title AS work_title,
            w.variant AS work_variant,
            w.subcategory AS subcategory,
            w.description AS description,
            w.cover_blob_sha256 AS work_cover_blob_sha256,
            w.updated_at AS work_updated_at,
            w.extra_data AS work_extra_data_json,
            s.uid AS series_uid,
            s.title AS series_title,
            w.series_order AS series_order,
            w.series_label AS series_label,
            u.id, u.uid, u.work_id, u.work_uid, u.unit_kind, u.sort_index,
            u.number_label, u.title, u.character_count, u.page_count,
            u.duration_seconds, u.cover_blob_sha256, u.tracking_status,
            u.media_asset_uri, u.media_asset_sha256, u.reader_progress_json,
            u.created_at, u.updated_at, u.updated_by_device_id
         FROM works w
         INNER JOIN units u ON u.work_id = w.id
         LEFT JOIN series s ON s.uid = w.series_uid
         WHERE w.status = 'Active'
           AND w.category = ?1
           AND u.media_asset_uri IS NOT NULL
           AND TRIM(u.media_asset_uri) != ''
         ORDER BY w.updated_at DESC, w.id DESC, u.sort_index ASC, u.id ASC",
    )?;

    let raw_rows = stmt
        .query_map(params![MediaCategory::Watching.as_str()], |row| {
            let unit = unit_from_row(row)?;
            let raw_series_label: Option<String> = row.get("series_label")?;
            let series_label = raw_series_label.filter(|l| !l.trim().is_empty());
            Ok(RawRow {
                work_uid: row.get("work_uid")?,
                work_title: row.get("work_title")?,
                work_variant: row.get("work_variant")?,
                subcategory: row.get("subcategory")?,
                description: row.get("description")?,
                work_cover_blob_sha256: row.get("work_cover_blob_sha256")?,
                work_updated_at: row.get("work_updated_at")?,
                work_extra_data_json: row.get("work_extra_data_json")?,
                series_uid: row.get("series_uid")?,
                series_title: row.get("series_title")?,
                series_order: row.get("series_order")?,
                series_label,
                unit,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    struct WorkAcc {
        uid: String,
        title: String,
        variant: String,
        subcategory: String,
        description: String,
        cover_blob_sha256: Option<String>,
        updated_at: i64,
        media_server_uid: Option<String>,
        media_server_kind: Option<String>,
        series_uid: Option<String>,
        series_title: Option<String>,
        series_order: Option<f64>,
        series_label: Option<String>,
        units: Vec<WatchShelfUnit>,
    }

    let mut order: Vec<String> = Vec::new();
    let mut grouped: HashMap<String, WorkAcc> = HashMap::new();

    for raw in raw_rows {
        let uri_raw = raw.unit.media_asset_uri.unwrap_or_default();
        let trimmed = uri_raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let is_ms = crate::media_server::is_media_server_uri(trimmed);
        let source_kind = if trimmed.starts_with(MANAGED_URI_PREFIX) {
            MediaAssetSourceKind::Managed
        } else if is_ms || trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            MediaAssetSourceKind::RemoteStream
        } else {
            MediaAssetSourceKind::LocalPath
        };
        let is_yt = source_kind == MediaAssetSourceKind::RemoteStream && is_youtube_url(trimmed);
        let display_uri = if redact_lan && is_local_filesystem_uri(trimmed) {
            Some(redact_local_path(trimmed))
        } else {
            Some(trimmed.to_string())
        };

        let progress = parse_unit_progress(&raw.unit.reader_progress_json);
        let playback = progress.playback.as_ref();
        let position_seconds = playback.map(|p| p.position_seconds).unwrap_or(0.0);
        let duration_seconds = playback
            .map(|p| p.duration_seconds)
            .filter(|d| *d > 0.0)
            .or_else(|| (raw.unit.duration_seconds > 0).then_some(raw.unit.duration_seconds as f64))
            .unwrap_or(0.0);

        let sub_uri = playback
            .and_then(|p| p.subtitle_asset_uri.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let has_subtitles = sub_uri.is_some();
        let subtitle_file_name = playback
            .and_then(|p| p.subtitle_track.clone())
            .or_else(|| {
                sub_uri.and_then(|u| {
                    Path::new(u)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(ToString::to_string)
                })
            });

        let shelf_unit = WatchShelfUnit {
            uid: raw.unit.uid,
            work_uid: raw.work_uid.clone(),
            number_label: raw.unit.number_label,
            title: raw.unit.title,
            sort_index: raw.unit.sort_index,
            duration_seconds,
            position_seconds,
            percent_complete: progress.percent_complete,
            last_opened_at: progress.last_opened_at,
            has_subtitles,
            subtitle_file_name,
            media_asset_uri: display_uri,
            source_kind,
            is_youtube_stream: is_yt,
            is_media_server_stream: is_ms,
            is_connect_host_stream: false,
            connect_host_id: None,
            connect_host_name: None,
            remote_file_size_bytes: None,
        };

        let acc = grouped.entry(raw.work_uid.clone()).or_insert_with(|| {
            order.push(raw.work_uid.clone());
            let extra_map: HashMap<String, String> =
                serde_json::from_str(&raw.work_extra_data_json).unwrap_or_default();
            WorkAcc {
                uid: raw.work_uid,
                title: raw.work_title,
                variant: raw.work_variant,
                subcategory: raw.subcategory,
                description: raw.description,
                cover_blob_sha256: raw.work_cover_blob_sha256,
                updated_at: raw.work_updated_at,
                media_server_uid: extra_map.get("media_server_uid").cloned(),
                media_server_kind: extra_map.get("media_server_kind").cloned(),
                series_uid: raw.series_uid,
                series_title: raw.series_title,
                series_order: raw.series_order,
                series_label: raw.series_label,
                units: Vec::new(),
            }
        });
        acc.units.push(shelf_unit);
    }

    let mut result = Vec::with_capacity(order.len());
    for work_uid in order {
        if let Some(acc) = grouped.remove(&work_uid) {
            let episode_count = acc.units.len();
            let subtitled_count = acc.units.iter().filter(|u| u.has_subtitles).count();
            let resume_unit_uid = acc
                .units
                .iter()
                .max_by_key(|u| (u.last_opened_at.unwrap_or(0), if u.position_seconds > 0.0 { 1 } else { 0 }))
                .map(|u| u.uid.clone());
            result.push(WatchShelfWork {
                uid: acc.uid,
                title: acc.title,
                variant: acc.variant,
                subcategory: acc.subcategory,
                description: acc.description,
                cover_blob_sha256: acc.cover_blob_sha256,
                updated_at: acc.updated_at,
                episode_count,
                subtitled_count,
                resume_unit_uid,
                media_server_uid: acc.media_server_uid,
                media_server_kind: acc.media_server_kind,
                connect_host_id: None,
                connect_host_name: None,
                series_uid: acc.series_uid,
                series_title: acc.series_title,
                series_order: acc.series_order,
                series_label: acc.series_label,
                units: acc.units,
            });
        }
    }
    Ok(result)
}

// =========================================================================
// Subtitle Loading & Attachment
// =========================================================================

pub fn get_unit_subtitles(
    conn: &Connection,
    media_store: &MediaAssetStore,
    unit_uid: &str,
    redact_lan: bool,
) -> Result<VideoSubtitleTrack, DbError> {
    let (media_uri, progress_json): (Option<String>, String) = conn
        .query_row(
            "SELECT media_asset_uri, reader_progress_json FROM units WHERE uid = ?1",
            params![unit_uid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| DbError::NotFound(format!("Unit '{unit_uid}' not found")))?;

    let progress = parse_unit_progress(&progress_json);
    let playback = progress.playback.as_ref();
    let explicit_sub_uri = playback
        .and_then(|p| p.subtitle_asset_uri.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let resolved_path: Option<(PathBuf, String, String)> = if let Some(uri) = explicit_sub_uri {
        if uri.starts_with(MANAGED_URI_PREFIX) {
            let path = media_store.resolve_managed_path(uri)?;
            let ext = parse_managed_uri(uri)
                .map(|(_, e)| e)
                .unwrap_or_else(|| "srt".to_string());
            let name = playback
                .and_then(|p| p.subtitle_track.clone())
                .unwrap_or_else(|| format!("subtitles.{ext}"));
            Some((path, name, ext))
        } else {
            let p = PathBuf::from(uri);
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("srt")
                .to_ascii_lowercase();
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("subtitles.srt")
                .to_string();
            Some((p, name, ext))
        }
    } else if let Some(video_uri) = media_uri
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_local_filesystem_uri(s))
    {
        find_sibling_subtitle_path(Path::new(video_uri)).map(|p| {
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("srt")
                .to_ascii_lowercase();
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("subtitles.srt")
                .to_string();
            (p, name, ext)
        })
    } else {
        None
    };

    let Some((path, file_name, format)) = resolved_path else {
        return Ok(VideoSubtitleTrack {
            unit_uid: unit_uid.to_string(),
            subtitle_asset_uri: None,
            file_name: None,
            format: None,
            source: None,
            cues: Vec::new(),
        });
    };

    if !path.is_file() {
        return Ok(VideoSubtitleTrack {
            unit_uid: unit_uid.to_string(),
            subtitle_asset_uri: None,
            file_name: Some(file_name),
            format: Some(format),
            source: None,
            cues: Vec::new(),
        });
    }

    let bytes = std::fs::read(&path)?;
    if bytes.len() > MAX_SUBTITLE_BYTES {
        return Err(DbError::Validation(
            "Subtitle file exceeds 20 MiB limit".into(),
        ));
    }
    let raw_text = String::from_utf8_lossy(&bytes);
    let cues = parse_subtitle_content(&raw_text, &format);

    let exposed_uri = explicit_sub_uri.map(|u| {
        if redact_lan && is_local_filesystem_uri(u) {
            redact_local_path(u)
        } else {
            u.to_string()
        }
    });

    Ok(VideoSubtitleTrack {
        unit_uid: unit_uid.to_string(),
        subtitle_asset_uri: exposed_uri,
        file_name: Some(file_name),
        format: Some(format),
        source: None,
        cues,
    })
}

pub fn attach_unit_subtitle_bytes(
    conn: &Connection,
    media_store: &MediaAssetStore,
    device_id: &str,
    unit_uid: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<VideoSubtitleTrack, DbError> {
    let (managed_uri, ext) = store_managed_subtitle_bytes(media_store, file_name, bytes)?;
    let display_name = Path::new(file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("subtitles.srt")
        .to_string();
    update_unit_subtitle_uri(
        conn,
        device_id,
        unit_uid,
        Some(managed_uri.clone()),
        Some(display_name.clone()),
    )?;

    let raw_text = String::from_utf8_lossy(bytes);
    let cues = parse_subtitle_content(&raw_text, ext);

    Ok(VideoSubtitleTrack {
        unit_uid: unit_uid.to_string(),
        subtitle_asset_uri: Some(managed_uri),
        file_name: Some(display_name),
        format: Some(ext.to_string()),
        source: None,
        cues,
    })
}

pub fn get_unit_secondary_subtitles(
    conn: &Connection,
    media_store: &MediaAssetStore,
    unit_uid: &str,
    redact_lan: bool,
) -> Result<Option<VideoSubtitleTrack>, DbError> {
    let progress_json: String = conn
        .query_row(
            "SELECT reader_progress_json FROM units WHERE uid = ?1",
            params![unit_uid],
            |r| r.get(0),
        )
        .map_err(|_| DbError::NotFound(format!("Unit '{unit_uid}' not found")))?;

    let progress = parse_unit_progress(&progress_json);
    let playback = progress.playback.as_ref();
    let Some(uri) = playback
        .and_then(|p| p.secondary_subtitle_asset_uri.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };

    let (path, file_name, format) = if uri.starts_with(MANAGED_URI_PREFIX) {
        let Ok(path) = media_store.resolve_managed_path(uri) else {
            return Ok(None);
        };
        let ext = parse_managed_uri(uri)
            .map(|(_, e)| e)
            .unwrap_or_else(|| "srt".to_string());
        let name = playback
            .and_then(|p| p.secondary_subtitle_track.clone())
            .unwrap_or_else(|| format!("subtitles.{ext}"));
        (path, name, ext)
    } else {
        let p = PathBuf::from(uri);
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("srt")
            .to_ascii_lowercase();
        let name = playback
            .and_then(|p| p.secondary_subtitle_track.clone())
            .unwrap_or_else(|| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("subtitles.srt")
                    .to_string()
            });
        (p, name, ext)
    };

    if !path.is_file() {
        return Ok(None);
    }

    let bytes = std::fs::read(&path)?;
    if bytes.len() > MAX_SUBTITLE_BYTES {
        return Err(DbError::Validation(
            "Subtitle file exceeds 20 MiB limit".into(),
        ));
    }
    let raw_text = String::from_utf8_lossy(&bytes);
    let cues = parse_subtitle_content(&raw_text, &format);

    let exposed_uri = if redact_lan && is_local_filesystem_uri(uri) {
        redact_local_path(uri)
    } else {
        uri.to_string()
    };

    Ok(Some(VideoSubtitleTrack {
        unit_uid: unit_uid.to_string(),
        subtitle_asset_uri: Some(exposed_uri),
        file_name: Some(file_name),
        format: Some(format),
        source: None,
        cues,
    }))
}

pub async fn load_unit_secondary_subtitles(
    db: &DbHandle,
    store: &MediaAssetStore,
    unit_uid: &str,
) -> Result<Option<VideoSubtitleTrack>, DbError> {
    let store_c = store.clone();
    let uid = unit_uid.to_string();
    db.read(move |conn| get_unit_secondary_subtitles(conn, &store_c, &uid, false))
        .await
}

pub async fn attach_unit_secondary_subtitle_bytes(
    db: &DbHandle,
    store: &MediaAssetStore,
    unit_uid: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<VideoSubtitleTrack, DbError> {
    let (managed_uri, ext) = store_managed_subtitle_bytes(store, file_name, bytes)?;
    let display_name = Path::new(file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("subtitles.srt")
        .to_string();
    let raw_text = String::from_utf8_lossy(bytes);
    let cues = parse_subtitle_content(&raw_text, ext);

    let uid = unit_uid.to_string();
    let dev = db.device_id().to_string();
    let uri_for_db = managed_uri.clone();
    let label_for_db = display_name.clone();
    db.write(DbPriority::High, move |conn| {
        update_unit_secondary_subtitle_uri(
            conn,
            &dev,
            &uid,
            Some(uri_for_db),
            Some(label_for_db),
        )
    })
    .await?;

    Ok(VideoSubtitleTrack {
        unit_uid: unit_uid.to_string(),
        subtitle_asset_uri: Some(managed_uri),
        file_name: Some(display_name),
        format: Some(ext.to_string()),
        source: None,
        cues,
    })
}

pub async fn clear_unit_secondary_subtitles(
    db: &DbHandle,
    unit_uid: &str,
) -> Result<(), DbError> {
    let uid = unit_uid.to_string();
    let dev = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        let existing_json: String = conn
            .query_row(
                "SELECT reader_progress_json FROM units WHERE uid = ?1",
                params![uid],
                |r| r.get(0),
            )
            .map_err(|_| DbError::NotFound(format!("Unit '{uid}' not found")))?;

        let mut progress: UnitReaderProgress = parse_unit_progress(&existing_json);
        if let Some(playback) = progress.playback.as_mut() {
            playback.secondary_subtitle_track = None;
            playback.secondary_subtitle_asset_uri = None;
            playback.secondary_subtitle_offset_seconds = None;
        }
        let now = chrono::Utc::now().timestamp_millis();
        progress.updated_at = now;
        let serialized = serde_json::to_string(&progress)
            .map_err(|e| DbError::Validation(format!("Failed to serialize progress: {e}")))?;

        conn.execute(
            "UPDATE units
             SET reader_progress_json = ?1,
                 updated_at = ?2,
                 updated_by_device_id = ?3
             WHERE uid = ?4",
            params![serialized, now, dev, uid],
        )?;
        Ok(())
    })
    .await
}

// =========================================================================
// Local Video Import
// =========================================================================

pub async fn import_local_video(
    db: &DbHandle,
    media_store: &MediaAssetStore,
    req: LocalVideoImportRequest,
) -> Result<YoutubeImportResult, DbError> {
    let video_path = PathBuf::from(req.video_path.trim());
    if !video_path.is_file() {
        return Err(DbError::Validation(format!(
            "Video file not found: {}",
            video_path.display()
        )));
    }
    let file_name = video_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("episode.mp4")
        .to_string();
    if infer_asset_kind_and_mime(&file_name).is_none() {
        return Err(DbError::Validation(format!(
            "Unsupported video file format: {file_name}"
        )));
    }

    let stem = video_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Episode")
        .trim()
        .to_string();

    let sub_path = req
        .subtitle_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| find_sibling_subtitle_path(&video_path));

    let work_title = req
        .work_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();
    let subcategory = req
        .subcategory
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Anime")
        .to_string();

    let unit_title = req
        .unit_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();

    let device_id = db.device_id().to_string();
    let existing_work_uid = req.work_uid.clone();
    let number_label_opt = req.number_label.clone();

    let (work_uid, unit_uid) = db
        .write(DbPriority::High, move |conn| {
            let target_work_uid = if let Some(w_uid) = existing_work_uid {
                let _ = get_work_detail(conn, &w_uid)?;
                w_uid
            } else {
                let created = create_work(
                    conn,
                    &device_id,
                    CreateWorkInput {
                        title: work_title.clone(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: subcategory.clone(),
                        status: WorkStatus::Active,
                        tracking_status: TrackingStatus::Ongoing,
                        language: "ja".to_string(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 0,
                        extra_data: std::collections::BTreeMap::new(),
                        tag_uids: Vec::new(),
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;
                created.work.uid
            };

            let detail = get_work_detail(conn, &target_work_uid)?;
            let next_idx = detail.units.len() as i64;
            let num_label = number_label_opt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("Ep. {}", next_idx + 1));

            let unit = upsert_unit(
                conn,
                &device_id,
                UpsertUnitInput {
                    uid: None,
                    work_uid: target_work_uid.clone(),
                    unit_kind: UnitKind::Episode,
                    sort_index: next_idx,
                    number_label: num_label,
                    title: unit_title.clone(),
                    character_count: 0,
                    page_count: 0,
                    duration_seconds: 0,
                    cover_blob_sha256: None,
                    tracking_status: TrackingStatus::Ongoing,
                },
            )?;

            Ok((target_work_uid, unit.uid))
        })
        .await?;

    let video_path_str = video_path.to_string_lossy().to_string();
    let _ = bind_unit_local_path(db, media_store, &unit_uid, &video_path_str).await?;

    let mut subtitle_count = 0usize;
    let mut subtitle_uri: Option<String> = None;
    if let Some(sp) = sub_path {
        if let Ok(sub_bytes) = std::fs::read(&sp) {
            let sname = sp
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("subtitles.srt")
                .to_string();
            let store_clone = media_store.clone();
            let u_uid = unit_uid.clone();
            let dev_id = db.device_id().to_string();
            if let Ok(track) = db
                .write(DbPriority::High, move |conn| {
                    attach_unit_subtitle_bytes(conn, &store_clone, &dev_id, &u_uid, &sname, &sub_bytes)
                })
                .await
            {
                subtitle_count = track.cues.len();
                subtitle_uri = track.subtitle_asset_uri;
            }
        }
    }

    Ok(YoutubeImportResult {
        work_uid,
        unit_uid,
        title: stem,
        mode: "local".to_string(),
        subtitle_count,
        media_asset_uri: video_path_str,
        subtitle_asset_uri: subtitle_uri,
    })
}

// =========================================================================
// Recursive Local Video Folder Scanner & Multi-Show Import
// =========================================================================

fn path_ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_supported_scan_video(path: &Path) -> bool {
    let ext = path_ext_lower(path);
    SCAN_VIDEO_EXTS.contains(&ext.as_str())
}

fn is_supported_scan_subtitle(path: &Path) -> bool {
    let ext = path_ext_lower(path);
    SCAN_SUBTITLE_EXTS.contains(&ext.as_str())
}

fn is_hidden_walk_entry(entry: &walkdir::DirEntry) -> bool {
    entry.depth() > 0
        && entry
            .file_name()
            .to_str()
            .map(|name| name.starts_with('.'))
            .unwrap_or(false)
}

fn is_skipped_scan_dir(entry: &walkdir::DirEntry) -> bool {
    if entry.depth() == 0 || !entry.file_type().is_dir() {
        return false;
    }
    entry
        .file_name()
        .to_str()
        .map(|name| {
            let lower = name.trim().to_ascii_lowercase();
            SKIPPED_SCAN_DIRS_LOWER.contains(&lower.as_str())
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum DirIdentity {
    #[cfg(unix)]
    DevIno(u64, u64),
    Path(PathBuf),
}

fn dir_identity_from_path(path: &Path) -> Option<DirIdentity> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = std::fs::metadata(path) {
            return Some(DirIdentity::DevIno(meta.dev(), meta.ino()));
        }
    }
    crate::fs_utils::canonicalize_clean(path)
        .ok()
        .map(DirIdentity::Path)
}

fn dir_identity_from_entry(entry: &walkdir::DirEntry) -> Option<DirIdentity> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = entry.metadata() {
            return Some(DirIdentity::DevIno(meta.dev(), meta.ino()));
        }
    }
    dir_identity_from_path(entry.path())
}

fn compile_re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid regex"))
}

fn detect_season_number(text: &str) -> Option<i32> {
    static SXXEYY: OnceLock<Regex> = OnceLock::new();
    static SEASON_WORD: OnceLock<Regex> = OnceLock::new();
    static LEADING_S: OnceLock<Regex> = OnceLock::new();
    static ORDINAL_SEASON: OnceLock<Regex> = OnceLock::new();
    static JP_KI: OnceLock<Regex> = OnceLock::new();
    static JP_SEASON: OnceLock<Regex> = OnceLock::new();

    if let Some(c) = compile_re(&SXXEYY, r"(?i)\bS(\d{1,2})\s*E\d{1,4}\b").captures(text) {
        return c[1].parse().ok();
    }
    if let Some(c) =
        compile_re(&SEASON_WORD, r"(?i)\bSeason\s*[._\- ]?\s*(\d{1,2})\b").captures(text)
    {
        return c[1].parse().ok();
    }
    if let Some(c) = compile_re(&LEADING_S, r"(?i)^S(\d{1,2})(?:$|[\s._\-])").captures(text) {
        return c[1].parse().ok();
    }
    if let Some(c) =
        compile_re(&ORDINAL_SEASON, r"(?i)\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b").captures(text)
    {
        return c[1].parse().ok();
    }
    if let Some(c) = compile_re(&JP_KI, r"(?:第\s*)?(\d{1,2})\s*期").captures(text) {
        return c[1].parse().ok();
    }
    if let Some(c) = compile_re(&JP_SEASON, r"シーズン\s*(\d{1,2})").captures(text) {
        return c[1].parse().ok();
    }
    None
}

fn is_season_or_aux_dir(name: &str) -> bool {
    static BRACKETS: OnceLock<Regex> = OnceLock::new();
    static SEASON_ONLY: OnceLock<Regex> = OnceLock::new();
    static JP_SEASON_ONLY: OnceLock<Regex> = OnceLock::new();

    let stripped = compile_re(&BRACKETS, r"\[[^\]]*\]|\([^)]*\)|【[^】]*】")
        .replace_all(name, " ")
        .trim()
        .trim_matches(|c: char| matches!(c, '-' | '_' | '.' | ' '))
        .to_string();

    if stripped.is_empty() {
        return false;
    }

    if compile_re(
        &SEASON_ONLY,
        r"(?i)^(?:(?:season|series|cour|part|disc|disk|volume|vol\.?|cd)\s*[._\- ]?\s*\d{1,3}|s\d{1,2}|\d{1,2}(?:st|nd|rd|th)\s+season)$",
    )
    .is_match(&stripped)
    {
        return true;
    }

    if compile_re(&JP_SEASON_ONLY, r"^(?:第\s*\d{1,2}\s*期|\d{1,2}\s*期|シーズン\s*\d{1,2})$")
        .is_match(&stripped)
    {
        return true;
    }

    let lower = stripped.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "specials"
            | "special"
            | "sp"
            | "sps"
            | "ova"
            | "ovas"
            | "oad"
            | "extras"
            | "extra"
            | "bonus"
            | "nc"
            | "ncop"
            | "nced"
            | "op"
            | "ed"
            | "ops"
            | "eds"
            | "pv"
            | "cm"
            | "credits"
            | "trailer"
            | "trailers"
            | "menu"
            | "bd"
            | "bdmv"
            | "stream"
            | "video"
            | "videos"
            | "episodes"
            | "batch"
            | "subs"
            | "subtitles"
            | "sub"
            | "subtitle"
            | "jp"
            | "jpn"
            | "ja"
            | "japanese"
            | "ja-jp"
            | "ja_jp"
            | "jp_subs"
            | "jp-subs"
            | "ja_subs"
            | "ja-subs"
            | "ass"
            | "srt"
            | "vtt"
    ) || matches!(stripped.as_str(), "日本語" | "字幕")
}

fn is_subtitle_only_lang_dir(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "en" | "eng"
            | "english"
            | "en-us"
            | "en_us"
            | "chs"
            | "cht"
            | "zh"
            | "chinese"
            | "ko"
            | "kor"
            | "korean"
            | "es"
            | "spa"
            | "fr"
            | "fre"
            | "de"
            | "ger"
            | "ru"
            | "rus"
    )
}

fn resolve_show_dirs(rel_dirs: &[String], is_subtitle: bool) -> &[String] {
    let mut end = rel_dirs.len();
    while end > 0 {
        let last = &rel_dirs[end - 1];
        if is_season_or_aux_dir(last) || (is_subtitle && is_subtitle_only_lang_dir(last)) {
            end -= 1;
        } else {
            break;
        }
    }
    &rel_dirs[..end]
}

fn subtitle_lang_with_dirs(file_name: &str, rel_dirs: &[String]) -> SubtitleLang {
    let from_name = subtitle_language(file_name);
    if from_name != SubtitleLang::Unknown {
        return from_name;
    }
    for seg in rel_dirs.iter().rev() {
        let lower = seg.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "ja" | "jp" | "jpn" | "japanese" | "ja-jp" | "ja_jp" | "jp_subs" | "jp-subs"
                | "ja_subs" | "ja-subs"
        ) || seg.trim() == "日本語"
        {
            return SubtitleLang::Japanese;
        }
        if matches!(
            lower.as_str(),
            "en" | "eng"
                | "english"
                | "en-us"
                | "en_us"
                | "chs"
                | "cht"
                | "zh"
                | "chinese"
                | "ko"
                | "kor"
                | "korean"
                | "es"
                | "spa"
                | "fr"
                | "fre"
                | "de"
                | "ger"
                | "ru"
                | "rus"
        ) {
            return SubtitleLang::Other;
        }
    }
    SubtitleLang::Unknown
}

fn strip_subtitle_lang_tags(stem: &str) -> String {
    static TRAILING_TAG: OnceLock<Regex> = OnceLock::new();
    let mut out = stem.trim().to_string();
    for _ in 0..3 {
        let trimmed = compile_re(
            &TRAILING_TAG,
            r"(?i)[\s._\-]*[\[(](?:ja|jp|jpn|japanese|ja[-_]jp|日本語|forced|default|sdh|full|signs|cc|hi|jpsc|jptc)[\])]$",
        )
        .replace(&out, "")
        .trim()
        .to_string();
        if trimmed != out {
            out = trimmed;
            continue;
        }
        let Some((head, tail)) = out.rsplit_once('.') else {
            break;
        };
        let t = tail.trim().to_ascii_lowercase();
        if matches!(
            t.as_str(),
            "ja" | "jp"
                | "jpn"
                | "japanese"
                | "ja-jp"
                | "ja_jp"
                | "forced"
                | "default"
                | "sdh"
                | "full"
                | "signs"
                | "cc"
                | "hi"
                | "orig"
                | "ja-orig"
                | "jpsc"
                | "jptc"
        ) || tail.trim() == "日本語"
        {
            out = head.to_string();
        } else {
            break;
        }
    }
    out
}

fn stem_prefix_match(a: &str, b: &str) -> bool {
    let (short, long) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if short.chars().count() < 3 {
        return false;
    }
    if let Some(rest) = long.strip_prefix(short) {
        return rest.is_empty()
            || rest.starts_with(['.', ' ', '_', '-', '[', '(', '【']);
    }
    false
}

#[derive(Debug, Clone)]
struct DiscoveredVideoFile {
    abs_path: String,
    canonical_abs_path: Option<String>,
    file_name: String,
    file_stem: String,
    relative_path: String,
    parent_rel: String,
    file_size_bytes: u64,
    show_key: String,
    show_folder_path: String,
    show_raw_name: String,
    season_number: Option<i32>,
    raw_episode: Option<f64>,
}

#[derive(Debug, Clone)]
struct DiscoveredSubtitleFile {
    abs_path: String,
    file_name: String,
    file_stem: String,
    ext: String,
    relative_path: String,
    parent_rel: String,
    show_key: String,
    season_number: Option<i32>,
    raw_episode: Option<f64>,
    lang: SubtitleLang,
}

fn infer_season_from_name_and_dirs(file_name: &str, rel_dirs: &[String]) -> Option<i32> {
    if let Some(s) = detect_season_number(file_name) {
        return Some(s);
    }
    for dir in rel_dirs.iter().rev() {
        if let Some(s) = detect_season_number(dir) {
            return Some(s);
        }
    }
    None
}

fn score_show_subtitle_pair(
    video: &DiscoveredVideoFile,
    sub: &DiscoveredSubtitleFile,
    show_video_count: usize,
    show_distinct_seasons: usize,
    ep_collision_across_seasons: bool,
) -> Option<i32> {
    if sub.lang == SubtitleLang::Other {
        return None;
    }
    if let (Some(vs), Some(ss)) = (video.season_number, sub.season_number) {
        if vs != ss {
            return None;
        }
    }

    let same_dir_bonus = if video.parent_rel == sub.parent_rel {
        80
    } else if !video.parent_rel.is_empty()
        && sub.parent_rel.starts_with(&format!("{}/", video.parent_rel))
    {
        50
    } else if video.parent_rel.is_empty() && !sub.parent_rel.is_empty() {
        30
    } else {
        0
    };

    let lang_bonus = match sub.lang {
        SubtitleLang::Japanese => 60,
        SubtitleLang::Unknown => 0,
        SubtitleLang::Other => return None,
    };

    let ext_bonus = match sub.ext.as_str() {
        "ass" => 15,
        "srt" => 12,
        "ssa" => 10,
        "vtt" => 8,
        _ => 0,
    };

    let v_stem = video.file_stem.to_lowercase();
    let s_stem = strip_subtitle_lang_tags(&sub.file_stem).to_lowercase();

    let base = if s_stem == v_stem && !v_stem.is_empty() {
        1000
    } else if stem_prefix_match(&v_stem, &s_stem) {
        700
    } else if let (Some(ve), Some(se)) = (video.raw_episode, sub.raw_episode) {
        if (ve - se).abs() < f64::EPSILON {
            match (video.season_number, sub.season_number) {
                (Some(vs), Some(ss)) if vs == ss => 500,
                (None, None) => 450,
                (Some(_), None) | (None, Some(_)) => {
                    if show_distinct_seasons <= 1 || !ep_collision_across_seasons {
                        400
                    } else if same_dir_bonus >= 50 {
                        350
                    } else {
                        return None;
                    }
                }
                _ => return None,
            }
        } else {
            return None;
        }
    } else if show_video_count == 1 && sub.raw_episode.is_none() {
        200
    } else {
        return None;
    };

    Some(base + same_dir_bonus + lang_bonus + ext_bonus)
}

fn score_orphan_subtitle_pair(
    video: &DiscoveredVideoFile,
    sub: &DiscoveredSubtitleFile,
) -> Option<i32> {
    if sub.lang == SubtitleLang::Other {
        return None;
    }
    if let (Some(vs), Some(ss)) = (video.season_number, sub.season_number) {
        if vs != ss {
            return None;
        }
    }
    let lang_bonus = if sub.lang == SubtitleLang::Japanese {
        60
    } else {
        0
    };
    let ext_bonus = match sub.ext.as_str() {
        "ass" => 15,
        "srt" => 12,
        "ssa" => 10,
        "vtt" => 8,
        _ => 0,
    };
    let v_stem = video.file_stem.to_lowercase();
    let s_stem = strip_subtitle_lang_tags(&sub.file_stem).to_lowercase();
    let base = if s_stem == v_stem && !v_stem.is_empty() {
        1000
    } else if stem_prefix_match(&v_stem, &s_stem) {
        700
    } else {
        return None;
    };
    Some(base + lang_bonus + ext_bonus)
}

fn format_scanned_episode_label(
    season_number: Option<i32>,
    raw_episode: Option<f64>,
    fallback_idx: usize,
) -> String {
    match (season_number, raw_episode) {
        (Some(s), Some(e)) if e.fract() == 0.0 => format!("S{:02}E{:02}", s, e as i64),
        (Some(s), Some(e)) => format!("S{:02}E{e}", s),
        (None, Some(e)) => episode_label(Some(e), fallback_idx),
        (Some(s), None) => format!("S{:02} Ep. {}", s, fallback_idx + 1),
        (None, None) => format!("Ep. {}", fallback_idx + 1),
    }
}

struct FolderScanRaw {
    root_folder_path: String,
    videos: Vec<DiscoveredVideoFile>,
    subtitles: Vec<DiscoveredSubtitleFile>,
    truncated: bool,
    scanned_entries: usize,
}

fn scan_video_folder_fs(folder_path: &str) -> Result<FolderScanRaw, DbError> {
    scan_video_folder_fs_with_limit(folder_path, MAX_VIDEO_SCAN_ENTRIES)
}

fn scan_video_folder_fs_with_limit(
    folder_path: &str,
    max_entries: usize,
) -> Result<FolderScanRaw, DbError> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Err(DbError::Validation("Folder path cannot be empty".into()));
    }
    let raw_root = PathBuf::from(trimmed);
    if !raw_root.exists() {
        return Err(DbError::Validation(format!(
            "Folder not found: {}",
            raw_root.display()
        )));
    }
    if !raw_root.is_dir() {
        return Err(DbError::Validation(format!(
            "Path is not a directory: {}",
            raw_root.display()
        )));
    }
    let root = crate::fs_utils::canonicalize_clean(&raw_root).unwrap_or(raw_root);
    let root_str = root.to_string_lossy().to_string();
    let root_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Videos")
        .to_string();

    let mut videos = Vec::new();
    let mut subtitles = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;

    // Track visited canonical directories (pre-seeding strict ancestors of `root`)
    // so symlinks pointing upward or creating cycles/duplicates cannot loop or double-count.
    let mut visited_dirs: HashSet<DirIdentity> = HashSet::new();
    for ancestor in root.ancestors().skip(1) {
        if let Some(id) = dir_identity_from_path(ancestor) {
            visited_dirs.insert(id);
        }
    }

    let walker = WalkDir::new(&root)
        .follow_links(true)
        .sort_by(|a, b| {
            a.path_is_symlink()
                .cmp(&b.path_is_symlink())
                .then_with(|| a.file_name().cmp(b.file_name()))
        })
        .into_iter()
        .filter_entry(move |e| {
            if e.depth() > 0 && (is_hidden_walk_entry(e) || is_skipped_scan_dir(e)) {
                return false;
            }
            if e.file_type().is_dir() {
                match dir_identity_from_entry(e) {
                    Some(id) => visited_dirs.insert(id),
                    None => e.depth() == 0,
                }
            } else {
                true
            }
        });

    for entry in walker.flatten() {
        if visited >= max_entries {
            truncated = true;
            break;
        }
        visited += 1;
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let is_video = is_supported_scan_video(path);
        let is_sub = !is_video && is_supported_scan_subtitle(path);
        if !is_video && !is_sub {
            continue;
        }

        let Ok(rel) = path.strip_prefix(&root) else {
            continue;
        };
        let rel_components: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect();
        if rel_components.is_empty() {
            continue;
        }
        let file_name = rel_components.last().cloned().unwrap_or_default();
        let file_stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&file_name)
            .to_string();
        let rel_dirs = &rel_components[..rel_components.len() - 1];
        let relative_path = rel_components.join("/");
        let parent_rel = rel_dirs.join("/");

        let show_dirs = resolve_show_dirs(rel_dirs, is_sub);
        let (show_key, show_folder_path, show_raw_name, inner_dirs) = if show_dirs.is_empty() {
            (
                "root".to_string(),
                root_str.clone(),
                root_name.clone(),
                rel_dirs.to_vec(),
            )
        } else {
            let mut folder = root.clone();
            for seg in show_dirs {
                folder.push(seg);
            }
            (
                format!("dir:{}", show_dirs.join("/")),
                folder.to_string_lossy().to_string(),
                show_dirs.last().cloned().unwrap_or_else(|| root_name.clone()),
                rel_dirs[show_dirs.len()..].to_vec(),
            )
        };

        let abs_path = path.to_string_lossy().to_string();
        let season_number = infer_season_from_name_and_dirs(&file_name, &inner_dirs);
        let raw_episode = detect_episode_number(&file_name);

        if is_video {
            let file_size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let canonical_abs_path = crate::fs_utils::canonicalize_clean(path)
                .ok()
                .map(|p| p.to_string_lossy().to_string())
                .filter(|c| c != &abs_path);
            videos.push(DiscoveredVideoFile {
                abs_path,
                canonical_abs_path,
                file_name,
                file_stem,
                relative_path,
                parent_rel,
                file_size_bytes,
                show_key,
                show_folder_path,
                show_raw_name,
                season_number,
                raw_episode,
            });
        } else {
            let ext = path_ext_lower(path);
            let lang = subtitle_lang_with_dirs(&file_name, &inner_dirs);
            subtitles.push(DiscoveredSubtitleFile {
                abs_path,
                file_name,
                file_stem,
                ext,
                relative_path,
                parent_rel,
                show_key,
                season_number,
                raw_episode,
                lang,
            });
        }
    }

    Ok(FolderScanRaw {
        root_folder_path: root_str,
        videos,
        subtitles,
        truncated,
        scanned_entries: visited,
    })
}

pub async fn scan_local_video_folder(
    db: &DbHandle,
    input: ScanLocalVideoFolderInput,
) -> Result<ScannedVideoFolderResult, DbError> {
    let folder_path = input.folder_path.clone();
    let FolderScanRaw {
        root_folder_path,
        videos,
        subtitles,
        truncated,
        scanned_entries,
    } = tokio::task::spawn_blocking(move || scan_video_folder_fs(&folder_path))
        .await
        .map_err(|e| DbError::Validation(format!("Video folder scan failed: {e}")))??;

    // Fetch existing Watching works and bound unit media paths for matching
    let (existing_works, imported_unit_by_uri) = db
        .read(|conn| {
            let mut work_stmt = conn.prepare(
                "SELECT uid, title FROM works
                 WHERE category = ?1 AND status = 'Active'
                 ORDER BY updated_at DESC, id DESC",
            )?;
            let mut works_map: HashMap<String, (String, String)> = HashMap::new();
            let work_rows = work_stmt.query_map(params![MediaCategory::Watching.as_str()], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in work_rows {
                let (uid, title) = row?;
                works_map
                    .entry(title.trim().to_lowercase())
                    .or_insert((uid, title));
            }

            let mut unit_stmt = conn.prepare(
                "SELECT uid, media_asset_uri FROM units
                 WHERE media_asset_uri IS NOT NULL AND TRIM(media_asset_uri) != ''",
            )?;
            let mut unit_map: HashMap<String, String> = HashMap::new();
            let unit_rows = unit_stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in unit_rows {
                let (uid, uri) = row?;
                let trimmed = uri.trim();
                if trimmed.is_empty() {
                    continue;
                }
                unit_map
                    .entry(crate::fs_utils::normalize_path_key_for_eq(trimmed))
                    .or_insert_with(|| uid.clone());
                if is_local_filesystem_uri(trimmed) {
                    if let Ok(canon) = crate::fs_utils::canonicalize_clean(Path::new(trimmed)) {
                        unit_map
                            .entry(crate::fs_utils::normalize_path_key_for_eq(
                                &canon.to_string_lossy(),
                            ))
                            .or_insert(uid);
                    }
                }
            }
            Ok((works_map, unit_map))
        })
        .await?;

    let total_video_count = videos.len();
    let total_subtitle_count = subtitles.len();

    // Group video indices by show key
    let mut show_video_indices: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, v) in videos.iter().enumerate() {
        show_video_indices
            .entry(v.show_key.clone())
            .or_default()
            .push(idx);
    }

    // Group subtitle indices by show key; subtitles whose key has no videos go to orphan pool
    let mut show_sub_indices: HashMap<String, Vec<usize>> = HashMap::new();
    let mut orphan_sub_indices: Vec<usize> = Vec::new();
    for (idx, s) in subtitles.iter().enumerate() {
        if show_video_indices.contains_key(&s.show_key) {
            show_sub_indices
                .entry(s.show_key.clone())
                .or_default()
                .push(idx);
        } else {
            orphan_sub_indices.push(idx);
        }
    }

    let mut paired_sub_for_video: HashMap<usize, usize> = HashMap::new();
    let mut used_subs: HashSet<usize> = HashSet::new();

    // Pair subtitles within each show
    for (show_key, v_indices) in &show_video_indices {
        let Some(s_indices) = show_sub_indices.get(show_key) else {
            continue;
        };

        let distinct_seasons: HashSet<i32> = v_indices
            .iter()
            .filter_map(|&vi| videos[vi].season_number)
            .collect();

        // Count how many distinct seasons contain each episode number
        let mut ep_seasons: HashMap<i64, HashSet<Option<i32>>> = HashMap::new();
        for &vi in v_indices {
            if let Some(ep) = videos[vi].raw_episode {
                let ep_key = (ep * 10.0).round() as i64;
                ep_seasons
                    .entry(ep_key)
                    .or_default()
                    .insert(videos[vi].season_number);
            }
        }

        let mut candidates: Vec<(i32, usize, usize)> = Vec::new();
        for &vi in v_indices {
            let v = &videos[vi];
            let ep_collision = v
                .raw_episode
                .and_then(|ep| ep_seasons.get(&((ep * 10.0).round() as i64)))
                .map(|set| set.len() > 1)
                .unwrap_or(false);
            for &si in s_indices {
                if let Some(score) = score_show_subtitle_pair(
                    v,
                    &subtitles[si],
                    v_indices.len(),
                    distinct_seasons.len(),
                    ep_collision,
                ) {
                    candidates.push((score, vi, si));
                }
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
        for (_, vi, si) in candidates {
            if paired_sub_for_video.contains_key(&vi) || used_subs.contains(&si) {
                continue;
            }
            paired_sub_for_video.insert(vi, si);
            used_subs.insert(si);
        }
    }

    // Fallback: pair orphan subtitles (e.g. from root/subs/) by exact/prefix stem match only
    if !orphan_sub_indices.is_empty() {
        let mut candidates: Vec<(i32, usize, usize)> = Vec::new();
        for (vi, v) in videos.iter().enumerate() {
            if paired_sub_for_video.contains_key(&vi) {
                continue;
            }
            for &si in &orphan_sub_indices {
                if used_subs.contains(&si) {
                    continue;
                }
                if let Some(score) = score_orphan_subtitle_pair(v, &subtitles[si]) {
                    candidates.push((score, vi, si));
                }
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
        for (_, vi, si) in candidates {
            if paired_sub_for_video.contains_key(&vi) || used_subs.contains(&si) {
                continue;
            }
            paired_sub_for_video.insert(vi, si);
            used_subs.insert(si);
        }
    }

    let mut shows: Vec<ScannedVideoShow> = Vec::with_capacity(show_video_indices.len());
    for (show_key, mut v_indices) in show_video_indices {
        let first_video = &videos[v_indices[0]];
        let show_folder_path = first_video.show_folder_path.clone();
        let cleaned_title = clean_release_title(&first_video.show_raw_name);
        let suggested_title = if cleaned_title.trim().is_empty() {
            first_video.show_raw_name.clone()
        } else {
            cleaned_title
        };

        let (matched_work_uid, matched_work_title) = existing_works
            .get(&suggested_title.trim().to_lowercase())
            .cloned()
            .map(|(u, t)| (Some(u), Some(t)))
            .unwrap_or((None, None));

        // Sort episodes: positive seasons first (S01, S02...), then undated (None), then specials (S00)
        v_indices.sort_by(|&a, &b| {
            let va = &videos[a];
            let vb = &videos[b];
            let season_key = |s: Option<i32>| match s {
                Some(n) if n > 0 => (0, n),
                None => (1, 0),
                Some(n) => (2, n),
            };
            let ep_key = |e: Option<f64>| match e {
                Some(n) => (0, (n * 100.0).round() as i64),
                None => (1, i64::MAX),
            };
            season_key(va.season_number)
                .cmp(&season_key(vb.season_number))
                .then_with(|| ep_key(va.raw_episode).cmp(&ep_key(vb.raw_episode)))
                .then_with(|| {
                    va.relative_path
                        .to_lowercase()
                        .cmp(&vb.relative_path.to_lowercase())
                })
        });

        let mut episodes: Vec<ScannedVideoEpisode> = Vec::with_capacity(v_indices.len());
        let mut subtitled_count = 0usize;
        for (idx, vi) in v_indices.into_iter().enumerate() {
            let v = &videos[vi];
            let number_label = format_scanned_episode_label(v.season_number, v.raw_episode, idx);
            let title = if v.file_stem.trim().is_empty() {
                number_label.clone()
            } else {
                v.file_stem.trim().to_string()
            };
            let (subtitle_path, subtitle_file_name) = match paired_sub_for_video.get(&vi) {
                Some(&si) => {
                    subtitled_count += 1;
                    (
                        Some(subtitles[si].abs_path.clone()),
                        Some(subtitles[si].file_name.clone()),
                    )
                }
                None => (None, None),
            };
            let already_imported_unit_uid = imported_unit_by_uri
                .get(&crate::fs_utils::normalize_path_key_for_eq(&v.abs_path))
                .or_else(|| {
                    v.canonical_abs_path.as_ref().and_then(|canon| {
                        imported_unit_by_uri
                            .get(&crate::fs_utils::normalize_path_key_for_eq(canon))
                    })
                })
                .cloned();
            episodes.push(ScannedVideoEpisode {
                video_path: v.abs_path.clone(),
                file_name: v.file_name.clone(),
                relative_path: v.relative_path.clone(),
                file_size_bytes: v.file_size_bytes,
                episode_number: v.raw_episode.map(|n| n.floor() as i32),
                season_number: v.season_number,
                number_label,
                title,
                sort_index: idx as i64,
                subtitle_path,
                subtitle_file_name,
                already_imported_unit_uid,
            });
        }

        shows.push(ScannedVideoShow {
            key: show_key,
            suggested_title,
            subcategory: "Anime".to_string(),
            folder_path: show_folder_path,
            matched_work_uid,
            matched_work_title,
            episodes,
            subtitled_count,
        });
    }

    shows.sort_by(|a, b| {
        a.suggested_title
            .to_lowercase()
            .cmp(&b.suggested_title.to_lowercase())
            .then_with(|| a.key.cmp(&b.key))
    });

    let matched_subtitle_count = used_subs.len();
    let mut unmatched_subtitles: Vec<String> = subtitles
        .iter()
        .enumerate()
        .filter(|(idx, _)| !used_subs.contains(idx))
        .map(|(_, s)| s.relative_path.clone())
        .collect();
    unmatched_subtitles.sort();

    Ok(ScannedVideoFolderResult {
        root_folder_path,
        shows,
        total_video_count,
        total_subtitle_count,
        matched_subtitle_count,
        unmatched_subtitles,
        truncated,
        scanned_entries,
    })
}

struct PreparedImportEpisode {
    canonical_video_path: PathBuf,
    canonical_video_str: String,
    raw_video_str: String,
    number_label: String,
    title: String,
    sort_index: i64,
    managed_subtitle: Option<(String, String)>,
}

struct PreparedImportShow {
    work_uid: Option<String>,
    title: String,
    subcategory: String,
    episodes: Vec<PreparedImportEpisode>,
}

fn prepare_scanned_shows_fs(
    media_store: &MediaAssetStore,
    input: ImportScannedVideoShowsInput,
) -> Result<Vec<PreparedImportShow>, DbError> {
    let mut prepared_shows = Vec::new();
    for show in input.shows {
        if show.episodes.is_empty() {
            continue;
        }
        let work_uid = show
            .work_uid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let title = show.title.trim().to_string();
        if work_uid.is_none() && title.is_empty() {
            return Err(DbError::Validation("Show title cannot be empty".into()));
        }
        let subcategory = {
            let s = show.subcategory.trim();
            if s.is_empty() {
                "Anime".to_string()
            } else {
                s.to_string()
            }
        };

        let mut prepared_eps = Vec::with_capacity(show.episodes.len());
        for (idx, ep) in show.episodes.into_iter().enumerate() {
            let raw_trimmed = ep.video_path.trim().to_string();
            if raw_trimmed.is_empty() {
                return Err(DbError::Validation("Episode video path cannot be empty".into()));
            }
            let raw_path = PathBuf::from(&raw_trimmed);
            if !raw_path.is_file() {
                return Err(DbError::Validation(format!(
                    "Video file not found: {}",
                    raw_path.display()
                )));
            }
            if !is_supported_scan_video(&raw_path) {
                return Err(DbError::Validation(format!(
                    "Unsupported video format: {}",
                    raw_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&raw_trimmed)
                )));
            }
            let canonical_video_path =
                crate::fs_utils::canonicalize_clean(&raw_path).unwrap_or(raw_path);
            let canonical_video_str = canonical_video_path.to_string_lossy().to_string();

            let number_label = {
                let s = ep.number_label.trim();
                if s.is_empty() {
                    format!("Ep. {}", idx + 1)
                } else {
                    s.to_string()
                }
            };
            let ep_title = {
                let s = ep.title.trim();
                if s.is_empty() {
                    canonical_video_path
                        .file_stem()
                        .and_then(|st| st.to_str())
                        .map(str::trim)
                        .filter(|st| !st.is_empty())
                        .unwrap_or(&number_label)
                        .to_string()
                } else {
                    s.to_string()
                }
            };

            let managed_subtitle = ep
                .subtitle_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|sub_str| {
                    let sub_path = Path::new(sub_str);
                    if !sub_path.is_file() {
                        return None;
                    }
                    let file_name = sub_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("subtitles.srt")
                        .to_string();
                    normalize_subtitle_ext(&file_name)?;
                    let bytes = std::fs::read(sub_path).ok()?;
                    if bytes.is_empty() || bytes.len() > MAX_SUBTITLE_BYTES {
                        return None;
                    }
                    let (managed_uri, _) =
                        store_managed_subtitle_bytes(media_store, &file_name, &bytes).ok()?;
                    Some((managed_uri, file_name))
                });

            prepared_eps.push(PreparedImportEpisode {
                canonical_video_path,
                canonical_video_str,
                raw_video_str: raw_trimmed,
                number_label,
                title: ep_title,
                sort_index: ep.sort_index,
                managed_subtitle,
            });
        }

        prepared_shows.push(PreparedImportShow {
            work_uid,
            title,
            subcategory,
            episodes: prepared_eps,
        });
    }
    Ok(prepared_shows)
}

fn resolve_available_work_variant(
    conn: &Connection,
    title: &str,
    subcategory: &str,
) -> Result<String, DbError> {
    let exists_empty: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM works WHERE title = ?1 AND variant = '' LIMIT 1",
            params![title],
            |r| r.get(0),
        )
        .optional()?;
    if exists_empty.is_none() {
        return Ok(String::new());
    }
    let base = if subcategory.trim().is_empty() {
        "Watch"
    } else {
        subcategory.trim()
    };
    for attempt in 0..100 {
        let candidate = if attempt == 0 {
            base.to_string()
        } else {
            format!("{base} {}", attempt + 1)
        };
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM works WHERE title = ?1 AND variant = ?2 LIMIT 1",
                params![title, candidate],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(candidate);
        }
    }
    Ok(Uuid::new_v4().to_string())
}

pub async fn import_scanned_video_shows(
    db: &DbHandle,
    media_store: &MediaAssetStore,
    input: ImportScannedVideoShowsInput,
) -> Result<ImportScannedVideoShowsResult, DbError> {
    let store_for_fs = media_store.clone();
    let prepared_shows =
        tokio::task::spawn_blocking(move || prepare_scanned_shows_fs(&store_for_fs, input))
            .await
            .map_err(|e| DbError::Validation(format!("Video import preparation failed: {e}")))??;

    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        let mut show_summaries = Vec::with_capacity(prepared_shows.len());
        let mut total_imported_episodes = 0usize;
        let mut total_updated_episodes = 0usize;
        let mut total_paired_subtitles = 0usize;

        for show in prepared_shows {
            let (target_work_uid, target_work_title) = if let Some(w_uid) = show.work_uid {
                let detail = get_work_detail(conn, &w_uid)?;
                (detail.work.uid, detail.work.title)
            } else {
                let existing: Option<(String, String)> = conn
                    .query_row(
                        "SELECT uid, title FROM works
                         WHERE LOWER(TRIM(title)) = LOWER(?1)
                           AND variant = ''
                           AND category = ?2
                           AND status = 'Active'
                         LIMIT 1",
                        params![show.title, MediaCategory::Watching.as_str()],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((uid, title)) = existing {
                    (uid, title)
                } else {
                    let variant =
                        resolve_available_work_variant(conn, &show.title, &show.subcategory)?;
                    let created = create_work(
                        conn,
                        &device_id,
                        CreateWorkInput {
                            title: show.title.clone(),
                            variant,
                            category: MediaCategory::Watching,
                            subcategory: show.subcategory.clone(),
                            status: WorkStatus::Active,
                            tracking_status: TrackingStatus::Ongoing,
                            language: "ja".to_string(),
                            description: String::new(),
                            cover_blob_sha256: None,
                            character_count_target: 0,
                            unit_count_target: 0,
                            extra_data: BTreeMap::new(),
                            tag_uids: Vec::new(),
                            series_uid: None,
                            series_order: None,
                            series_label: String::new(),
                        },
                    )?;
                    (created.work.uid, created.work.title)
                }
            };

            let detail = get_work_detail(conn, &target_work_uid)?;
            let mut existing_by_uri: HashMap<String, Unit> = HashMap::new();
            let mut occupied_keys: HashMap<(String, String), String> = HashMap::new();
            for u in &detail.units {
                if u.unit_kind == UnitKind::Episode {
                    occupied_keys.insert(
                        (u.number_label.clone(), u.title.clone()),
                        u.uid.clone(),
                    );
                }
                if let Some(uri) = u.media_asset_uri.as_deref() {
                    let trimmed = uri.trim();
                    if !trimmed.is_empty() {
                        existing_by_uri.insert(
                            crate::fs_utils::normalize_path_key_for_eq(trimmed),
                            u.clone(),
                        );
                        if is_local_filesystem_uri(trimmed) {
                            if let Ok(canon) =
                                crate::fs_utils::canonicalize_clean(Path::new(trimmed))
                            {
                                existing_by_uri
                                    .entry(crate::fs_utils::normalize_path_key_for_eq(
                                        &canon.to_string_lossy(),
                                    ))
                                    .or_insert_with(|| u.clone());
                            }
                        }
                    }
                }
            }

            let mut imported_episodes = 0usize;
            let mut updated_episodes = 0usize;
            let mut paired_subtitles = 0usize;
            let mut first_unit_uid: Option<String> = None;

            for ep in show.episodes {
                let existing_match = existing_by_uri
                    .get(&crate::fs_utils::normalize_path_key_for_eq(
                        &ep.canonical_video_str,
                    ))
                    .or_else(|| {
                        existing_by_uri.get(&crate::fs_utils::normalize_path_key_for_eq(
                            &ep.raw_video_str,
                        ))
                    })
                    .cloned();

                let unit = if let Some(existing) = existing_match {
                    let mut final_title = ep.title.clone();
                    if let Some(owner_uid) =
                        occupied_keys.get(&(ep.number_label.clone(), final_title.clone()))
                    {
                        if owner_uid != &existing.uid {
                            let mut suffix = 2usize;
                            loop {
                                let cand = format!("{} ({suffix})", ep.title);
                                if occupied_keys
                                    .get(&(ep.number_label.clone(), cand.clone()))
                                    .map(|o| o == &existing.uid)
                                    .unwrap_or(true)
                                {
                                    final_title = cand;
                                    break;
                                }
                                suffix += 1;
                            }
                        }
                    }

                    occupied_keys.remove(&(existing.number_label.clone(), existing.title.clone()));
                    let updated = upsert_unit(
                        conn,
                        &device_id,
                        UpsertUnitInput {
                            uid: Some(existing.uid.clone()),
                            work_uid: target_work_uid.clone(),
                            unit_kind: UnitKind::Episode,
                            sort_index: ep.sort_index,
                            number_label: ep.number_label.clone(),
                            title: final_title.clone(),
                            character_count: existing.character_count,
                            page_count: existing.page_count,
                            duration_seconds: existing.duration_seconds,
                            cover_blob_sha256: existing.cover_blob_sha256.clone(),
                            tracking_status: existing.tracking_status,
                        },
                    )?;
                    let bound = bind_unit_local_path_conn(
                        conn,
                        &device_id,
                        &updated.uid,
                        &ep.canonical_video_path,
                        existing.media_asset_sha256.as_deref(),
                    )?;
                    occupied_keys.insert(
                        (bound.number_label.clone(), bound.title.clone()),
                        bound.uid.clone(),
                    );
                    existing_by_uri.insert(ep.canonical_video_str.clone(), bound.clone());
                    updated_episodes += 1;
                    bound
                } else {
                    let mut final_title = ep.title.clone();
                    if occupied_keys.contains_key(&(ep.number_label.clone(), final_title.clone())) {
                        let mut suffix = 2usize;
                        loop {
                            let cand = format!("{} ({suffix})", ep.title);
                            if !occupied_keys.contains_key(&(ep.number_label.clone(), cand.clone()))
                            {
                                final_title = cand;
                                break;
                            }
                            suffix += 1;
                        }
                    }

                    let created = upsert_unit(
                        conn,
                        &device_id,
                        UpsertUnitInput {
                            uid: None,
                            work_uid: target_work_uid.clone(),
                            unit_kind: UnitKind::Episode,
                            sort_index: ep.sort_index,
                            number_label: ep.number_label.clone(),
                            title: final_title,
                            character_count: 0,
                            page_count: 0,
                            duration_seconds: 0,
                            cover_blob_sha256: None,
                            tracking_status: TrackingStatus::Ongoing,
                        },
                    )?;
                    let bound = bind_unit_local_path_conn(
                        conn,
                        &device_id,
                        &created.uid,
                        &ep.canonical_video_path,
                        None,
                    )?;
                    occupied_keys.insert(
                        (bound.number_label.clone(), bound.title.clone()),
                        bound.uid.clone(),
                    );
                    existing_by_uri.insert(ep.canonical_video_str.clone(), bound.clone());
                    imported_episodes += 1;
                    bound
                };

                if first_unit_uid.is_none() {
                    first_unit_uid = Some(unit.uid.clone());
                }

                if let Some((managed_sub_uri, display_name)) = ep.managed_subtitle {
                    update_unit_subtitle_uri(
                        conn,
                        &device_id,
                        &unit.uid,
                        Some(managed_sub_uri),
                        Some(display_name),
                    )?;
                    paired_subtitles += 1;
                }
            }

            // Bump work updated_at so newly imported/updated shows surface immediately on Watch
            let now = chrono::Utc::now().timestamp_millis();
            conn.execute(
                "UPDATE works SET updated_at = ?1, updated_by_device_id = ?2 WHERE uid = ?3",
                params![now, device_id, target_work_uid],
            )?;

            total_imported_episodes += imported_episodes;
            total_updated_episodes += updated_episodes;
            total_paired_subtitles += paired_subtitles;
            show_summaries.push(ImportedScannedShowSummary {
                work_uid: target_work_uid,
                title: target_work_title,
                imported_episodes,
                updated_episodes,
                paired_subtitles,
                first_unit_uid,
            });
        }

        Ok(ImportScannedVideoShowsResult {
            shows: show_summaries,
            total_imported_episodes,
            total_updated_episodes,
            total_paired_subtitles,
        })
    })
    .await
}

// =========================================================================
// yt-dlp Runner (Inspect, Stream URL Resolution, Stream/Download Import)
// =========================================================================

pub async fn check_ytdlp_status() -> YtdlpStatus {
    match run_ytdlp(vec!["--version".to_string()], 5).await {
        Ok(output) if output.status.success() => {
            let ver = String::from_utf8_lossy(&output.stdout).trim().to_string();
            YtdlpStatus {
                available: true,
                version: (!ver.is_empty()).then_some(ver),
                error: None,
            }
        }
        Ok(output) => YtdlpStatus {
            available: false,
            version: None,
            error: Some(format!("yt-dlp exited with status {}", output.status)),
        },
        Err(e) => YtdlpStatus {
            available: false,
            version: None,
            error: Some(e.to_string()),
        },
    }
}

pub async fn inspect_youtube_url(raw_url: &str) -> Result<YoutubeInspectResult, DbError> {
    let url = validate_video_url(raw_url)?;
    let output = run_ytdlp(
        vec![
            "--dump-single-json".to_string(),
            "--skip-download".to_string(),
            "--no-playlist".to_string(),
            "--no-warnings".to_string(),
            "--".to_string(),
            url.clone(),
        ],
        YTDLP_INSPECT_TIMEOUT_SECS,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(DbError::Validation(format!(
            "yt-dlp failed to inspect URL: {}",
            stderr.lines().last().unwrap_or("unknown error")
        )));
    }

    let val: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| DbError::Validation(format!("Invalid JSON from yt-dlp: {e}")))?;

    let video_id = val
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("video")
        .to_string();
    let title = val
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("YouTube Video")
        .trim()
        .to_string();
    let channel = val
        .get("channel")
        .or_else(|| val.get("uploader"))
        .and_then(|v| v.as_str())
        .unwrap_or("YouTube")
        .trim()
        .to_string();
    let duration_seconds = val
        .get("duration")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let thumbnail_url = val
        .get("thumbnail")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let webpage_url = val
        .get("webpage_url")
        .and_then(|v| v.as_str())
        .unwrap_or(&url)
        .to_string();

    let mut available_ja_langs = Vec::new();
    let mut manual_ja_subs = false;
    if let Some(subs) = val.get("subtitles").and_then(|v| v.as_object()) {
        for lang in subs.keys() {
            if lang == "ja" || lang.starts_with("ja-") || lang.starts_with("ja_") {
                manual_ja_subs = true;
                available_ja_langs.push(format!("{lang} (manual)"));
            }
        }
    }
    let mut auto_ja_subs = false;
    if let Some(auto) = val.get("automatic_captions").and_then(|v| v.as_object()) {
        for lang in auto.keys() {
            if lang == "ja" || lang.starts_with("ja-") || lang.starts_with("ja_") {
                auto_ja_subs = true;
                available_ja_langs.push(format!("{lang} (auto)"));
            }
        }
    }

    let live_status = val
        .get("live_status")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let is_live = compute_youtube_is_live(
        val.get("is_live").and_then(|v| v.as_bool()),
        live_status.as_deref(),
    );

    Ok(YoutubeInspectResult {
        video_id,
        title,
        channel,
        duration_seconds,
        thumbnail_url,
        webpage_url,
        manual_ja_subs,
        auto_ja_subs,
        available_ja_langs,
        is_live,
        live_status,
    })
}

/// Determines whether a YouTube video is currently live.
/// Ended or post-live streams (`was_live`, `post_live`, `not_live`) are VODs
/// even if yt-dlp or a `/live/` URL still carries a stale `is_live: true` flag.
pub(crate) fn compute_youtube_is_live(
    raw_is_live: Option<bool>,
    live_status: Option<&str>,
) -> bool {
    match live_status
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("was_live" | "not_live" | "post_live") => false,
        Some("is_live") => true,
        _ => raw_is_live.unwrap_or(false),
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedYoutubeStream {
    pub stream_url: String,
    pub audio_url: Option<String>,
    pub user_agent: Option<String>,
    pub http_headers: HashMap<String, String>,
    pub cookies: Option<String>,
    pub is_live: bool,
    pub live_status: Option<String>,
    pub video_id: Option<String>,
    pub available_qualities: Vec<u32>,
    pub active_quality: Option<u32>,
}

#[derive(Debug, Clone)]
struct YoutubeFormatEntry {
    format_id: Option<String>,
    url: String,
    height: Option<u32>,
    vcodec: Option<String>,
    acodec: Option<String>,
    ext: Option<String>,
    protocol: Option<String>,
    tbr: f64,
    abr: f64,
    http_headers: HashMap<String, String>,
    cookies: Option<String>,
}

#[derive(Debug, Clone)]
struct YoutubeFormatCatalog {
    video_id: Option<String>,
    is_live: bool,
    live_status: Option<String>,
    formats: Vec<YoutubeFormatEntry>,
    requested_format_ids: HashSet<String>,
    fallback_url: Option<String>,
    fallback_headers: HashMap<String, String>,
    fallback_cookies: Option<String>,
    warnings: Vec<String>,
    fetched_at: std::time::Instant,
}

const YOUTUBE_CATALOG_CACHE_TTL_SECS: u64 = 10 * 60;
const YOUTUBE_LIVE_CATALOG_CACHE_TTL_SECS: u64 = 60;
const DEFAULT_AUTO_YOUTUBE_MAX_HEIGHT: u32 = 1080;
const MAX_YOUTUBE_PROBE_CANDIDATES: usize = 6;
const YOUTUBE_PROBE_TIMEOUT_SECS: u64 = 5;

fn youtube_catalog_cache() -> &'static std::sync::Mutex<HashMap<String, YoutubeFormatCatalog>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, YoutubeFormatCatalog>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn youtube_probe_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(YOUTUBE_PROBE_TIMEOUT_SECS))
            .connect_timeout(Duration::from_secs(YOUTUBE_PROBE_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn catalog_cache_ttl_secs(entry: &YoutubeFormatCatalog) -> u64 {
    if entry.is_live {
        YOUTUBE_LIVE_CATALOG_CACHE_TTL_SECS
    } else {
        YOUTUBE_CATALOG_CACHE_TTL_SECS
    }
}

fn is_valid_codec(codec: Option<&str>) -> bool {
    matches!(codec.map(str::trim), Some(c) if !c.is_empty() && !c.eq_ignore_ascii_case("none"))
}

fn is_hls_protocol(protocol: Option<&str>) -> bool {
    let Some(p) = protocol.map(str::trim) else {
        return false;
    };
    let lower = p.to_ascii_lowercase();
    lower == "m3u8" || lower == "m3u8_native" || lower.starts_with("m3u8")
}

fn is_direct_http_protocol(protocol: Option<&str>) -> bool {
    match protocol.map(str::trim) {
        None | Some("") => true,
        Some(p) => p.eq_ignore_ascii_case("https") || p.eq_ignore_ascii_case("http"),
    }
}

/// Only allow protocols that `libmpv` / HTML5 `<video>` can open directly from a
/// single URL (`http`, `https`, `m3u8`, `m3u8_native`). Rejects `mhtml`
/// storyboards, `http_dash_segments` fragment manifests (which require EDL
/// assembly), and YouTube `sabr` entries that FFmpeg cannot decode directly.
fn is_playable_protocol(protocol: Option<&str>) -> bool {
    is_direct_http_protocol(protocol) || is_hls_protocol(protocol)
}

/// Prefer hardware-decodable codecs (H.264 `avc1` / VP9 `vp09`/`vp9`) over
/// software-heavy AV1 (`av01`) at the same resolution so mid-range GPUs don't
/// stall on AV1 decode and trigger cache rebuffering.
fn video_codec_tier(vcodec: Option<&str>) -> u8 {
    let Some(raw) = vcodec.map(str::trim) else {
        return 1;
    };
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("avc") || lower.starts_with("h264") {
        3
    } else if lower.starts_with("vp9") || lower.starts_with("vp09") || lower.starts_with("vp8") {
        2
    } else if lower.starts_with("av01") || lower.starts_with("av1") {
        0
    } else {
        1
    }
}

fn extract_http_headers(obj: &serde_json::Value) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(map) = obj.get("http_headers").and_then(|v| v.as_object()) {
        for (k, v) in map {
            if let Some(val) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.insert(k.trim().to_string(), val.to_string());
            }
        }
    }
    out
}

fn extract_cookies_field(obj: &serde_json::Value) -> Option<String> {
    obj.get("cookies")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn header_user_agent(headers: &HashMap<String, String>) -> Option<&str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.as_str())
}

fn split_user_agent_and_headers(
    raw: &HashMap<String, String>,
) -> (Option<String>, HashMap<String, String>) {
    let mut user_agent: Option<String> = None;
    let mut rest = HashMap::new();
    for (k, v) in raw {
        if k.eq_ignore_ascii_case("user-agent") {
            user_agent = Some(v.clone());
        } else if !k.eq_ignore_ascii_case("referer") {
            rest.insert(k.clone(), v.clone());
        }
    }
    (user_agent, rest)
}

fn parse_ytdlp_warnings(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            lower.starts_with("warning:") || lower.starts_with("error:")
        })
        .map(ToString::to_string)
        .take(12)
        .collect()
}

fn summarize_ytdlp_warnings(warnings: &[String]) -> Option<String> {
    let joined = warnings.join("\n").to_ascii_lowercase();
    if joined.is_empty() {
        return None;
    }
    let mut hints: Vec<&str> = Vec::new();
    if joined.contains("no supported javascript runtime")
        || joined.contains("n challenge solving failed")
        || joined.contains("signature solving failed")
        || joined.contains("js challenge")
    {
        hints.push(
            "yt-dlp could not solve YouTube's JavaScript challenge — install deno (or node) and update yt-dlp",
        );
    }
    if joined.contains("sabr") {
        hints.push("YouTube forced SABR streaming for some clients — update yt-dlp to the latest release");
    }
    if joined.contains("sign in to confirm")
        || joined.contains("cookies")
        || joined.contains("not a bot")
    {
        hints.push(
            "YouTube requested account verification — configure or refresh YouTube cookies in Import Video",
        );
    }
    if !hints.is_empty() {
        return Some(hints.join("; "));
    }
    warnings.last().cloned()
}

fn parse_youtube_format_catalog(
    json: &serde_json::Value,
    fallback_vid: Option<String>,
) -> YoutubeFormatCatalog {
    let raw_id = json
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "NA")
        .map(ToString::to_string)
        .or(fallback_vid);
    let live_status = json
        .get("live_status")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "NA")
        .map(ToString::to_string);
    let is_live = compute_youtube_is_live(
        json.get("is_live").and_then(|v| v.as_bool()),
        live_status.as_deref(),
    );
    let fallback_url = json
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(ToString::to_string);
    let fallback_headers = extract_http_headers(json);
    let fallback_cookies = extract_cookies_field(json);

    let mut requested_format_ids = HashSet::new();
    for key in ["requested_formats", "requested_downloads"] {
        if let Some(arr) = json.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(fid) = item
                    .get("format_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    requested_format_ids.insert(fid.to_string());
                }
            }
        }
    }
    if let Some(fid) = json
        .get("format_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        for part in fid.split('+') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                requested_format_ids.insert(trimmed.to_string());
            }
        }
    }

    let mut formats = Vec::new();
    if let Some(arr) = json.get("formats").and_then(|v| v.as_array()) {
        for f in arr {
            if f.get("has_drm").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            let Some(url) = f
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            else {
                continue;
            };
            let protocol = f
                .get("protocol")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            if !is_playable_protocol(protocol.as_deref()) {
                continue;
            }
            // Non-HLS fragmented entries require DASH segment/EDL assembly and
            // fail with `loading failed` if handed directly as a raw URL to libmpv.
            if !is_hls_protocol(protocol.as_deref())
                && f.get("fragments")
                    .and_then(|v| v.as_array())
                    .is_some_and(|a| !a.is_empty())
            {
                continue;
            }
            let format_id = f
                .get("format_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let height = f
                .get("height")
                .and_then(|v| v.as_u64())
                .and_then(|h| u32::try_from(h).ok())
                .filter(|h| *h > 0);
            let vcodec = f
                .get("vcodec")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let acodec = f
                .get("acodec")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let ext = f
                .get("ext")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let tbr = f
                .get("tbr")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite())
                .unwrap_or(0.0);
            let abr = f
                .get("abr")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite())
                .unwrap_or(tbr);
            let mut http_headers = extract_http_headers(f);
            if http_headers.is_empty() && !fallback_headers.is_empty() {
                http_headers = fallback_headers.clone();
            }
            let cookies = extract_cookies_field(f).or_else(|| fallback_cookies.clone());
            formats.push(YoutubeFormatEntry {
                format_id,
                url: url.to_string(),
                height,
                vcodec,
                acodec,
                ext,
                protocol,
                tbr,
                abr,
                http_headers,
                cookies,
            });
        }
    }

    YoutubeFormatCatalog {
        video_id: raw_id,
        is_live,
        live_status,
        formats,
        requested_format_ids,
        fallback_url,
        fallback_headers,
        fallback_cookies,
        warnings: Vec::new(),
        fetched_at: std::time::Instant::now(),
    }
}

fn pick_best_audio_for_video<'a>(
    audio_formats: &[&'a YoutubeFormatEntry],
    preferred_ua: Option<&str>,
    requested_ids: &HashSet<String>,
) -> Option<&'a YoutubeFormatEntry> {
    audio_formats.iter().copied().max_by(|a, b| {
        let a_direct = is_direct_http_protocol(a.protocol.as_deref());
        let b_direct = is_direct_http_protocol(b.protocol.as_deref());
        let a_ua_match = preferred_ua
            .is_some_and(|ua| header_user_agent(&a.http_headers) == Some(ua));
        let b_ua_match = preferred_ua
            .is_some_and(|ua| header_user_agent(&b.http_headers) == Some(ua));
        let a_req = a
            .format_id
            .as_deref()
            .is_some_and(|id| requested_ids.contains(id));
        let b_req = b
            .format_id
            .as_deref()
            .is_some_and(|id| requested_ids.contains(id));
        a_direct
            .cmp(&b_direct)
            .then_with(|| a_ua_match.cmp(&b_ua_match))
            .then_with(|| a_req.cmp(&b_req))
            .then_with(|| a.abr.total_cmp(&b.abr))
            .then_with(|| a.tbr.total_cmp(&b.tbr))
    })
}

fn build_resolved_stream(
    catalog: &YoutubeFormatCatalog,
    video: &YoutubeFormatEntry,
    audio: Option<&YoutubeFormatEntry>,
    available_qualities: &[u32],
    active_quality: Option<u32>,
) -> ResolvedYoutubeStream {
    let (user_agent, http_headers) = split_user_agent_and_headers(&video.http_headers);
    let cookies = video
        .cookies
        .clone()
        .or_else(|| audio.and_then(|a| a.cookies.clone()))
        .or_else(|| catalog.fallback_cookies.clone());
    ResolvedYoutubeStream {
        stream_url: video.url.clone(),
        audio_url: audio.map(|a| a.url.clone()),
        user_agent,
        http_headers,
        cookies,
        is_live: catalog.is_live,
        live_status: catalog.live_status.clone(),
        video_id: catalog.video_id.clone(),
        available_qualities: available_qualities.to_vec(),
        active_quality,
    }
}

fn select_youtube_format_candidates(
    catalog: &YoutubeFormatCatalog,
    max_height: Option<u32>,
    allow_split_audio: bool,
) -> Vec<ResolvedYoutubeStream> {
    let audio_formats: Vec<&YoutubeFormatEntry> = catalog
        .formats
        .iter()
        .filter(|f| !is_valid_codec(f.vcodec.as_deref()) && is_valid_codec(f.acodec.as_deref()))
        .collect();

    let mut muxed: Vec<&YoutubeFormatEntry> = catalog
        .formats
        .iter()
        .filter(|f| is_valid_codec(f.vcodec.as_deref()) && is_valid_codec(f.acodec.as_deref()))
        .collect();

    // For active livestreams, prefer single-connection muxed HLS streams when
    // available so libmpv doesn't have to keep two live DASH connections in sync.
    let can_use_split =
        allow_split_audio && !audio_formats.is_empty() && !(catalog.is_live && !muxed.is_empty());

    let mut video_only: Vec<&YoutubeFormatEntry> = if can_use_split {
        catalog
            .formats
            .iter()
            .filter(|f| is_valid_codec(f.vcodec.as_deref()) && !is_valid_codec(f.acodec.as_deref()))
            .collect()
    } else {
        Vec::new()
    };

    // Prefer direct HTTPS (for VODs), yt-dlp's own requested_formats hint,
    // hardware-friendly codecs (H.264/VP9 over AV1), mp4 container, and higher
    // bitrate within the same height.
    let format_rank = |f: &&YoutubeFormatEntry| {
        let is_mp4 = f.ext.as_deref() == Some("mp4");
        let is_direct = is_direct_http_protocol(f.protocol.as_deref());
        let is_requested = f
            .format_id
            .as_deref()
            .is_some_and(|id| catalog.requested_format_ids.contains(id));
        let codec_tier = video_codec_tier(f.vcodec.as_deref());
        (is_direct, is_requested, codec_tier, is_mp4, (f.tbr * 100.0) as i64)
    };
    muxed.sort_by_key(|f| format_rank(f));
    video_only.sort_by_key(|f| format_rank(f));

    let mut height_set = std::collections::BTreeSet::new();
    for f in &muxed {
        if let Some(h) = f.height {
            height_set.insert(h);
        }
    }
    for f in &video_only {
        if let Some(h) = f.height {
            height_set.insert(h);
        }
    }
    let available_qualities: Vec<u32> = height_set.iter().copied().rev().collect();

    // Default "Auto" (`max_height == None`) caps at 1080p to prevent pulling
    // 4K/8K high-bitrate streams on open while still exposing 1440p/2160p in
    // `available_qualities` for explicit user selection.
    let effective_cap = max_height.or(Some(DEFAULT_AUTO_YOUTUBE_MAX_HEIGHT));
    let target_height: Option<u32> = if available_qualities.is_empty() {
        None
    } else if let Some(cap) = effective_cap {
        available_qualities
            .iter()
            .copied()
            .find(|h| *h <= cap)
            .or_else(|| available_qualities.last().copied())
    } else {
        available_qualities.first().copied()
    };

    let mut candidates: Vec<ResolvedYoutubeStream> = Vec::new();
    let mut seen: HashSet<(String, Option<String>)> = HashSet::new();
    let mut push_candidate = |stream: ResolvedYoutubeStream| {
        if candidates.len() >= MAX_YOUTUBE_PROBE_CANDIDATES {
            return;
        }
        let key = (stream.stream_url.clone(), stream.audio_url.clone());
        if seen.insert(key) {
            candidates.push(stream);
        }
    };

    if let Some(h) = target_height {
        if catalog.is_live {
            // Active livestream: prefer muxed (typically HLS) at target height first.
            for m in muxed.iter().rev().filter(|f| f.height == Some(h)) {
                push_candidate(build_resolved_stream(
                    catalog,
                    m,
                    None,
                    &available_qualities,
                    Some(h),
                ));
            }
            for v in video_only.iter().rev().filter(|f| f.height == Some(h)) {
                if let Some(a) = pick_best_audio_for_video(
                    &audio_formats,
                    header_user_agent(&v.http_headers),
                    &catalog.requested_format_ids,
                ) {
                    push_candidate(build_resolved_stream(
                        catalog,
                        v,
                        Some(a),
                        &available_qualities,
                        Some(h),
                    ));
                }
            }
        } else {
            // VOD: prefer direct HTTPS (muxed first, then split DASH) BEFORE HLS
            // (`m3u8_native`), because YouTube's `web_safari` HLS muxed streams
            // frequently return HTTP 403 Forbidden in FFmpeg/libmpv while direct
            // HTTPS DASH streams succeed.
            for m in muxed
                .iter()
                .rev()
                .filter(|f| f.height == Some(h) && is_direct_http_protocol(f.protocol.as_deref()))
            {
                push_candidate(build_resolved_stream(
                    catalog,
                    m,
                    None,
                    &available_qualities,
                    Some(h),
                ));
            }
            for v in video_only
                .iter()
                .rev()
                .filter(|f| f.height == Some(h) && is_direct_http_protocol(f.protocol.as_deref()))
            {
                if let Some(a) = pick_best_audio_for_video(
                    &audio_formats,
                    header_user_agent(&v.http_headers),
                    &catalog.requested_format_ids,
                ) {
                    push_candidate(build_resolved_stream(
                        catalog,
                        v,
                        Some(a),
                        &available_qualities,
                        Some(h),
                    ));
                }
            }
            // HLS fallback at target height if no direct HTTPS format succeeded.
            for m in muxed
                .iter()
                .rev()
                .filter(|f| f.height == Some(h) && !is_direct_http_protocol(f.protocol.as_deref()))
            {
                push_candidate(build_resolved_stream(
                    catalog,
                    m,
                    None,
                    &available_qualities,
                    Some(h),
                ));
            }
            for v in video_only
                .iter()
                .rev()
                .filter(|f| f.height == Some(h) && !is_direct_http_protocol(f.protocol.as_deref()))
            {
                if let Some(a) = pick_best_audio_for_video(
                    &audio_formats,
                    header_user_agent(&v.http_headers),
                    &catalog.requested_format_ids,
                ) {
                    push_candidate(build_resolved_stream(
                        catalog,
                        v,
                        Some(a),
                        &available_qualities,
                        Some(h),
                    ));
                }
            }
        }
    }

    // Lower-height direct progressive fallback (e.g. format 18 360p/720p muxed MP4)
    // is the most reliable fallback when high-resolution DASH/HLS streams return 403.
    for m in muxed
        .iter()
        .rev()
        .filter(|f| is_direct_http_protocol(f.protocol.as_deref()))
    {
        push_candidate(build_resolved_stream(
            catalog,
            m,
            None,
            &available_qualities,
            m.height,
        ));
    }

    // Any remaining muxed formats (e.g. lower-height HLS).
    for m in muxed.iter().rev() {
        push_candidate(build_resolved_stream(
            catalog,
            m,
            None,
            &available_qualities,
            m.height,
        ));
    }

    // Lower-height split video+audio fallback if muxed streams were unavailable or rejected.
    if allow_split_audio {
        for v in video_only.iter().rev() {
            if let Some(a) = pick_best_audio_for_video(
                &audio_formats,
                header_user_agent(&v.http_headers),
                &catalog.requested_format_ids,
            ) {
                push_candidate(build_resolved_stream(
                    catalog,
                    v,
                    Some(a),
                    &available_qualities,
                    v.height,
                ));
            }
        }
    }

    if let Some(url) = catalog.fallback_url.as_ref() {
        let (user_agent, http_headers) = split_user_agent_and_headers(&catalog.fallback_headers);
        push_candidate(ResolvedYoutubeStream {
            stream_url: url.clone(),
            audio_url: None,
            user_agent,
            http_headers,
            cookies: catalog.fallback_cookies.clone(),
            is_live: catalog.is_live,
            live_status: catalog.live_status.clone(),
            video_id: catalog.video_id.clone(),
            available_qualities,
            active_quality: None,
        });
    }

    candidates
}

#[cfg(test)]
fn select_youtube_format(
    catalog: &YoutubeFormatCatalog,
    max_height: Option<u32>,
    allow_split_audio: bool,
) -> Option<ResolvedYoutubeStream> {
    select_youtube_format_candidates(catalog, max_height, allow_split_audio)
        .into_iter()
        .next()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeOutcome {
    Playable,
    Rejected(u16),
    Inconclusive,
}

async fn probe_single_stream_url(
    client: &reqwest::Client,
    url: &str,
    user_agent: Option<&str>,
    referer: Option<&str>,
    cookies: Option<&str>,
) -> ProbeOutcome {
    let mut req = client.get(url).header(reqwest::header::RANGE, "bytes=0-1");
    if let Some(ua) = user_agent.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::USER_AGENT, ua);
    }
    if let Some(r) = referer.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::REFERER, r);
    }
    if let Some(cookie_val) = cookies.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::COOKIE, cookie_val);
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            // Drop response immediately without reading the full body.
            drop(resp);
            if (200..300).contains(&status) || status == 416 {
                ProbeOutcome::Playable
            } else if matches!(status, 400 | 401 | 403 | 404 | 410) {
                ProbeOutcome::Rejected(status)
            } else {
                ProbeOutcome::Inconclusive
            }
        }
        Err(_) => ProbeOutcome::Inconclusive,
    }
}

#[derive(Debug)]
enum CandidatePick {
    Selected(Box<ResolvedYoutubeStream>),
    AllRejected { last_status: u16 },
    Empty,
}

async fn pick_playable_youtube_candidate(
    client: &reqwest::Client,
    candidates: &[ResolvedYoutubeStream],
    referer: Option<&str>,
) -> CandidatePick {
    if candidates.is_empty() {
        return CandidatePick::Empty;
    }
    let mut last_rejected_status: Option<u16> = None;
    for candidate in candidates {
        let cookie_header = candidate.cookies.as_deref().or_else(|| {
            candidate
                .http_headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("cookie"))
                .map(|(_, v)| v.as_str())
        });
        let video_probe = probe_single_stream_url(
            client,
            &candidate.stream_url,
            candidate.user_agent.as_deref(),
            referer,
            cookie_header,
        )
        .await;
        match video_probe {
            ProbeOutcome::Rejected(status) => {
                eprintln!(
                    "[kyaru:youtube] stream candidate ({:?}p) rejected with HTTP {status}; trying fallback",
                    candidate.active_quality
                );
                last_rejected_status = Some(status);
                continue;
            }
            ProbeOutcome::Playable | ProbeOutcome::Inconclusive => {}
        }
        if let Some(aurl) = candidate.audio_url.as_deref() {
            let audio_probe = probe_single_stream_url(
                client,
                aurl,
                candidate.user_agent.as_deref(),
                referer,
                cookie_header,
            )
            .await;
            if let ProbeOutcome::Rejected(status) = audio_probe {
                eprintln!(
                    "[kyaru:youtube] split audio candidate ({:?}p) rejected with HTTP {status}; trying fallback",
                    candidate.active_quality
                );
                last_rejected_status = Some(status);
                continue;
            }
        }
        return CandidatePick::Selected(Box::new(candidate.clone()));
    }
    match last_rejected_status {
        Some(status) => CandidatePick::AllRejected {
            last_status: status,
        },
        None => CandidatePick::Empty,
    }
}

fn format_youtube_rejected_error(status: u16, warnings: &[String]) -> DbError {
    let base = if status == 403 {
        "YouTube rejected the video stream (HTTP 403 Forbidden)".to_string()
    } else {
        format!("YouTube stream URL failed with HTTP {status}")
    };
    if let Some(hint) = summarize_ytdlp_warnings(warnings) {
        DbError::Validation(format!("{base}. {hint}."))
    } else if status == 403 {
        DbError::Validation(format!(
            "{base}. Try updating yt-dlp, ensuring a JS runtime (deno/node) is installed, or configuring/clearing YouTube cookies in Import Video."
        ))
    } else {
        DbError::Validation(base)
    }
}

pub fn invalidate_youtube_catalog_cache(raw_url: Option<&str>) {
    if let Ok(mut cache) = youtube_catalog_cache().lock() {
        match raw_url {
            Some(url) => {
                cache.remove(url);
                if let Ok(validated) = validate_video_url(url) {
                    cache.remove(&validated);
                }
            }
            None => cache.clear(),
        }
    }
}

async fn fetch_youtube_format_catalog(
    url: &str,
    fallback_vid: Option<String>,
    force_refresh: bool,
) -> Result<(YoutubeFormatCatalog, bool), DbError> {
    if !force_refresh {
        if let Ok(cache) = youtube_catalog_cache().lock() {
            if let Some(entry) = cache.get(url) {
                if entry.fetched_at.elapsed().as_secs() < catalog_cache_ttl_secs(entry) {
                    return Ok((entry.clone(), true));
                }
            }
        }
    } else if let Ok(mut cache) = youtube_catalog_cache().lock() {
        cache.remove(url);
    }

    let output = run_ytdlp(
        vec![
            "-J".to_string(),
            "--no-playlist".to_string(),
            "--".to_string(),
            url.to_string(),
        ],
        YTDLP_INSPECT_TIMEOUT_SECS,
    )
    .await?;

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(DbError::Validation(format!(
            "yt-dlp failed to inspect stream formats: {}",
            stderr.lines().last().unwrap_or("unknown error")
        )));
    }

    let json: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|e| {
        DbError::Validation(format!("Failed to parse yt-dlp JSON output: {e}"))
    })?;
    let mut catalog = parse_youtube_format_catalog(&json, fallback_vid);
    catalog.warnings = parse_ytdlp_warnings(&stderr);
    if !catalog.warnings.is_empty() {
        for w in &catalog.warnings {
            eprintln!("[kyaru:yt-dlp] {w}");
        }
    }
    if let Ok(mut cache) = youtube_catalog_cache().lock() {
        cache.retain(|_, v| v.fetched_at.elapsed().as_secs() < catalog_cache_ttl_secs(v));
        cache.insert(url.to_string(), catalog.clone());
    }
    Ok((catalog, false))
}

pub async fn resolve_youtube_stream_info(
    raw_url: &str,
    max_height: Option<u32>,
    allow_split_audio: bool,
) -> Result<ResolvedYoutubeStream, DbError> {
    resolve_youtube_stream_info_with_options(raw_url, max_height, allow_split_audio, false).await
}

pub async fn resolve_youtube_stream_info_with_options(
    raw_url: &str,
    max_height: Option<u32>,
    allow_split_audio: bool,
    force_refresh: bool,
) -> Result<ResolvedYoutubeStream, DbError> {
    let url = validate_video_url(raw_url)?;
    let fallback_vid = crate::youtube_chat::extract_youtube_video_id(&url);
    let referer = fallback_vid
        .as_deref()
        .map(|id| format!("https://www.youtube.com/watch?v={id}"));
    let probe_client = youtube_probe_client();

    let mut last_catalog_rejection: Option<(u16, Vec<String>)> = None;
    let mut refresh = force_refresh;
    for attempt in 0..2 {
        match fetch_youtube_format_catalog(&url, fallback_vid.clone(), refresh).await {
            Ok((catalog, from_cache)) => {
                let candidates =
                    select_youtube_format_candidates(&catalog, max_height, allow_split_audio);
                let eff_referer = catalog
                    .video_id
                    .as_deref()
                    .map(|id| format!("https://www.youtube.com/watch?v={id}"))
                    .or_else(|| referer.clone());
                match pick_playable_youtube_candidate(
                    probe_client,
                    &candidates,
                    eff_referer.as_deref(),
                )
                .await
                {
                    CandidatePick::Selected(stream) => return Ok(*stream),
                    CandidatePick::AllRejected { last_status } => {
                        if from_cache && attempt == 0 {
                            // Cached URLs expired or were rejected; force a fresh yt-dlp resolve once.
                            invalidate_youtube_catalog_cache(Some(&url));
                            refresh = true;
                            continue;
                        }
                        last_catalog_rejection = Some((last_status, catalog.warnings));
                        break;
                    }
                    CandidatePick::Empty => break,
                }
            }
            Err(_) => break,
        }
    }

    let format_selector = match max_height {
        Some(h) => format!(
            "best[height<={h}][protocol^=http][ext=mp4][acodec!=none][vcodec!=none]/best[height<={h}][protocol^=http][acodec!=none][vcodec!=none]/best[height<={h}][acodec!=none][vcodec!=none]/best[height<={h}]/best"
        ),
        None => "best[protocol^=http][ext=mp4][acodec!=none][vcodec!=none]/best[protocol^=http][acodec!=none][vcodec!=none]/best[acodec!=none][vcodec!=none]/best"
            .to_string(),
    };
    let output = run_ytdlp(
        vec![
            "-f".to_string(),
            format_selector,
            "--print".to_string(),
            "%(is_live)s\t%(live_status)s\t%(id)s\t%(urls)s".to_string(),
            "--no-playlist".to_string(),
            "--".to_string(),
            url.clone(),
        ],
        YTDLP_INSPECT_TIMEOUT_SECS,
    )
    .await?;

    let fallback_stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let mut fallback_warnings = parse_ytdlp_warnings(&fallback_stderr);

    if !output.status.success() {
        if let Some((status, mut warnings)) = last_catalog_rejection {
            warnings.extend(fallback_warnings);
            return Err(format_youtube_rejected_error(status, &warnings));
        }
        return Err(DbError::Validation(format!(
            "yt-dlp failed to resolve stream URL: {}",
            fallback_stderr.lines().last().unwrap_or("unknown error")
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 4 {
            let live_flag = parts[0].trim();
            let raw_status = parts[1].trim();
            let raw_id = parts[2].trim();
            let stream_url = parts[3]
                .split_whitespace()
                .find(|s| s.starts_with("http://") || s.starts_with("https://"))
                .map(ToString::to_string);
            if let Some(stream_url) = stream_url {
                let live_status = (!raw_status.is_empty() && raw_status != "NA")
                    .then(|| raw_status.to_string());
                let raw_is_live = match live_flag.to_ascii_lowercase().as_str() {
                    "true" => Some(true),
                    "false" => Some(false),
                    _ => None,
                };
                let is_live = compute_youtube_is_live(raw_is_live, live_status.as_deref());
                let video_id = (!raw_id.is_empty() && raw_id != "NA")
                    .then(|| raw_id.to_string())
                    .or_else(|| fallback_vid.clone());
                let eff_referer = video_id
                    .as_deref()
                    .map(|id| format!("https://www.youtube.com/watch?v={id}"))
                    .or_else(|| referer.clone());
                match probe_single_stream_url(
                    probe_client,
                    &stream_url,
                    None,
                    eff_referer.as_deref(),
                    None,
                )
                .await
                {
                    ProbeOutcome::Rejected(status) => {
                        if let Some((_, mut warnings)) = last_catalog_rejection {
                            warnings.extend(fallback_warnings);
                            return Err(format_youtube_rejected_error(status, &warnings));
                        }
                        return Err(format_youtube_rejected_error(status, &fallback_warnings));
                    }
                    ProbeOutcome::Playable | ProbeOutcome::Inconclusive => {
                        return Ok(ResolvedYoutubeStream {
                            stream_url,
                            audio_url: None,
                            user_agent: None,
                            http_headers: HashMap::new(),
                            cookies: None,
                            is_live,
                            live_status,
                            video_id,
                            available_qualities: Vec::new(),
                            active_quality: max_height,
                        });
                    }
                }
            }
        }
    }

    if let Some((status, mut warnings)) = last_catalog_rejection {
        warnings.append(&mut fallback_warnings);
        return Err(format_youtube_rejected_error(status, &warnings));
    }

    // Fallback to plain URL scan if `--print` format varied
    let stream_url = resolve_youtube_stream_url(&url).await?;
    Ok(ResolvedYoutubeStream {
        stream_url,
        audio_url: None,
        user_agent: None,
        http_headers: HashMap::new(),
        cookies: None,
        is_live: false,
        live_status: None,
        video_id: fallback_vid,
        available_qualities: Vec::new(),
        active_quality: max_height,
    })
}

pub async fn resolve_youtube_stream_url(raw_url: &str) -> Result<String, DbError> {
    let url = validate_video_url(raw_url)?;
    let output = run_ytdlp(
        vec![
            "-f".to_string(),
            "best[ext=mp4][acodec!=none][vcodec!=none]/best[acodec!=none][vcodec!=none]/best"
                .to_string(),
            "-g".to_string(),
            "--no-playlist".to_string(),
            "--no-warnings".to_string(),
            "--".to_string(),
            url,
        ],
        YTDLP_INSPECT_TIMEOUT_SECS,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(DbError::Validation(format!(
            "yt-dlp failed to resolve stream URL: {}",
            stderr.lines().last().unwrap_or("unknown error")
        )));
    }

    let first_line = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("http://") || l.starts_with("https://"))
        .map(ToString::to_string)
        .ok_or_else(|| {
            DbError::Validation("yt-dlp did not return a playable HTTP stream URL".into())
        })?;
    Ok(first_line)
}

pub async fn import_youtube_video(
    db: &DbHandle,
    media_store: &MediaAssetStore,
    req: YoutubeImportRequest,
) -> Result<YoutubeImportResult, DbError> {
    let url = validate_video_url(&req.url)?;
    let mode = if req.mode.eq_ignore_ascii_case("download") {
        "download"
    } else {
        "stream"
    };

    let info = inspect_youtube_url(&url).await?;
    let temp_dir = tempfile::tempdir()
        .map_err(|e| DbError::Validation(format!("Failed to create staging dir: {e}")))?;
    let out_tmpl = temp_dir
        .path()
        .join("%(id)s.%(ext)s")
        .to_string_lossy()
        .to_string();

    // Download Japanese subtitles (manual preferred, fallback to auto-generated)
    let _ = run_ytdlp(
        vec![
            "--skip-download".to_string(),
            "--no-playlist".to_string(),
            "--no-warnings".to_string(),
            "--write-subs".to_string(),
            "--write-auto-subs".to_string(),
            "--sub-langs".to_string(),
            "ja,ja-orig,ja.*".to_string(),
            "--sub-format".to_string(),
            "vtt/srt".to_string(),
            "-o".to_string(),
            out_tmpl,
            "--".to_string(),
            info.webpage_url.clone(),
        ],
        60,
    )
    .await;

    // Pick best downloaded subtitle file (prefer manual .ja.vtt/.srt over auto)
    let mut sub_files: Vec<PathBuf> = std::fs::read_dir(temp_dir.path())?
        .filter_map(|e| e.ok().map(|de| de.path()))
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .and_then(normalize_subtitle_ext)
                    .is_some()
        })
        .collect();
    sub_files.sort_by_key(|p| {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains(".ja.vtt") || name.contains(".ja.srt") {
            0
        } else {
            1
        }
    });

    let mut downloaded_sub_bytes: Option<(String, Vec<u8>)> = None;
    if let Some(sub_path) = sub_files.first() {
        if let Ok(bytes) = std::fs::read(sub_path) {
            let name = sub_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("youtube.ja.vtt")
                .to_string();
            downloaded_sub_bytes = Some((name, bytes));
        }
    }

    // If Download mode, download MP4 into staging and commit to MediaAssetStore
    let mut managed_video_uri: Option<(String, String)> = None;
    if mode == "download" {
        let dl_tmpl = temp_dir
            .path()
            .join("video_%(id)s.%(ext)s")
            .to_string_lossy()
            .to_string();
        let output = run_ytdlp(
            vec![
                "-f".to_string(),
                "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best".to_string(),
                "--merge-output-format".to_string(),
                "mp4".to_string(),
                "--no-playlist".to_string(),
                "--no-warnings".to_string(),
                "-o".to_string(),
                dl_tmpl,
                "--".to_string(),
                info.webpage_url.clone(),
            ],
            YTDLP_DOWNLOAD_TIMEOUT_SECS,
        )
        .await?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(DbError::Validation(format!(
                "yt-dlp download failed: {}",
                stderr.lines().last().unwrap_or("unknown error")
            )));
        }

        let video_file = std::fs::read_dir(temp_dir.path())?
            .filter_map(|e| e.ok().map(|de| de.path()))
            .find(|p| {
                p.is_file()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.starts_with("video_"))
                        .unwrap_or(false)
            })
            .ok_or_else(|| {
                DbError::Validation("yt-dlp finished without producing a video file".into())
            })?;

        let vname = video_file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("youtube.mp4")
            .to_string();
        let mut hasher = Sha256::new();
        let mut f = std::fs::File::open(&video_file)?;
        let size_bytes = std::io::copy(&mut f, &mut hasher)?;
        let sha_hex = format!("{:x}", hasher.finalize());

        let ext = Path::new(&vname)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp4");
        let staged = media_store.temp_staging_path(ext);
        std::fs::copy(&video_file, &staged)?;
        let (uri, sha, _, _) =
            media_store.commit_staged_file(&vname, &staged, &sha_hex, size_bytes)?;
        managed_video_uri = Some((uri, sha));
    }

    let work_title = req
        .work_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&info.channel)
        .to_string();
    let subcategory = req
        .subcategory
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("YouTube")
        .to_string();
    let unit_title = info.title.clone();
    let webpage_url = info.webpage_url.clone();
    let duration_secs = info.duration_seconds.round().max(0.0) as i64;
    let existing_work_uid = req.work_uid.clone();
    let mode_owned = mode.to_string();
    let device_id = db.device_id().to_string();

    let (work_uid, unit_uid, bound_managed_uri) = db
        .write(DbPriority::High, move |conn| {
            let target_work_uid = if let Some(w_uid) = existing_work_uid {
                let _ = get_work_detail(conn, &w_uid)?;
                w_uid
            } else {
                let found: Option<String> = conn
                    .query_row(
                        "SELECT uid FROM works WHERE title = ?1 AND variant = '' AND category = 'Watching' LIMIT 1",
                        params![work_title],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(u) = found {
                    u
                } else {
                    create_work(
                        conn,
                        &device_id,
                        CreateWorkInput {
                            title: work_title.clone(),
                            variant: String::new(),
                            category: MediaCategory::Watching,
                            subcategory: subcategory.clone(),
                            status: WorkStatus::Active,
                            tracking_status: TrackingStatus::Ongoing,
                            language: "ja".to_string(),
                            description: String::new(),
                            cover_blob_sha256: None,
                            character_count_target: 0,
                            unit_count_target: 0,
                            extra_data: std::collections::BTreeMap::new(),
                            tag_uids: Vec::new(),
                            series_uid: None,
                            series_order: None,
                            series_label: String::new(),
                        },
                    )?
                    .work
                    .uid
                }
            };

            let detail = get_work_detail(conn, &target_work_uid)?;
            let next_idx = detail.units.len() as i64;
            let unit = upsert_unit(
                conn,
                &device_id,
                UpsertUnitInput {
                    uid: None,
                    work_uid: target_work_uid.clone(),
                    unit_kind: UnitKind::Episode,
                    sort_index: next_idx,
                    number_label: format!("#{}", next_idx + 1),
                    title: unit_title.clone(),
                    character_count: 0,
                    page_count: 0,
                    duration_seconds: duration_secs,
                    cover_blob_sha256: None,
                    tracking_status: TrackingStatus::Ongoing,
                },
            )?;

            let managed_uri_opt = if let Some((m_uri, sha)) = managed_video_uri {
                let now = chrono::Utc::now().timestamp_millis();
                conn.execute(
                    "UPDATE units
                     SET media_asset_uri = ?1,
                         media_asset_sha256 = ?2,
                         updated_at = ?3,
                         updated_by_device_id = ?4
                     WHERE uid = ?5",
                    params![m_uri, sha, now, device_id, unit.uid],
                )?;
                Some(m_uri)
            } else {
                None
            };

            Ok((target_work_uid, unit.uid, managed_uri_opt))
        })
        .await?;

    let final_media_uri = if let Some(m_uri) = bound_managed_uri {
        m_uri
    } else {
        let _ = bind_unit_stream_url(db, media_store, &unit_uid, &webpage_url).await?;
        webpage_url
    };

    let mut sub_count = 0usize;
    let mut sub_uri = None;
    if let Some((sname, sbytes)) = downloaded_sub_bytes {
        let store_clone = media_store.clone();
        let u_uid = unit_uid.clone();
        let dev_id = db.device_id().to_string();
        if let Ok(track) = db
            .write(DbPriority::High, move |conn| {
                attach_unit_subtitle_bytes(conn, &store_clone, &dev_id, &u_uid, &sname, &sbytes)
            })
            .await
        {
            sub_count = track.cues.len();
            sub_uri = track.subtitle_asset_uri;
        }
    }

    Ok(YoutubeImportResult {
        work_uid,
        unit_uid,
        title: info.title,
        mode: mode_owned,
        subtitle_count: sub_count,
        media_asset_uri: final_media_uri,
        subtitle_asset_uri: sub_uri,
    })
}

// =========================================================================
// Tests
// =========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_srt_vtt_rolling_dedupe_and_ass_subtitles() {
        let srt = "1\n00:00:01,000 --> 00:00:04,500\n十年という歳月は長い。\n\n2\n00:00:05,000 --> 00:00:08,000\n冒険の終わり。\n";
        let srt_cues = parse_subtitle_content(srt, "srt");
        assert_eq!(srt_cues.len(), 2);
        assert_eq!(srt_cues[0].text, "十年という歳月は長い。");
        assert!((srt_cues[0].start_seconds - 1.0).abs() < 0.01);

        let yt_vtt = "WEBVTT\nKind: captions\nLanguage: ja\n\n00:00:01.000 --> 00:00:03.000\n<c>これは</c><00:00:01.500><c>テストです</c>\n\n00:00:03.000 --> 00:00:05.000\nこれはテストです\n次の行が始まる\n";
        let vtt_cues = parse_subtitle_content(yt_vtt, "vtt");
        assert_eq!(vtt_cues.len(), 2);
        assert_eq!(vtt_cues[0].text, "これはテストです");
        assert_eq!(vtt_cues[1].text, "次の行が始まる");

        let ass = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.10,0:00:06.25,Default,,0,0,0,,{\\an8}手加減なしで\\N稽古をつける。\n";
        let ass_cues = parse_subtitle_content(ass, "ass");
        assert_eq!(ass_cues.len(), 1);
        assert_eq!(ass_cues[0].text, "手加減なしで 稽古をつける。");
    }

    #[test]
    fn validates_video_urls_and_detects_youtube() {
        assert!(validate_video_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_ok());
        assert!(is_youtube_url("https://youtu.be/dQw4w9WgXcQ"));
        assert!(!is_youtube_url("https://example.com/video.mp4"));
        assert!(validate_video_url("--exec=bad").is_err());
        assert!(validate_video_url("file:///etc/passwd").is_err());
    }

    #[tokio::test]
    async fn watch_shelf_and_subtitle_attach_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let store = MediaAssetStore::new(dir.path().join("media")).unwrap();
        let db = DbHandle::open(dir.path().join("video_test.db")).unwrap();
        let dev_id = db.device_id().to_string();

        let unit_uid = db
            .write(DbPriority::High, move |conn| {
                let work = create_work(
                    conn,
                    &dev_id,
                    CreateWorkInput {
                        title: "葬送のフリーレン".to_string(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Anime".to_string(),
                        status: WorkStatus::Active,
                        tracking_status: TrackingStatus::Ongoing,
                        language: "ja".to_string(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 0,
                        extra_data: std::collections::BTreeMap::new(),
                        tag_uids: Vec::new(),
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;

                let unit = upsert_unit(
                    conn,
                    &dev_id,
                    UpsertUnitInput {
                        uid: None,
                        work_uid: work.work.uid.clone(),
                        unit_kind: UnitKind::Episode,
                        sort_index: 0,
                        number_label: "Ep. 1".to_string(),
                        title: "冒険の終わり".to_string(),
                        character_count: 0,
                        page_count: 0,
                        duration_seconds: 1440,
                        cover_blob_sha256: None,
                        tracking_status: TrackingStatus::Ongoing,
                    },
                )?;
                Ok(unit.uid)
            })
            .await
            .unwrap();

        bind_unit_stream_url(
            &db,
            &store,
            &unit_uid,
            "https://www.youtube.com/watch?v=abc12345678",
        )
        .await
        .unwrap();

        let srt_bytes = b"1\n00:00:01,000 --> 00:00:03,000\n\xe5\x86\x92\xe9\x99\xba\xe3\x81\xae\xe7\xb5\x82\xe3\x82\x8f\xe3\x82\x8a\n".to_vec();
        let store_c = store.clone();
        let u_uid_c = unit_uid.clone();
        let dev_id2 = db.device_id().to_string();
        let attached = db
            .write(DbPriority::High, move |conn| {
                attach_unit_subtitle_bytes(
                    conn,
                    &store_c,
                    &dev_id2,
                    &u_uid_c,
                    "frieren_01.ja.srt",
                    &srt_bytes,
                )
            })
            .await
            .unwrap();
        assert_eq!(attached.cues.len(), 1);
        assert_eq!(attached.cues[0].text, "冒険の終わり");

        let shelf = db.read(|conn| list_watch_shelf(conn, false)).await.unwrap();
        assert_eq!(shelf.len(), 1);
        assert_eq!(shelf[0].episode_count, 1);
        assert_eq!(shelf[0].subtitled_count, 1);
        assert!(shelf[0].units[0].has_subtitles);
        assert!(shelf[0].units[0].is_youtube_stream);

        let store_r = store.clone();
        let u_uid_r = unit_uid.clone();
        let fetched = db
            .read(move |conn| get_unit_subtitles(conn, &store_r, &u_uid_r, false))
            .await
            .unwrap();
        assert_eq!(fetched.cues.len(), 1);
        assert_eq!(fetched.cues[0].text, "冒険の終わり");
    }

    #[tokio::test]
    async fn video_folder_scan_groups_multi_show_seasons_and_pairs_subtitles() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("scan_test.db")).unwrap();
        let root = dir.path().join("AnimeLibrary");

        // Show 1: multi-season with subs/ folder, .ass preferred over .srt, English excluded
        let frieren = root.join("[SubsPlease] Sousou no Frieren [1080p]");
        std::fs::create_dir_all(frieren.join("Season 1")).unwrap();
        std::fs::create_dir_all(frieren.join("Season 2/subs")).unwrap();
        std::fs::create_dir_all(frieren.join("subs")).unwrap();

        std::fs::write(frieren.join("Season 1/Frieren - 02.mkv"), b"fake-mkv-2").unwrap();
        std::fs::write(frieren.join("Season 1/Frieren - 01.mkv"), b"fake-mkv-1").unwrap();
        std::fs::write(frieren.join("Season 2/Frieren S02E01.mp4"), b"fake-mp4-s2e1").unwrap();

        let ass_sample = "[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,テスト\n";
        let srt_sample = "1\n00:00:01,000 --> 00:00:03,000\nテスト\n";
        std::fs::write(frieren.join("subs/Frieren - 01.ja.ass"), ass_sample).unwrap();
        std::fs::write(frieren.join("subs/Frieren - 01.ja.srt"), srt_sample).unwrap();
        std::fs::write(frieren.join("subs/Frieren - 01.en.srt"), srt_sample).unwrap();
        std::fs::write(frieren.join("subs/Frieren - 02.jpn.srt"), srt_sample).unwrap();
        std::fs::write(frieren.join("Season 2/subs/S02E01.ja.srt"), srt_sample).unwrap();

        // Show 2: flat folder + hidden dir that must be skipped
        let bocchi = root.join("Bocchi the Rock!");
        std::fs::create_dir_all(bocchi.join(".hidden")).unwrap();
        std::fs::write(bocchi.join("ep01.mkv"), b"fake-bocchi").unwrap();
        std::fs::write(bocchi.join("ep01.srt"), srt_sample).unwrap();
        std::fs::write(bocchi.join(".hidden/secret.mkv"), b"hidden-video").unwrap();

        // Unmatched root subtitle
        std::fs::write(root.join("orphan.srt"), srt_sample).unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert_eq!(scanned.total_video_count, 4);
        assert_eq!(scanned.total_subtitle_count, 7);
        assert_eq!(scanned.matched_subtitle_count, 4);
        assert_eq!(scanned.unmatched_subtitles.len(), 3);
        assert!(scanned.unmatched_subtitles.iter().any(|u| u == "orphan.srt"));
        assert!(scanned
            .unmatched_subtitles
            .iter()
            .any(|u| u.ends_with("Frieren - 01.en.srt")));
        assert!(scanned
            .unmatched_subtitles
            .iter()
            .any(|u| u.ends_with("Frieren - 01.ja.srt")));

        assert_eq!(scanned.shows.len(), 2);
        assert_eq!(scanned.shows[0].suggested_title, "Bocchi the Rock!");
        assert_eq!(scanned.shows[0].episodes.len(), 1);
        assert_eq!(scanned.shows[0].subtitled_count, 1);
        assert_eq!(
            scanned.shows[0].episodes[0].subtitle_file_name.as_deref(),
            Some("ep01.srt")
        );

        let show_frieren = &scanned.shows[1];
        assert_eq!(show_frieren.suggested_title, "Sousou no Frieren");
        assert_eq!(show_frieren.episodes.len(), 3);
        assert_eq!(show_frieren.subtitled_count, 3);
        assert_eq!(show_frieren.episodes[0].number_label, "S01E01");
        assert_eq!(show_frieren.episodes[0].sort_index, 0);
        assert_eq!(
            show_frieren.episodes[0].subtitle_file_name.as_deref(),
            Some("Frieren - 01.ja.ass")
        );
        assert_eq!(show_frieren.episodes[1].number_label, "S01E02");
        assert_eq!(show_frieren.episodes[1].sort_index, 1);
        assert_eq!(
            show_frieren.episodes[1].subtitle_file_name.as_deref(),
            Some("Frieren - 02.jpn.srt")
        );
        assert_eq!(show_frieren.episodes[2].number_label, "S02E01");
        assert_eq!(show_frieren.episodes[2].sort_index, 2);
        assert_eq!(
            show_frieren.episodes[2].subtitle_file_name.as_deref(),
            Some("S02E01.ja.srt")
        );
    }

    #[tokio::test]
    async fn video_folder_scan_single_show_root_with_seasons() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("single_scan.db")).unwrap();
        let show_root = dir.path().join("Steins;Gate [BD 1080p]");
        std::fs::create_dir_all(show_root.join("Season 1")).unwrap();
        std::fs::create_dir_all(show_root.join("Specials")).unwrap();

        std::fs::write(show_root.join("Season 1/ep01.mkv"), b"s1e1").unwrap();
        std::fs::write(
            show_root.join("Season 1/ep01.ja.ass"),
            "[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,エル・プサイ・コングルゥ\n",
        )
        .unwrap();
        std::fs::write(show_root.join("Specials/ova.mkv"), b"ova").unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: show_root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert_eq!(scanned.shows.len(), 1);
        assert_eq!(scanned.shows[0].suggested_title, "Steins;Gate");
        assert_eq!(scanned.shows[0].episodes.len(), 2);
        assert_eq!(scanned.shows[0].episodes[0].number_label, "S01E01");
        assert_eq!(scanned.shows[0].episodes[0].season_number, Some(1));
        assert_eq!(scanned.shows[0].episodes[0].episode_number, Some(1));
        assert_eq!(scanned.shows[0].subtitled_count, 1);
    }

    #[tokio::test]
    async fn video_folder_import_creates_new_and_links_existing_and_redetects() {
        let dir = tempfile::tempdir().unwrap();
        let store = MediaAssetStore::new(dir.path().join("media")).unwrap();
        let db = DbHandle::open(dir.path().join("import_scan.db")).unwrap();
        let dev_id = db.device_id().to_string();

        // Pre-create an existing Watching show to test linking
        let existing_work_uid = db
            .write(DbPriority::High, move |conn| {
                let created = create_work(
                    conn,
                    &dev_id,
                    CreateWorkInput {
                        title: "Bocchi the Rock!".to_string(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Anime".to_string(),
                        status: WorkStatus::Active,
                        tracking_status: TrackingStatus::Ongoing,
                        language: "ja".to_string(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 0,
                        extra_data: BTreeMap::new(),
                        tag_uids: Vec::new(),
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;
                Ok(created.work.uid)
            })
            .await
            .unwrap();

        let root = dir.path().join("Shows");
        let show1 = root.join("Bocchi the Rock!");
        let show2 = root.join("Sousou no Frieren");
        std::fs::create_dir_all(&show1).unwrap();
        std::fs::create_dir_all(&show2).unwrap();

        let srt = "1\n00:00:01,000 --> 00:00:03,000\n冒険の終わり\n";
        std::fs::write(show1.join("bocchi_01.mkv"), b"v1").unwrap();
        std::fs::write(show1.join("bocchi_01.ja.srt"), srt).unwrap();
        std::fs::write(show2.join("frieren_01.mp4"), b"v2").unwrap();
        std::fs::write(show2.join("frieren_01.srt"), srt).unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert_eq!(scanned.shows.len(), 2);
        assert_eq!(
            scanned.shows[0].matched_work_uid.as_deref(),
            Some(existing_work_uid.as_str())
        );
        assert!(scanned.shows[1].matched_work_uid.is_none());

        let import_input = ImportScannedVideoShowsInput {
            shows: scanned
                .shows
                .iter()
                .map(|s| ImportScannedShowSpec {
                    work_uid: s.matched_work_uid.clone(),
                    title: s.suggested_title.clone(),
                    subcategory: s.subcategory.clone(),
                    episodes: s
                        .episodes
                        .iter()
                        .map(|e| ImportScannedEpisodeSpec {
                            video_path: e.video_path.clone(),
                            number_label: e.number_label.clone(),
                            title: e.title.clone(),
                            sort_index: e.sort_index,
                            subtitle_path: e.subtitle_path.clone(),
                        })
                        .collect(),
                })
                .collect(),
        };

        let imported = import_scanned_video_shows(&db, &store, import_input.clone())
            .await
            .unwrap();
        assert_eq!(imported.shows.len(), 2);
        assert_eq!(imported.total_imported_episodes, 2);
        assert_eq!(imported.total_updated_episodes, 0);
        assert_eq!(imported.total_paired_subtitles, 2);
        assert_eq!(imported.shows[0].work_uid, existing_work_uid);

        // Watch shelf immediately shows both imported shows with paired subtitles
        let shelf = db.read(|conn| list_watch_shelf(conn, false)).await.unwrap();
        assert_eq!(shelf.len(), 2);
        assert!(shelf.iter().all(|w| w.episode_count == 1 && w.subtitled_count == 1));
        for w in &shelf {
            assert!(w.units[0].has_subtitles);
            let store_c = store.clone();
            let uid_c = w.units[0].uid.clone();
            let track = db
                .read(move |conn| get_unit_subtitles(conn, &store_c, &uid_c, false))
                .await
                .unwrap();
            assert_eq!(track.cues.len(), 1);
            assert_eq!(track.cues[0].text, "冒険の終わり");
        }

        // Re-scanning detects already_imported_unit_uid and matched_work_uid for both shows
        let rescanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();
        assert!(rescanned
            .shows
            .iter()
            .all(|s| s.matched_work_uid.is_some()));
        assert!(rescanned
            .shows
            .iter()
            .flat_map(|s| s.episodes.iter())
            .all(|e| e.already_imported_unit_uid.is_some()));

        // Re-importing updates existing episodes instead of duplicating
        let reimported = import_scanned_video_shows(&db, &store, import_input)
            .await
            .unwrap();
        assert_eq!(reimported.total_imported_episodes, 0);
        assert_eq!(reimported.total_updated_episodes, 2);
        let shelf_after = db.read(|conn| list_watch_shelf(conn, false)).await.unwrap();
        assert_eq!(shelf_after.len(), 2);
        assert!(shelf_after.iter().all(|w| w.episode_count == 1));
    }

    #[tokio::test]
    async fn video_folder_import_ignores_archived_work_with_same_title() {
        let dir = tempfile::tempdir().unwrap();
        let store = MediaAssetStore::new(dir.path().join("media")).unwrap();
        let db = DbHandle::open(dir.path().join("archived_import.db")).unwrap();
        let dev_id = db.device_id().to_string();

        let archived_uid = db
            .write(DbPriority::High, move |conn| {
                let created = create_work(
                    conn,
                    &dev_id,
                    CreateWorkInput {
                        title: "Archived Show".to_string(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Anime".to_string(),
                        status: WorkStatus::Archived,
                        tracking_status: TrackingStatus::Complete,
                        language: "ja".to_string(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 0,
                        extra_data: BTreeMap::new(),
                        tag_uids: Vec::new(),
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;
                Ok(created.work.uid)
            })
            .await
            .unwrap();

        let show_dir = dir.path().join("Archived Show");
        std::fs::create_dir_all(&show_dir).unwrap();
        let ep_path = show_dir.join("ep01.mkv");
        std::fs::write(&ep_path, b"video-data").unwrap();

        let imported = import_scanned_video_shows(
            &db,
            &store,
            ImportScannedVideoShowsInput {
                shows: vec![ImportScannedShowSpec {
                    work_uid: None,
                    title: "Archived Show".to_string(),
                    subcategory: "Anime".to_string(),
                    episodes: vec![ImportScannedEpisodeSpec {
                        video_path: ep_path.to_string_lossy().to_string(),
                        number_label: "Ep. 1".to_string(),
                        title: "ep01".to_string(),
                        sort_index: 0,
                        subtitle_path: None,
                    }],
                }],
            },
        )
        .await
        .unwrap();

        assert_eq!(imported.shows.len(), 1);
        assert_ne!(imported.shows[0].work_uid, archived_uid);
        let shelf = db.read(|conn| list_watch_shelf(conn, false)).await.unwrap();
        assert_eq!(shelf.len(), 1);
        assert_eq!(shelf[0].uid, imported.shows[0].work_uid);
        assert_eq!(shelf[0].episode_count, 1);
    }

    #[tokio::test]
    async fn video_folder_scan_discovers_over_120_distinct_show_subfolders() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("many_shows.db")).unwrap();
        let root = dir.path().join("LargeAnimeLibrary");
        std::fs::create_dir_all(&root).unwrap();

        let total_shows = 125usize;
        for i in 1..=total_shows {
            let show_dir = root.join(format!("Anime Show {:03}", i));
            std::fs::create_dir_all(&show_dir).unwrap();
            std::fs::write(show_dir.join("01.mkv"), b"video").unwrap();
        }

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert_eq!(scanned.shows.len(), total_shows);
        assert_eq!(scanned.total_video_count, total_shows);
        assert!(!scanned.truncated);
        assert!(scanned.scanned_entries >= total_shows * 2);
        assert_eq!(scanned.shows[0].suggested_title, "Anime Show 001");
        assert_eq!(
            scanned.shows[total_shows - 1].suggested_title,
            format!("Anime Show {:03}", total_shows)
        );
    }

    #[tokio::test]
    async fn video_folder_scan_resolves_nested_category_year_bdmv_and_pairs_subtitles() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("nested_scan.db")).unwrap();
        let root = dir.path().join("Anime");

        let ass = "[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,テスト\n";

        // Nested under year bucket: 2024/Show A with 2 seasons + Subs/
        let show_a = root.join("2024/Show A");
        std::fs::create_dir_all(show_a.join("Season 1")).unwrap();
        std::fs::create_dir_all(show_a.join("Season 2")).unwrap();
        std::fs::create_dir_all(show_a.join("Subs")).unwrap();
        std::fs::create_dir_all(show_a.join("Subs/EN")).unwrap();
        std::fs::write(show_a.join("Season 1/Show A - 01.mkv"), b"a-s1e1").unwrap();
        std::fs::write(show_a.join("Season 2/Show A S02E01.mkv"), b"a-s2e1").unwrap();
        std::fs::write(show_a.join("Subs/Show A - 01.ja.ass"), ass).unwrap();
        std::fs::write(show_a.join("Subs/Show A S02E01.ja.ass"), ass).unwrap();
        std::fs::write(show_a.join("Subs/EN/Show A - 01.srt"), ass).unwrap();

        // Sibling show in same 2024 bucket must NOT merge into 2024
        let show_b = root.join("2024/Show B");
        std::fs::create_dir_all(&show_b).unwrap();
        std::fs::write(show_b.join("01.mkv"), b"b-e1").unwrap();

        // Movies bucket
        let film_c = root.join("Movies/Film C");
        std::fs::create_dir_all(&film_c).unwrap();
        std::fs::write(film_c.join("movie.mkv"), b"film-c").unwrap();

        // BDMV/STREAM layout
        let frieren = root.join("Frieren");
        std::fs::create_dir_all(frieren.join("BDMV/STREAM")).unwrap();
        std::fs::write(frieren.join("BDMV/STREAM/00001.m2ts"), b"bdmv-stream").unwrap();

        // Multi-disc / aux dirs + newly supported legacy extensions
        let classic = root.join("Completed/Classic OVA");
        std::fs::create_dir_all(classic.join("Disc 1")).unwrap();
        std::fs::create_dir_all(classic.join("Vol. 2/Videos")).unwrap();
        std::fs::create_dir_all(classic.join("Credits")).unwrap();
        std::fs::write(classic.join("Disc 1/01.flv"), b"flv").unwrap();
        std::fs::write(classic.join("Vol. 2/Videos/02.wmv"), b"wmv").unwrap();
        std::fs::write(classic.join("Credits/nced.rmvb"), b"rmvb").unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert!(!scanned.truncated);
        assert_eq!(scanned.shows.len(), 5);
        let titles: Vec<&str> = scanned
            .shows
            .iter()
            .map(|s| s.suggested_title.as_str())
            .collect();
        assert_eq!(
            titles,
            vec!["Classic OVA", "Film C", "Frieren", "Show A", "Show B"]
        );

        let show_a_res = scanned
            .shows
            .iter()
            .find(|s| s.suggested_title == "Show A")
            .unwrap();
        assert_eq!(show_a_res.key, "dir:2024/Show A");
        assert_eq!(show_a_res.episodes.len(), 2);
        assert_eq!(show_a_res.subtitled_count, 2);

        let show_b_res = scanned
            .shows
            .iter()
            .find(|s| s.suggested_title == "Show B")
            .unwrap();
        assert_eq!(show_b_res.key, "dir:2024/Show B");
        assert_eq!(show_b_res.episodes.len(), 1);

        let film_c_res = scanned
            .shows
            .iter()
            .find(|s| s.suggested_title == "Film C")
            .unwrap();
        assert_eq!(film_c_res.key, "dir:Movies/Film C");
        assert_eq!(film_c_res.episodes.len(), 1);

        let frieren_res = scanned
            .shows
            .iter()
            .find(|s| s.suggested_title == "Frieren")
            .unwrap();
        assert_eq!(frieren_res.key, "dir:Frieren");
        assert_eq!(frieren_res.episodes.len(), 1);
        assert_eq!(frieren_res.episodes[0].file_name, "00001.m2ts");

        let classic_res = scanned
            .shows
            .iter()
            .find(|s| s.suggested_title == "Classic OVA")
            .unwrap();
        assert_eq!(classic_res.key, "dir:Completed/Classic OVA");
        assert_eq!(classic_res.episodes.len(), 3);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn video_folder_scan_follows_symlinks_and_guards_against_cycles_and_broken_links() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("symlink_scan.db")).unwrap();
        let root = dir.path().join("AnimeRoot");
        let external = dir.path().join("ExternalDrive");
        std::fs::create_dir_all(root.join("Real Show")).unwrap();
        std::fs::create_dir_all(external.join("Linked Show")).unwrap();
        std::fs::create_dir_all(external.join("LooseVideos")).unwrap();

        std::fs::write(root.join("Real Show/01.mkv"), b"real-ep1").unwrap();
        std::fs::write(external.join("Linked Show/01.mkv"), b"linked-show-ep1").unwrap();
        std::fs::write(external.join("LooseVideos/file_ep01.mkv"), b"linked-file-ep1").unwrap();

        // Symlinked show folder
        symlink(external.join("Linked Show"), root.join("Linked Show")).unwrap();
        // Duplicate symlink pointing to the same external show folder (must not duplicate!)
        symlink(external.join("Linked Show"), root.join("Linked Show Alias")).unwrap();
        // Symlinked video file inside a real show folder
        let file_show = root.join("Symlinked File Show");
        std::fs::create_dir_all(&file_show).unwrap();
        symlink(
            external.join("LooseVideos/file_ep01.mkv"),
            file_show.join("ep01.mkv"),
        )
        .unwrap();
        // Deliberate cycles: self-loop, loop back to root, and loop to parent of root
        symlink(root.join("Real Show"), root.join("Real Show/self_loop")).unwrap();
        symlink(&root, root.join("Real Show/root_loop")).unwrap();
        symlink(dir.path(), root.join("Real Show/parent_loop")).unwrap();
        // Broken symlink (must be skipped safely without aborting scan)
        symlink(dir.path().join("does-not-exist"), root.join("Broken Link")).unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert!(!scanned.truncated);
        assert_eq!(scanned.total_video_count, 3);
        let titles: Vec<&str> = scanned
            .shows
            .iter()
            .map(|s| s.suggested_title.as_str())
            .collect();
        assert_eq!(
            titles,
            vec!["Linked Show", "Real Show", "Symlinked File Show"]
        );
        assert_eq!(
            scanned
                .shows
                .iter()
                .find(|s| s.suggested_title == "Symlinked File Show")
                .unwrap()
                .episodes[0]
                .file_size_bytes,
            b"linked-file-ep1".len() as u64
        );
    }

    #[tokio::test]
    async fn video_folder_scan_skips_bloat_dirs_and_reports_truncation_when_cap_hit() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("bloat_scan.db")).unwrap();
        let root = dir.path().join("AnimeBloat");

        let frieren = root.join("Frieren");
        std::fs::create_dir_all(frieren.join("BDMV/STREAM")).unwrap();
        std::fs::create_dir_all(frieren.join("BDMV/CLIPINF")).unwrap();
        std::fs::create_dir_all(frieren.join("BDMV/BACKUP")).unwrap();
        std::fs::create_dir_all(frieren.join("@eaDir")).unwrap();
        std::fs::create_dir_all(frieren.join("extrafanart")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/some_pkg")).unwrap();

        std::fs::write(frieren.join("BDMV/STREAM/00001.m2ts"), b"stream").unwrap();
        // Dummy files inside skipped bloat dirs must be ignored completely
        std::fs::write(frieren.join("BDMV/CLIPINF/00001.mkv"), b"ignored-clipinf").unwrap();
        std::fs::write(frieren.join("BDMV/BACKUP/00001.mkv"), b"ignored-backup").unwrap();
        std::fs::write(frieren.join("@eaDir/thumb.mkv"), b"ignored-eadir").unwrap();
        std::fs::write(frieren.join("extrafanart/fanart.mkv"), b"ignored-fanart").unwrap();
        std::fs::write(
            root.join("node_modules/some_pkg/demo.mp4"),
            b"ignored-node-modules",
        )
        .unwrap();

        let scanned = scan_local_video_folder(
            &db,
            ScanLocalVideoFolderInput {
                folder_path: root.to_string_lossy().to_string(),
            },
        )
        .await
        .unwrap();

        assert!(!scanned.truncated);
        assert_eq!(scanned.shows.len(), 1);
        assert_eq!(scanned.shows[0].suggested_title, "Frieren");
        assert_eq!(scanned.total_video_count, 1);
        assert_eq!(scanned.shows[0].episodes[0].file_name, "00001.m2ts");

        // Verify entry cap triggers truncated = true cleanly
        let limited = scan_video_folder_fs_with_limit(&root.to_string_lossy(), 2).unwrap();
        assert!(limited.truncated);
        assert_eq!(limited.scanned_entries, 2);
    }

    #[tokio::test]
    async fn secondary_subtitle_attach_load_primary_intact_and_clear_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("secondary_subs.db")).unwrap();
        let store = MediaAssetStore::new(dir.path().join("media")).unwrap();

        let (work_uid, unit_uid): (String, String) = db
            .write(DbPriority::High, |conn| {
                let work = create_work(
                    conn,
                    "dev-test",
                    CreateWorkInput {
                        title: "Dual Sub Show".to_string(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Anime".to_string(),
                        status: WorkStatus::Active,
                        tracking_status: TrackingStatus::Ongoing,
                        language: "ja".to_string(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 12,
                        extra_data: BTreeMap::new(),
                        tag_uids: Vec::new(),
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;
                let unit = upsert_unit(
                    conn,
                    "dev-test",
                    UpsertUnitInput {
                        uid: None,
                        work_uid: work.work.uid.clone(),
                        unit_kind: UnitKind::Episode,
                        sort_index: 1,
                        number_label: "1".to_string(),
                        title: "Episode 1".to_string(),
                        character_count: 0,
                        page_count: 0,
                        duration_seconds: 1440,
                        cover_blob_sha256: None,
                        tracking_status: TrackingStatus::Ongoing,
                    },
                )?;
                Ok((work.work.uid, unit.uid))
            })
            .await
            .unwrap();
        let _ = work_uid;

        // Initially no secondary subtitle is attached -> Ok(None)
        let initial = load_unit_secondary_subtitles(&db, &store, &unit_uid)
            .await
            .unwrap();
        assert!(initial.is_none());

        // Attach a primary Japanese subtitle first
        let ja_srt = b"1\n00:00:01,000 --> 00:00:03,000\n\xe3\x81\x8a\xe3\x81\xaf\xe3\x82\x88\xe3\x81\x86\xe3\x81\x94\xe3\x81\x96\xe3\x81\x84\xe3\x81\xbe\xe3\x81\x99\n";
        let store_c = store.clone();
        let uid_c = unit_uid.clone();
        let dev = db.device_id().to_string();
        let primary_attached = db
            .write(DbPriority::High, move |conn| {
                attach_unit_subtitle_bytes(conn, &store_c, &dev, &uid_c, "ep01.ja.srt", ja_srt)
            })
            .await
            .unwrap();
        assert_eq!(primary_attached.cues.len(), 1);
        assert_eq!(primary_attached.cues[0].text, "おはようございます");

        // Attach a secondary English subtitle
        let en_srt = b"1\n00:00:01,000 --> 00:00:03,000\nGood morning!\n\n2\n00:00:04,000 --> 00:00:06,000\nLet's go.\n";
        let sec_attached = attach_unit_secondary_subtitle_bytes(
            &db,
            &store,
            &unit_uid,
            "ep01.en.srt",
            en_srt,
        )
        .await
        .unwrap();
        assert_eq!(sec_attached.unit_uid, unit_uid);
        assert_eq!(sec_attached.file_name.as_deref(), Some("ep01.en.srt"));
        assert_eq!(sec_attached.format.as_deref(), Some("srt"));
        assert!(sec_attached
            .subtitle_asset_uri
            .as_deref()
            .unwrap_or("")
            .starts_with(MANAGED_URI_PREFIX));
        assert_eq!(sec_attached.cues.len(), 2);
        assert_eq!(sec_attached.cues[0].text, "Good morning!");
        assert_eq!(sec_attached.cues[1].text, "Let's go.");

        // Load secondary subtitles back and verify cues match
        let sec_loaded = load_unit_secondary_subtitles(&db, &store, &unit_uid)
            .await
            .unwrap()
            .expect("secondary subtitle should be loaded");
        assert_eq!(sec_loaded.file_name.as_deref(), Some("ep01.en.srt"));
        assert_eq!(sec_loaded.cues, sec_attached.cues);

        // Verify primary subtitle is 100% intact
        let store_c2 = store.clone();
        let uid_c2 = unit_uid.clone();
        let primary_after = db
            .read(move |conn| get_unit_subtitles(conn, &store_c2, &uid_c2, false))
            .await
            .unwrap();
        assert_eq!(primary_after.subtitle_asset_uri, primary_attached.subtitle_asset_uri);
        assert_eq!(primary_after.file_name.as_deref(), Some("ep01.ja.srt"));
        assert_eq!(primary_after.cues.len(), 1);
        assert_eq!(primary_after.cues[0].text, "おはようございます");

        // Set a secondary subtitle offset and verify clear_unit_secondary_subtitles wipes all 3 secondary fields
        let uid_c3 = unit_uid.clone();
        db.write(DbPriority::High, move |conn| {
            let raw: String = conn.query_row(
                "SELECT reader_progress_json FROM units WHERE uid = ?1",
                params![uid_c3],
                |r| r.get(0),
            )?;
            let mut prog = parse_unit_progress(&raw);
            prog.playback.as_mut().unwrap().secondary_subtitle_offset_seconds = Some(0.75);
            let serialized = serde_json::to_string(&prog).unwrap();
            conn.execute(
                "UPDATE units SET reader_progress_json = ?1 WHERE uid = ?2",
                params![serialized, uid_c3],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        clear_unit_secondary_subtitles(&db, &unit_uid).await.unwrap();

        let after_clear = load_unit_secondary_subtitles(&db, &store, &unit_uid)
            .await
            .unwrap();
        assert!(after_clear.is_none());

        // Primary must STILL be intact and all 3 secondary fields must be None
        let uid_c4 = unit_uid.clone();
        let prog_after_clear = db
            .read(move |conn| {
                let raw: String = conn.query_row(
                    "SELECT reader_progress_json FROM units WHERE uid = ?1",
                    params![uid_c4],
                    |r| r.get(0),
                )?;
                Ok(parse_unit_progress(&raw))
            })
            .await
            .unwrap();
        let pb = prog_after_clear.playback.expect("playback progress intact");
        assert_eq!(pb.subtitle_asset_uri, primary_attached.subtitle_asset_uri);
        assert_eq!(pb.subtitle_track.as_deref(), Some("ep01.ja.srt"));
        assert!(pb.secondary_subtitle_track.is_none());
        assert!(pb.secondary_subtitle_asset_uri.is_none());
        assert!(pb.secondary_subtitle_offset_seconds.is_none());
    }

    #[test]
    fn youtube_format_selection_supports_dash_for_mpv_and_muxed_for_html5() {
        let json = serde_json::json!({
            "id": "dQw4w9WgXcQ",
            "is_live": false,
            "formats": [
                { "url": "https://cdn.example/sb.mhtml", "height": 90, "vcodec": "images", "acodec": "none", "protocol": "mhtml" },
                { "url": "https://cdn.example/audio_low.m4a", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "protocol": "https", "abr": 48.0 },
                { "url": "https://cdn.example/audio_hi.webm", "vcodec": "none", "acodec": "opus", "ext": "webm", "protocol": "https", "abr": 160.0 },
                { "url": "https://cdn.example/360_mux.mp4", "height": 360, "vcodec": "avc1", "acodec": "mp4a", "ext": "mp4", "protocol": "https", "tbr": 500.0 },
                { "url": "https://cdn.example/720_mux.mp4", "height": 720, "vcodec": "avc1", "acodec": "mp4a", "ext": "mp4", "protocol": "https", "tbr": 1500.0 },
                { "url": "https://cdn.example/1080_vid.mp4", "height": 1080, "vcodec": "avc1", "acodec": "none", "ext": "mp4", "protocol": "https", "tbr": 3200.0 },
                { "url": "https://cdn.example/2160_vid.webm", "height": 2160, "vcodec": "vp9", "acodec": "none", "ext": "webm", "protocol": "https", "tbr": 12000.0 }
            ]
        });

        let catalog = parse_youtube_format_catalog(&json, None);

        // libmpv (split audio allowed) auto caps at 1080p + best audio while still listing 2160p (excluding mhtml)
        let mpv_auto = select_youtube_format(&catalog, None, true).expect("mpv auto");
        assert_eq!(mpv_auto.available_qualities, vec![2160, 1080, 720, 360]);
        assert_eq!(mpv_auto.active_quality, Some(1080));
        assert_eq!(mpv_auto.stream_url, "https://cdn.example/1080_vid.mp4");
        assert_eq!(mpv_auto.audio_url.as_deref(), Some("https://cdn.example/audio_hi.webm"));

        // Explicit 2160p cap selects 4K video + best audio
        let mpv_2160 = select_youtube_format(&catalog, Some(2160), true).expect("mpv 2160");
        assert_eq!(mpv_2160.active_quality, Some(2160));
        assert_eq!(mpv_2160.stream_url, "https://cdn.example/2160_vid.webm");
        assert_eq!(mpv_2160.audio_url.as_deref(), Some("https://cdn.example/audio_hi.webm"));

        // libmpv capped at 1080p picks 1080p video + audio
        let mpv_1080 = select_youtube_format(&catalog, Some(1080), true).expect("mpv 1080");
        assert_eq!(mpv_1080.active_quality, Some(1080));
        assert_eq!(mpv_1080.stream_url, "https://cdn.example/1080_vid.mp4");
        assert_eq!(mpv_1080.audio_url.as_deref(), Some("https://cdn.example/audio_hi.webm"));

        // libmpv capped at 720p prefers muxed 720p (no separate audio_url needed)
        let mpv_720 = select_youtube_format(&catalog, Some(720), true).expect("mpv 720");
        assert_eq!(mpv_720.active_quality, Some(720));
        assert_eq!(mpv_720.stream_url, "https://cdn.example/720_mux.mp4");
        assert!(mpv_720.audio_url.is_none());

        // HTML5 (muxed only) exposes only muxed heights [720, 360] and respects 360p cap
        let html5_360 = select_youtube_format(&catalog, Some(360), false).expect("html5 360");
        assert_eq!(html5_360.available_qualities, vec![720, 360]);
        assert_eq!(html5_360.active_quality, Some(360));
        assert_eq!(html5_360.stream_url, "https://cdn.example/360_mux.mp4");
        assert!(html5_360.audio_url.is_none());
    }

    #[tokio::test]
    async fn list_watch_shelf_populates_series_metadata_for_linked_seasons() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbHandle::open(dir.path().join("kyaru.db")).unwrap();

        let (series_uid, s1_uid, standalone_uid) = db
            .write(DbPriority::High, |conn| {
                let series = crate::db::library::create_series_conn(
                    conn,
                    "dev-test",
                    crate::db::models::CreateSeriesInput {
                        title: "Sousou no Frieren".into(),
                        variant: String::new(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        unit_count_target: 0,
                        extra_data: std::collections::BTreeMap::new(),
                    },
                )?;
                let s1 = crate::db::library::create_work(
                    conn,
                    "dev-test",
                    crate::db::models::CreateWorkInput {
                        title: "Sousou no Frieren Season 1".into(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Anime".into(),
                        status: crate::db::models::WorkStatus::Active,
                        tracking_status: crate::db::models::TrackingStatus::Ongoing,
                        language: "Japanese".into(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 28,
                        extra_data: std::collections::BTreeMap::new(),
                        tag_uids: vec![],
                        series_uid: Some(series.uid.clone()),
                        series_order: Some(1.0),
                        series_label: "Season 1".into(),
                    },
                )?;
                let s1_id: i64 = conn.query_row(
                    "SELECT id FROM works WHERE uid = ?1",
                    params![s1.work.uid],
                    |r| r.get(0),
                )?;
                conn.execute(
                    "INSERT INTO units (
                        uid, work_id, work_uid, unit_kind, sort_index, number_label, title,
                        character_count, page_count, duration_seconds, tracking_status,
                        media_asset_uri, reader_progress_json, created_at, updated_at, updated_by_device_id
                     ) VALUES (?1, ?2, ?3, 'episode', 1, 'Ep. 1', 'Episode 1', 0, 0, 1440, 'Ongoing', '/videos/frieren_s1_01.mkv', '{}', 1, 1, 'dev-test')",
                    params!["unit-frieren-s1-1", s1_id, s1.work.uid],
                )?;

                let standalone = crate::db::library::create_work(
                    conn,
                    "dev-test",
                    crate::db::models::CreateWorkInput {
                        title: "Standalone Movie".into(),
                        variant: String::new(),
                        category: MediaCategory::Watching,
                        subcategory: "Movie".into(),
                        status: crate::db::models::WorkStatus::Active,
                        tracking_status: crate::db::models::TrackingStatus::Ongoing,
                        language: "Japanese".into(),
                        description: String::new(),
                        cover_blob_sha256: None,
                        character_count_target: 0,
                        unit_count_target: 1,
                        extra_data: std::collections::BTreeMap::new(),
                        tag_uids: vec![],
                        series_uid: None,
                        series_order: None,
                        series_label: String::new(),
                    },
                )?;
                let standalone_id: i64 = conn.query_row(
                    "SELECT id FROM works WHERE uid = ?1",
                    params![standalone.work.uid],
                    |r| r.get(0),
                )?;
                conn.execute(
                    "INSERT INTO units (
                        uid, work_id, work_uid, unit_kind, sort_index, number_label, title,
                        character_count, page_count, duration_seconds, tracking_status,
                        media_asset_uri, reader_progress_json, created_at, updated_at, updated_by_device_id
                     ) VALUES (?1, ?2, ?3, 'episode', 1, '1', 'Movie', 0, 0, 5400, 'Ongoing', '/videos/movie.mkv', '{}', 1, 1, 'dev-test')",
                    params!["unit-standalone-1", standalone_id, standalone.work.uid],
                )?;

                Ok((series.uid, s1.work.uid, standalone.work.uid))
            })
            .await
            .unwrap();

        let shelf = db.read(|conn| list_watch_shelf(conn, false)).await.unwrap();
        let s1 = shelf.iter().find(|w| w.uid == s1_uid).expect("s1 on shelf");
        assert_eq!(s1.series_uid.as_deref(), Some(series_uid.as_str()));
        assert_eq!(s1.series_title.as_deref(), Some("Sousou no Frieren"));
        assert_eq!(s1.series_order, Some(1.0));
        assert_eq!(s1.series_label.as_deref(), Some("Season 1"));

        let standalone = shelf
            .iter()
            .find(|w| w.uid == standalone_uid)
            .expect("standalone on shelf");
        assert!(standalone.series_uid.is_none());
        assert!(standalone.series_title.is_none());
        assert!(standalone.series_order.is_none());
        assert!(standalone.series_label.is_none());
    }

    #[test]
    fn youtube_format_selection_caps_auto_at_1080p_prefers_hw_codec_muxed_live_and_extracts_headers()
    {
        let vod_json = serde_json::json!({
            "id": "dQw4w9WgXcQ",
            "is_live": false,
            "http_headers": {
                "User-Agent": "Mozilla/5.0 yt-dlp-client",
                "Accept-Language": "en-US,en;q=0.9"
            },
            "formats": [
                {
                    "url": "https://rr1.googlevideo.com/audio",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "ext": "m4a",
                    "protocol": "https",
                    "abr": 128.0
                },
                {
                    "url": "https://rr1.googlevideo.com/1080-av1",
                    "height": 1080,
                    "vcodec": "av01.0.08M.08",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "tbr": 5000.0
                },
                {
                    "url": "https://rr1.googlevideo.com/1080-avc1",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "tbr": 3200.0
                },
                {
                    "url": "https://rr1.googlevideo.com/2160-vp9",
                    "height": 2160,
                    "vcodec": "vp09.00.51.08",
                    "acodec": "none",
                    "ext": "webm",
                    "protocol": "https",
                    "tbr": 18000.0
                }
            ]
        });

        let vod_catalog = parse_youtube_format_catalog(&vod_json, None);
        assert_eq!(catalog_cache_ttl_secs(&vod_catalog), YOUTUBE_CATALOG_CACHE_TTL_SECS);

        // Auto (None) caps at 1080p, picks hardware-friendly avc1 over higher-bitrate av01,
        // extracts User-Agent + extra headers, and still exposes 2160p in available_qualities.
        let auto_pick = select_youtube_format(&vod_catalog, None, true).unwrap();
        assert_eq!(auto_pick.active_quality, Some(1080));
        assert_eq!(auto_pick.available_qualities, vec![2160, 1080]);
        assert_eq!(auto_pick.stream_url, "https://rr1.googlevideo.com/1080-avc1");
        assert_eq!(
            auto_pick.audio_url.as_deref(),
            Some("https://rr1.googlevideo.com/audio")
        );
        assert_eq!(
            auto_pick.user_agent.as_deref(),
            Some("Mozilla/5.0 yt-dlp-client")
        );
        assert_eq!(
            auto_pick.http_headers.get("Accept-Language").map(String::as_str),
            Some("en-US,en;q=0.9")
        );

        // Explicit 2160p request still selects 4K.
        let explicit_4k = select_youtube_format(&vod_catalog, Some(2160), true).unwrap();
        assert_eq!(explicit_4k.active_quality, Some(2160));
        assert_eq!(explicit_4k.stream_url, "https://rr1.googlevideo.com/2160-vp9");

        // Active livestream prefers single-connection muxed HLS over split DASH.
        let live_json = serde_json::json!({
            "id": "live1234567",
            "is_live": true,
            "live_status": "is_live",
            "formats": [
                {
                    "url": "https://manifest.googlevideo.com/live-1080.m3u8",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "mp4a.40.2",
                    "ext": "mp4",
                    "protocol": "m3u8_native",
                    "tbr": 4500.0
                },
                {
                    "url": "https://rr1.googlevideo.com/live-1440-dash",
                    "height": 1440,
                    "vcodec": "vp09.00.51.08",
                    "acodec": "none",
                    "ext": "webm",
                    "protocol": "https",
                    "tbr": 9000.0
                },
                {
                    "url": "https://rr1.googlevideo.com/live-audio",
                    "vcodec": "none",
                    "acodec": "opus",
                    "ext": "webm",
                    "protocol": "https",
                    "abr": 128.0
                }
            ]
        });
        let live_catalog = parse_youtube_format_catalog(&live_json, None);
        assert_eq!(
            catalog_cache_ttl_secs(&live_catalog),
            YOUTUBE_LIVE_CATALOG_CACHE_TTL_SECS
        );
        let live_pick = select_youtube_format(&live_catalog, None, true).unwrap();
        assert_eq!(
            live_pick.stream_url,
            "https://manifest.googlevideo.com/live-1080.m3u8"
        );
        assert!(live_pick.audio_url.is_none());

        // Ended or post-live streams must be treated as seekable VODs even with stale is_live: true
        assert!(!compute_youtube_is_live(Some(true), Some("was_live")));
        assert!(!compute_youtube_is_live(Some(true), Some("post_live")));
        assert!(!compute_youtube_is_live(Some(true), Some("not_live")));
        assert!(compute_youtube_is_live(Some(false), Some("is_live")));
        assert!(compute_youtube_is_live(Some(true), None));
        assert!(!compute_youtube_is_live(None, None));
    }

    #[test]
    fn ytdlp_cookie_config_validates_and_builds_cli_args() {
        assert!(ytdlp_cookie_args(&YtdlpCookieConfig::default()).is_empty());

        let browser_cfg = validate_and_normalize_cookie_config(YtdlpCookieConfig {
            mode: YtdlpCookieMode::Browser,
            browser: "  Firefox ".into(),
            browser_profile: "default-release".into(),
            cookies_file_path: String::new(),
        })
        .unwrap();
        assert_eq!(
            ytdlp_cookie_args(&browser_cfg),
            vec!["--cookies-from-browser", "firefox:default-release"]
        );

        let bad_browser = validate_and_normalize_cookie_config(YtdlpCookieConfig {
            mode: YtdlpCookieMode::Browser,
            browser: "netscape".into(),
            browser_profile: String::new(),
            cookies_file_path: String::new(),
        });
        assert!(bad_browser.is_err());

        let dir = tempfile::tempdir().unwrap();
        let cookies_path = dir.path().join("cookies.txt");
        std::fs::write(&cookies_path, "# Netscape HTTP Cookie File\n").unwrap();
        let file_cfg = validate_and_normalize_cookie_config(YtdlpCookieConfig {
            mode: YtdlpCookieMode::File,
            browser: String::new(),
            browser_profile: String::new(),
            cookies_file_path: cookies_path.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert_eq!(
            ytdlp_cookie_args(&file_cfg),
            vec!["--cookies", &cookies_path.to_string_lossy()]
        );

        let missing_file = validate_and_normalize_cookie_config(YtdlpCookieConfig {
            mode: YtdlpCookieMode::File,
            browser: String::new(),
            browser_profile: String::new(),
            cookies_file_path: dir.path().join("missing.txt").to_string_lossy().into_owned(),
        });
        assert!(missing_file.is_err());
    }

    #[test]
    fn youtube_format_selection_filters_unplayable_prefers_direct_https_over_vod_hls_and_matches_client_audio()
    {
        let json = serde_json::json!({
            "id": "abc123XYZ00",
            "is_live": false,
            "cookies": "VISITOR_INFO1_LIVE=xyz; Domain=.youtube.com; Path=/",
            "formats": [
                {
                    "format_id": "drm-1080",
                    "url": "https://rr1.googlevideo.com/drm",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "mp4a.40.2",
                    "ext": "mp4",
                    "protocol": "https",
                    "has_drm": true,
                    "tbr": 9000.0
                },
                {
                    "format_id": "dash-seg-1080",
                    "url": "https://manifest.googlevideo.com/dash-seg",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "http_dash_segments",
                    "tbr": 8000.0
                },
                {
                    "format_id": "sabr-1080",
                    "url": "https://rr1.googlevideo.com/sabr",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "sabr",
                    "tbr": 7000.0
                },
                {
                    "format_id": "frag-1080",
                    "url": "https://rr1.googlevideo.com/frag",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "fragments": [{ "url": "https://rr1.googlevideo.com/seg1" }],
                    "tbr": 6500.0
                },
                {
                    "format_id": "96",
                    "url": "https://manifest.googlevideo.com/web_safari_1080.m3u8",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "mp4a.40.2",
                    "ext": "mp4",
                    "protocol": "m3u8_native",
                    "tbr": 5000.0,
                    "http_headers": { "User-Agent": "Mozilla/5.0 Safari" }
                },
                {
                    "format_id": "137",
                    "url": "https://rr1.googlevideo.com/1080-direct",
                    "height": 1080,
                    "vcodec": "avc1.640028",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "tbr": 3200.0,
                    "http_headers": { "User-Agent": "AndroidVR/1.0" }
                },
                {
                    "format_id": "251-other",
                    "url": "https://rr1.googlevideo.com/audio-other-client",
                    "vcodec": "none",
                    "acodec": "opus",
                    "ext": "webm",
                    "protocol": "https",
                    "abr": 160.0,
                    "http_headers": { "User-Agent": "OtherClient/2.0" }
                },
                {
                    "format_id": "140-vr",
                    "url": "https://rr1.googlevideo.com/audio-vr",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "ext": "m4a",
                    "protocol": "https",
                    "abr": 128.0,
                    "http_headers": { "User-Agent": "AndroidVR/1.0" }
                },
                {
                    "format_id": "18",
                    "url": "https://rr1.googlevideo.com/360-muxed",
                    "height": 360,
                    "vcodec": "avc1.42001E",
                    "acodec": "mp4a.40.2",
                    "ext": "mp4",
                    "protocol": "https",
                    "tbr": 500.0,
                    "http_headers": { "User-Agent": "AndroidVR/1.0" }
                }
            ]
        });

        let catalog = parse_youtube_format_catalog(&json, None);
        // DRM, http_dash_segments, sabr, and non-HLS fragmented formats are excluded.
        assert!(catalog
            .formats
            .iter()
            .all(|f| !matches!(
                f.format_id.as_deref(),
                Some("drm-1080" | "dash-seg-1080" | "sabr-1080" | "frag-1080")
            )));

        let candidates = select_youtube_format_candidates(&catalog, None, true);
        assert!(candidates.len() >= 3);

        // Candidate 0: direct HTTPS 1080p DASH beats web_safari 1080p m3u8_native on VODs,
        // pairs with the same-User-Agent audio stream, and preserves extracted cookies.
        assert_eq!(candidates[0].stream_url, "https://rr1.googlevideo.com/1080-direct");
        assert_eq!(
            candidates[0].audio_url.as_deref(),
            Some("https://rr1.googlevideo.com/audio-vr")
        );
        assert_eq!(candidates[0].user_agent.as_deref(), Some("AndroidVR/1.0"));
        assert_eq!(
            candidates[0].cookies.as_deref(),
            Some("VISITOR_INFO1_LIVE=xyz; Domain=.youtube.com; Path=/")
        );

        // Candidate 1 & 2 include the HLS fallback and lower progressive MP4 fallback.
        let fallback_urls: Vec<&str> = candidates[1..].iter().map(|c| c.stream_url.as_str()).collect();
        assert!(fallback_urls.contains(&"https://manifest.googlevideo.com/web_safari_1080.m3u8"));
        assert!(fallback_urls.contains(&"https://rr1.googlevideo.com/360-muxed"));
    }

    #[tokio::test]
    async fn youtube_preflight_probe_skips_403_candidate_and_explains_all_rejected() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let resp = if first_line.contains("GET /good ") {
                    "HTTP/1.1 206 Partial Content\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK"
                } else {
                    "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                };
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();

        let bad = ResolvedYoutubeStream {
            stream_url: format!("http://{addr}/bad"),
            audio_url: None,
            user_agent: Some("TestUA/1.0".into()),
            http_headers: HashMap::new(),
            cookies: None,
            is_live: false,
            live_status: None,
            video_id: Some("dQw4w9WgXcQ".into()),
            available_qualities: vec![1080, 360],
            active_quality: Some(1080),
        };
        let good = ResolvedYoutubeStream {
            stream_url: format!("http://{addr}/good"),
            active_quality: Some(360),
            ..bad.clone()
        };

        // Skips 403 candidate and returns the 206 playable fallback.
        match pick_playable_youtube_candidate(&client, &[bad.clone(), good.clone()], None).await {
            CandidatePick::Selected(picked) => {
                assert_eq!(picked.stream_url, good.stream_url);
                assert_eq!(picked.active_quality, Some(360));
            }
            other => panic!("expected Selected fallback, got {other:?}"),
        }

        // When all candidates return 403, reports AllRejected(403) and surfaces JS-runtime hint.
        match pick_playable_youtube_candidate(&client, &[bad], None).await {
            CandidatePick::AllRejected { last_status } => {
                assert_eq!(last_status, 403);
                let warnings = parse_ytdlp_warnings(
                    "WARNING: [youtube] No supported JavaScript runtime could be found. Some formats may be missing.",
                );
                let err = format_youtube_rejected_error(last_status, &warnings).to_string();
                assert!(err.contains("HTTP 403 Forbidden"));
                assert!(err.contains("deno"));
            }
            other => panic!("expected AllRejected(403), got {other:?}"),
        }

        server.abort();
    }
}
