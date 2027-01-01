//! Bridge layer connecting Kyaru's `PlayController` (`session.rs`), `ocr/mod.rs`,
//! and Tauri/HTTP commands directly to Kimochi's ported `text_hook` engine.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::error::DbError;
use crate::play::ocr::OcrBlock;
use crate::play::wine::RunningGameProcess;

use super::{agent, clean, language, pick, process, store, through, translations, witness};

// ============================================================================
// Cleaning & Typewriter Deduplication Bridge (backed by text_hook::clean + translations)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextReplacementRule {
    pub id: String,
    pub pattern: String,
    pub replacement: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub builtin: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepeatHandling {
    #[default]
    Auto,
    Off,
    Fixed2,
    Fixed3,
    Fixed4,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextCleaningOptions {
    pub separate_speaker_names: bool,
    pub repeated_characters: RepeatHandling,
    pub join_split_lines: bool,
    pub remove_script_codes: bool,
}

impl Default for TextCleaningOptions {
    fn default() -> Self {
        Self {
            separate_speaker_names: true,
            repeated_characters: RepeatHandling::Auto,
            join_split_lines: true,
            remove_script_codes: true,
        }
    }
}

pub fn contains_japanese(text: &str) -> bool {
    pick::looks_japanese(text, language::japanese())
}

pub fn is_likely_noise_thread(name: &str, text: &str, sample_count: usize) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let generic = pick::is_generic(name, name);
    let has_jp = contains_japanese(trimmed);
    if !has_jp && (generic || sample_count > 3 || trimmed.chars().count() < 3) {
        return true;
    }
    clean::has_codes(trimmed) && !has_jp
}

pub fn extract_cumulative_delta(previous: &str, current: &str) -> String {
    if previous.is_empty() {
        return current.to_string();
    }
    if let Some(delta) = clean::new_sentence(previous, current) {
        return delta;
    }
    if current.starts_with(previous) && current.len() > previous.len() {
        let rest = current[previous.len()..].trim();
        if !rest.is_empty() {
            return rest.to_string();
        }
    }
    current.to_string()
}

pub fn apply_text_cleaning(
    raw: &str,
    opts: &TextCleaningOptions,
    rules: &[TextReplacementRule],
) -> String {
    let lang = language::japanese();
    let in_lang = translations::in_language(raw, lang);
    let repeats_val = match opts.repeated_characters {
        RepeatHandling::Auto => json!("auto"),
        RepeatHandling::Off => json!("off"),
        RepeatHandling::Fixed2 => json!(2),
        RepeatHandling::Fixed3 => json!(3),
        RepeatHandling::Fixed4 => json!(4),
    };
    let replacements_val: Vec<Value> = rules
        .iter()
        .filter(|r| r.enabled)
        .map(|r| {
            json!({
                "find": r.pattern,
                "replace": r.replacement,
                "regex": r.is_regex,
                "enabled": true,
            })
        })
        .collect();
    let defaults = json!({
        "stripCodes": opts.remove_script_codes,
        "repeats": repeats_val,
        "joinLines": opts.join_split_lines,
        "splitNames": opts.separate_speaker_names,
    });
    let game = json!({
        "replacements": replacements_val,
    });
    let cfg = clean::GameConfig::from_settings(&defaults, &game, lang);
    cfg.clean(&in_lang).unwrap_or_default()
}

#[derive(Debug, Clone)]
pub struct RevisionWindow {
    delay_ms: u64,
    pending_key: Option<String>,
    pending_text: Option<String>,
    pending_at_ms: u64,
}

impl RevisionWindow {
    pub fn new(delay_ms: u64) -> Self {
        Self {
            delay_ms,
            pending_key: None,
            pending_text: None,
            pending_at_ms: 0,
        }
    }

    pub fn push(&mut self, thread_key: &str, text: &str, now_ms: u64) -> Option<(String, String)> {
        if let (Some(prev_key), Some(prev_text)) = (&self.pending_key, &self.pending_text) {
            let same_thread = prev_key == thread_key;
            let within_window = now_ms.saturating_sub(self.pending_at_ms) <= self.delay_ms.max(100);
            if same_thread && within_window {
                if text == prev_text {
                    return None;
                }
                if text.starts_with(prev_text.as_str())
                    || clean::continues_in(prev_text, text, true)
                {
                    self.pending_text = Some(text.to_string());
                    self.pending_at_ms = now_ms;
                    return None;
                }
            }
            let emitted = (prev_key.clone(), prev_text.clone());
            self.pending_key = Some(thread_key.to_string());
            self.pending_text = Some(text.to_string());
            self.pending_at_ms = now_ms;
            return Some(emitted);
        }
        self.pending_key = Some(thread_key.to_string());
        self.pending_text = Some(text.to_string());
        self.pending_at_ms = now_ms;
        None
    }

    pub fn flush(&mut self) -> Option<(String, String)> {
        let key = self.pending_key.take()?;
        let text = self.pending_text.take()?;
        Some((key, text))
    }
}

// ============================================================================
// Auto-Thread Selection & OCR Witness Bridge (backed by text_hook::pick + witness)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPickResult {
    pub key: String,
    pub score: f64,
    pub matched_chars: usize,
    pub effective_chars: usize,
    pub in_largest_block: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WitnessVerdict {
    Shown,
    Within,
    Earlier,
    Other(String),
    Unhooked,
    Unclear,
}

#[derive(Debug, Clone)]
pub struct ThreadCandidate<'a> {
    pub key: &'a str,
    pub hookcode: &'a str,
    pub name: &'a str,
    pub text: &'a str,
    pub recent_burst: usize,
    pub sample_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WitnessAction {
    None,
    RequestWitnessRead,
    SwitchThread(String),
    DropSelectedThread,
}

#[derive(Debug, Clone, Default)]
pub struct WitnessTracker {
    pub vouched_at_ms: Option<i64>,
    pub missed_clicks: u32,
    pub last_rival_ms: Option<i64>,
    pub unsure_streak: u32,
    pub recent_sent: VecDeque<String>,
}

impl WitnessTracker {
    pub fn reset_for_selection(&mut self, now_ms: i64) {
        self.vouched_at_ms = Some(now_ms);
        self.missed_clicks = 0;
        self.last_rival_ms = None;
        self.unsure_streak = 0;
        self.recent_sent.clear();
    }

    pub fn note_selected_line(&mut self, text: &str, now_ms: i64) {
        self.vouched_at_ms = Some(now_ms);
        self.missed_clicks = 0;
        self.unsure_streak = 0;
        self.recent_sent.push_front(text.to_string());
        self.recent_sent.truncate(4);
    }

    pub fn note_rival_line(&mut self, now_ms: i64) -> WitnessAction {
        let is_new_click = self
            .last_rival_ms
            .is_none_or(|prev| now_ms.saturating_sub(prev) >= 1500);
        if is_new_click {
            self.missed_clicks += 1;
            self.last_rival_ms = Some(now_ms);
        }
        if self.missed_clicks >= 3 {
            WitnessAction::RequestWitnessRead
        } else {
            WitnessAction::None
        }
    }

    pub fn evaluate_witness(
        &mut self,
        selected_key: &str,
        candidates: &[ThreadCandidate<'_>],
        blocks: &[OcrBlock],
        now_ms: i64,
    ) -> WitnessAction {
        let lang = language::japanese();
        let ocr_blocks = to_pick_blocks(blocks);
        let selected_text = candidates
            .iter()
            .find(|c| c.key == selected_key)
            .map(|c| c.text)
            .unwrap_or_default();
        let earlier: Vec<&str> = self.recent_sent.iter().map(String::as_str).collect();
        let others: Vec<witness::Other<'_>> = candidates
            .iter()
            .filter(|c| c.key != selected_key)
            .map(|c| witness::Other {
                key: c.key,
                text: c.text,
                generic: pick::is_generic(c.hookcode, c.name),
                count: c.sample_count,
                fresh: true,
            })
            .collect();
        match witness::judge(selected_text, &earlier, &others, &ocr_blocks, lang) {
            witness::Verdict::Shown | witness::Verdict::Within | witness::Verdict::Earlier => {
                self.vouched_at_ms = Some(now_ms);
                self.missed_clicks = 0;
                self.unsure_streak = 0;
                WitnessAction::None
            }
            witness::Verdict::Other(other_key) => {
                self.missed_clicks = 0;
                self.unsure_streak = 0;
                WitnessAction::SwitchThread(other_key)
            }
            witness::Verdict::Unhooked => {
                self.unsure_streak += 1;
                if self.unsure_streak >= 3 {
                    WitnessAction::DropSelectedThread
                } else {
                    WitnessAction::None
                }
            }
            witness::Verdict::Unclear => {
                self.unsure_streak += 1;
                if self.unsure_streak >= 3 && self.missed_clicks >= 3 {
                    WitnessAction::DropSelectedThread
                } else {
                    WitnessAction::None
                }
            }
        }
    }
}

fn to_pick_blocks(blocks: &[OcrBlock]) -> Vec<pick::Block> {
    blocks
        .iter()
        .map(|b| pick::Block {
            text: b.text.clone(),
            area: b.area,
        })
        .collect()
}

fn to_pick_candidates<'a>(candidates: &'a [ThreadCandidate<'a>]) -> Vec<pick::Candidate<'a>> {
    candidates
        .iter()
        .map(|c| pick::Candidate {
            key: c.key,
            hookcode: c.hookcode,
            name: c.name,
            text: c.text,
            recent: c.recent_burst,
            count: c.sample_count,
            noise: 0.0,
        })
        .collect()
}

pub fn rank_candidates_against_blocks(
    candidates: &[ThreadCandidate<'_>],
    blocks: &[OcrBlock],
) -> Vec<ThreadPickResult> {
    let lang = language::japanese();
    let pick_blocks = to_pick_blocks(blocks);
    let pick_cands = to_pick_candidates(candidates);
    let scored = pick::score(&pick_cands, &pick_blocks, lang);
    let mut results = Vec::new();
    if let Some(best) = pick::chosen(&scored, 6.0, lang) {
        results.push(ThreadPickResult {
            key: best.key.clone(),
            score: best.effective,
            matched_chars: best.matched,
            effective_chars: best.effective.round() as usize,
            in_largest_block: true,
        });
    }
    for s in scored {
        if results.iter().any(|r| r.key == s.key) {
            continue;
        }
        results.push(ThreadPickResult {
            key: s.key,
            score: s.effective,
            matched_chars: s.matched,
            effective_chars: s.effective.round() as usize,
            in_largest_block: false,
        });
    }
    results
}

// ============================================================================
// Wrapper & Process Resolution Bridge (backed by text_hook::through + process)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookVia {
    pub app: String,
    pub auto: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookProcessChoice {
    pub pid: u32,
    pub name: String,
    pub exe: String,
    pub bits: u32,
    pub wine: bool,
    pub emulator_platform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookProcessesResponse {
    pub window: Option<String>,
    pub window_exe: Option<String>,
    pub processes: Vec<HookProcessChoice>,
}

pub fn program_name(path: &str) -> String {
    process::program_name(path)
}

pub fn resolve_target_process<'a>(
    window_pid: Option<u32>,
    window_app: Option<&str>,
    custom_hook_process: Option<&str>,
    running: &'a [RunningGameProcess],
) -> (Option<&'a RunningGameProcess>, Option<HookVia>) {
    let Some(pid) = window_pid else {
        return (None, None);
    };
    let kimochi_running: Vec<process::Running> = running
        .iter()
        .map(|r| process::Running {
            pid: r.pid,
            ppid: r.ppid,
            name: r.name.clone(),
        })
        .collect();
    let games = match (window_app, custom_hook_process) {
        (Some(app), Some(custom)) if !custom.trim().is_empty() => json!({
            app: {
                "exe": app,
                "customHookProcess": true,
                "hookProcess": custom,
            }
        }),
        _ => Value::Null,
    };
    let (resolved_pid, via) = through::resolve(
        pid,
        window_app,
        &games,
        || kimochi_running,
        |p| {
            running
                .iter()
                .find(|r| r.pid == p && (r.is_wine || r.emulator_platform.is_some()))
                .map(|r| r.pid)
        },
    );
    let proc_ref = running.iter().find(|r| r.pid == resolved_pid);
    let hook_via = via.map(|v| HookVia {
        app: v.app,
        auto: v.auto,
    });
    (proc_ref, hook_via)
}

pub fn list_hookable_process_choices(
    running: &[RunningGameProcess],
    exclude_pid: Option<u32>,
) -> Vec<HookProcessChoice> {
    let mut by_prog: BTreeMap<String, HookProcessChoice> = BTreeMap::new();
    for proc_info in running {
        if Some(proc_info.pid) == exclude_pid {
            continue;
        }
        let key = program_name(&proc_info.name);
        if key.is_empty() {
            continue;
        }
        by_prog.entry(key).or_insert_with(|| HookProcessChoice {
            pid: proc_info.pid,
            name: proc_info.name.clone(),
            exe: proc_info
                .exe_path
                .clone()
                .unwrap_or_else(|| proc_info.name.clone()),
            bits: proc_info.bits.unwrap_or(64),
            wine: proc_info.is_wine,
            emulator_platform: proc_info.emulator_platform.clone(),
        });
    }
    by_prog.into_values().collect()
}

// ============================================================================
// Agent Scripts Bridge (backed by text_hook::agent)
// ============================================================================

pub const AGENT_EVENT_PREFIX: &str = "KIMOCHI_AGENT:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScriptEntry {
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub platform: Option<String>,
    pub custom: bool,
    pub score: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedAgentScript {
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub platform: Option<String>,
    pub custom: bool,
    pub matched_by: String,
}

pub fn compose_frida_bundle(script_path: &Path) -> Result<String, String> {
    let script_dir = script_path
        .parent()
        .ok_or_else(|| format!("Invalid script path: {}", script_path.display()))?;
    let loader_path = script_dir.join("libLoader.js");
    let loader = if loader_path.is_file() {
        std::fs::read_to_string(&loader_path).map_err(|e| format!("libLoader.js: {e}"))?
    } else {
        String::new()
    };
    let dir_str = script_dir.to_string_lossy();
    let mission_str = script_path.to_string_lossy();
    Ok(agent::build_script(&loader, &dir_str, None, &mission_str))
}

pub fn search_agent_scripts(
    app_data_dir: &Path,
    _resource_dirs: &[PathBuf],
    query: Option<&str>,
    process_hint: Option<&str>,
    limit: usize,
) -> Vec<AgentScriptEntry> {
    let q = query.unwrap_or_default().trim().to_ascii_lowercase();
    let hint = process_hint.unwrap_or_default().trim().to_ascii_lowercase();
    let texthook_root = app_data_dir.join("texthook");
    let collection_dir = agent::scripts::installed_fast(&texthook_root);
    let mut results = Vec::new();
    for script in &agent::index::index().scripts {
        let title = script.title.clone();
        let file_name = script.file.clone();
        let mut score = if q.is_empty() {
            10
        } else if title.to_ascii_lowercase().contains(&q) {
            100
        } else if file_name.to_ascii_lowercase().contains(&q) {
            80
        } else if script.platform.to_ascii_lowercase().contains(&q) {
            60
        } else {
            continue;
        };
        if !hint.is_empty() && file_name.to_ascii_lowercase().contains(&hint) {
            score += 40;
        }
        let path = collection_dir
            .as_ref()
            .map(|d| d.join(&file_name).to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone());
        results.push(AgentScriptEntry {
            path,
            file_name,
            title,
            platform: Some(script.platform.clone()),
            custom: false,
            score,
        });
    }
    let custom_dir = app_data_dir.join(agent::custom::FOLDER);
    for custom in agent::custom::scan(&custom_dir) {
        let file_name = custom.file.clone();
        let title = custom.title.unwrap_or_else(|| file_name.clone());
        if !q.is_empty()
            && !title.to_ascii_lowercase().contains(&q)
            && !file_name.to_ascii_lowercase().contains(&q)
        {
            continue;
        }
        results.push(AgentScriptEntry {
            path: custom_dir.join(&file_name).to_string_lossy().into_owned(),
            file_name,
            title,
            platform: custom.platform,
            custom: true,
            score: 120,
        });
    }
    results.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.title.cmp(&b.title)));
    results.truncate(limit.clamp(1, 200));
    results
}

pub fn match_agent_script_for_target(
    app_data_dir: &Path,
    _resource_dirs: &[PathBuf],
    window_title: &str,
    app_name: Option<&str>,
    exe_path: Option<&str>,
    _emulator_platform: Option<&str>,
) -> Option<MatchedAgentScript> {
    let exe_str = exe_path.or(app_name).unwrap_or_default();
    let exe = Path::new(exe_str);
    let steam = agent::index::steam_app_id(exe);
    let custom_dir = app_data_dir.join(agent::custom::FOLDER);
    let custom_opt = custom_dir.is_dir().then_some(custom_dir.as_path());
    let target = process::Target {
        pid: 0,
        exe: exe.to_path_buf(),
        bits: 64,
        arm64: false,
        wine: None,
    };
    let title_opt = (!window_title.trim().is_empty()).then_some(window_title);
    let hit = agent::script_for(
        &target,
        title_opt,
        "ja",
        agent::Sources {
            collection: true,
            custom: custom_opt,
        },
    )?;
    let texthook_root = app_data_dir.join("texthook");
    let path = if let Some(p) = &hit.path {
        p.to_string_lossy().into_owned()
    } else if let Some(col) = agent::scripts::installed_fast(&texthook_root) {
        col.join(&hit.file).to_string_lossy().into_owned()
    } else {
        hit.file.clone()
    };
    let matched_by = if hit.path.is_some() {
        "custom"
    } else if steam.is_some() {
        "steam_app_id"
    } else if title_opt.is_some() {
        "window_title"
    } else {
        "exe"
    };
    Some(MatchedAgentScript {
        path,
        file_name: hit.file.clone(),
        title: hit.title.clone(),
        platform: Some(hit.platform.clone()),
        custom: hit.path.is_some(),
        matched_by: matched_by.to_string(),
    })
}

// ============================================================================
// Hook Engine Store Bridge (backed by text_hook::store + kimochi-hookd)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnginePackageId {
    LunaHook,
    Textractor,
    FridaNative,
    FridaWine,
    AgentScripts,
    OcrPaddle,
    OcrVocr6,
    OcrMeiki,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageInstallSource {
    BuiltIn,
    UserOverride,
    NotInstalled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnginePackageStatus {
    pub id: EnginePackageId,
    pub name: String,
    pub license: String,
    pub installed: bool,
    pub source: PackageInstallSource,
    pub bundled_available: bool,
    pub version: Option<String>,
    pub pinned_version: String,
    pub install_dir: String,
    pub has_rollback: bool,
    pub file_count: usize,
    pub installed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineDownloadProgressEvent {
    pub package_id: EnginePackageId,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEnginesOverview {
    pub packages: Vec<EnginePackageStatus>,
    pub helper_available: bool,
    pub helper_path: Option<String>,
    pub active_session_blocks_updates: bool,
}

pub fn default_system_resource_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            dirs.push(parent.to_path_buf());
            dirs.push(parent.join("resources"));
        }
    }
    let manifest_resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
    if manifest_resources.is_dir() {
        dirs.push(manifest_resources);
    }
    dirs
}

/// Locates `kimochi-hookd-x64.exe` / `kimochi-hookd.exe` in user overrides,
/// bundled resource directories, or alongside the executable.
pub fn locate_hook_helper(app_data_dir: &Path, resource_dirs: &[PathBuf]) -> Option<PathBuf> {
    let names = ["kimochi-hookd-x64.exe", "kimochi-hookd.exe"];
    let mut candidates = Vec::new();
    for name in names {
        candidates.push(app_data_dir.join("texthook").join("helper").join(name));
        candidates.push(app_data_dir.join("texthook").join("hookd").join(name));
        candidates.push(app_data_dir.join("texthook").join(name));
    }
    for res in resource_dirs {
        for name in names {
            candidates.push(res.join("hookd").join(name));
            candidates.push(res.join("texthook").join("helper").join(name));
            candidates.push(res.join("texthook").join(name));
            candidates.push(res.join(name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in names {
                candidates.push(dir.join("hookd").join(name));
                candidates.push(dir.join("texthook").join("helper").join(name));
                candidates.push(dir.join(name));
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn manifest_engine_id(id: EnginePackageId) -> Option<&'static str> {
    match id {
        EnginePackageId::LunaHook => Some("luna"),
        EnginePackageId::Textractor => Some("textractor"),
        EnginePackageId::FridaNative => {
            if cfg!(target_os = "linux") {
                Some("agent-linux-x64")
            } else if cfg!(target_os = "macos") {
                Some("agent-macos-arm64")
            } else if cfg!(target_arch = "aarch64") {
                Some("agent-arm64")
            } else {
                Some("agent-x64")
            }
        }
        EnginePackageId::FridaWine => Some("agent-wine"),
        EnginePackageId::AgentScripts
        | EnginePackageId::OcrPaddle
        | EnginePackageId::OcrVocr6
        | EnginePackageId::OcrMeiki => None,
    }
}

pub fn resolve_active_package_dir(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
) -> Option<(PathBuf, PackageInstallSource)> {
    let texthook_root = app_data_dir.join("texthook");
    if id == EnginePackageId::AgentScripts {
        if let Some(dir) = agent::scripts::installed_fast(&texthook_root) {
            return Some((dir, PackageInstallSource::UserOverride));
        }
        for res in resource_dirs {
            let candidate = res.join("texthook").join("agent_scripts");
            if candidate.is_dir() {
                return Some((candidate, PackageInstallSource::BuiltIn));
            }
        }
        return None;
    }
    if let Some(engine_id) = manifest_engine_id(id) {
        if let Some(dir) = store::installed(&texthook_root, engine_id) {
            return Some((dir, PackageInstallSource::UserOverride));
        }
        for res in resource_dirs {
            if let Some(dir) = store::installed(&res.join("texthook"), engine_id) {
                return Some((dir, PackageInstallSource::BuiltIn));
            }
            let flat = res.join("texthook").join(engine_id);
            if flat.is_dir() {
                return Some((flat, PackageInstallSource::BuiltIn));
            }
        }
    }
    None
}

fn package_status(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    redact_paths: bool,
) -> EnginePackageStatus {
    let texthook_root = app_data_dir.join("texthook");
    let manifest = store::manifest();
    let (name, license, pinned_version, default_dir) = match id {
        EnginePackageId::LunaHook => {
            let eng = manifest.engines.get("luna");
            (
                "LunaHook".to_string(),
                eng.map(|e| e.license.clone())
                    .unwrap_or_else(|| "GPL-3.0".to_string()),
                eng.map(|e| e.version.clone())
                    .unwrap_or_else(|| "pinned".to_string()),
                eng.map(|e| store::engine_dir(&texthook_root, "luna", e))
                    .unwrap_or_else(|| texthook_root.join("luna")),
            )
        }
        EnginePackageId::Textractor => {
            let eng = manifest.engines.get("textractor");
            (
                "Textractor".to_string(),
                eng.map(|e| e.license.clone())
                    .unwrap_or_else(|| "GPL-3.0".to_string()),
                eng.map(|e| e.version.clone())
                    .unwrap_or_else(|| "pinned".to_string()),
                eng.map(|e| store::engine_dir(&texthook_root, "textractor", e))
                    .unwrap_or_else(|| texthook_root.join("textractor")),
            )
        }
        EnginePackageId::AgentScripts => {
            let idx = agent::index::index();
            (
                "Agent Scripts (0xDC00/scripts)".to_string(),
                "MIT".to_string(),
                idx.commit.chars().take(12).collect(),
                texthook_root.join("agent-scripts"),
            )
        }
        EnginePackageId::FridaNative => {
            let eid = manifest_engine_id(id).unwrap_or("agent-linux-x64");
            let eng = manifest.engines.get(eid);
            (
                "Frida (Native Agent Runtime)".to_string(),
                "wxWindows Library Licence 3.1".to_string(),
                eng.map(|e| e.version.clone())
                    .unwrap_or_else(|| "pinned".to_string()),
                eng.map(|e| store::engine_dir(&texthook_root, eid, e))
                    .unwrap_or_else(|| texthook_root.join(eid)),
            )
        }
        EnginePackageId::FridaWine => {
            let eng = manifest.engines.get("agent-wine");
            (
                "Frida (Wine/Proton Agent Runtime)".to_string(),
                "wxWindows Library Licence 3.1".to_string(),
                eng.map(|e| e.version.clone())
                    .unwrap_or_else(|| "pinned".to_string()),
                eng.map(|e| store::engine_dir(&texthook_root, "agent-wine", e))
                    .unwrap_or_else(|| texthook_root.join("agent-wine")),
            )
        }
        EnginePackageId::OcrPaddle => (
            "PaddleOCR".into(),
            "Apache-2.0".into(),
            "managed".into(),
            app_data_dir.join("models").join("ppocr"),
        ),
        EnginePackageId::OcrVocr6 => (
            "VOCR6".into(),
            "GPL-3.0".into(),
            "managed".into(),
            app_data_dir.join("models").join("vocr"),
        ),
        EnginePackageId::OcrMeiki => (
            "MeikiOCR".into(),
            "Apache-2.0".into(),
            "managed".into(),
            app_data_dir.join("models").join("meikiocr"),
        ),
    };

    let active = resolve_active_package_dir(app_data_dir, resource_dirs, id);
    let (installed, source, dir) = match active {
        Some((dir, src)) => (true, src, dir),
        None => (false, PackageInstallSource::NotInstalled, default_dir),
    };
    let file_count = if dir.is_dir() {
        walkdir::WalkDir::new(&dir)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .count()
    } else {
        0
    };
    EnginePackageStatus {
        id,
        name,
        license,
        installed,
        source,
        bundled_available: source == PackageInstallSource::BuiltIn,
        version: installed.then(|| pinned_version.clone()),
        pinned_version,
        install_dir: if redact_paths {
            String::new()
        } else {
            dir.to_string_lossy().into_owned()
        },
        has_rollback: false,
        file_count,
        installed_at_ms: None,
    }
}

pub fn get_engines_overview(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    active_session_blocks_updates: bool,
    redact_paths: bool,
) -> HookEnginesOverview {
    let helper = locate_hook_helper(app_data_dir, resource_dirs);
    let packages = vec![
        package_status(app_data_dir, resource_dirs, EnginePackageId::LunaHook, redact_paths),
        package_status(app_data_dir, resource_dirs, EnginePackageId::Textractor, redact_paths),
        package_status(app_data_dir, resource_dirs, EnginePackageId::AgentScripts, redact_paths),
        package_status(app_data_dir, resource_dirs, EnginePackageId::FridaNative, redact_paths),
        package_status(app_data_dir, resource_dirs, EnginePackageId::FridaWine, redact_paths),
    ];
    HookEnginesOverview {
        packages,
        helper_available: helper.is_some(),
        helper_path: if redact_paths {
            None
        } else {
            helper.map(|p| p.to_string_lossy().into_owned())
        },
        active_session_blocks_updates,
    }
}

pub async fn download_and_install_package<F>(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    active_session_blocks_updates: bool,
    cancel_flag: Option<Arc<AtomicBool>>,
    on_progress: F,
) -> Result<EnginePackageStatus, DbError>
where
    F: Fn(EngineDownloadProgressEvent) + Send + Sync + 'static,
{
    if active_session_blocks_updates {
        return Err(DbError::Conflict(
            "Stop the active hook session before installing or updating engines.".into(),
        ));
    }
    let app_data_dir = app_data_dir.to_path_buf();
    let resource_dirs = resource_dirs.to_vec();
    let texthook_root = app_data_dir.join("texthook");
    let on_progress = Arc::new(on_progress);
    tokio::task::spawn_blocking(move || {
        if cancel_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err(DbError::Validation("Engine download cancelled.".into()));
        }
        let fetch = store::HttpFetch::new().map_err(DbError::Validation)?;
        on_progress(EngineDownloadProgressEvent {
            package_id: id,
            phase: "downloading".into(),
            downloaded_bytes: 0,
            total_bytes: None,
            message: Some("Downloading verified package…".into()),
        });
        if id == EnginePackageId::AgentScripts {
            agent::scripts::install(&fetch, &texthook_root, &|received| {
                on_progress(EngineDownloadProgressEvent {
                    package_id: id,
                    phase: "downloading".into(),
                    downloaded_bytes: received,
                    total_bytes: None,
                    message: None,
                });
            })
            .map_err(DbError::Validation)?;
        } else if let Some(engine_id) = manifest_engine_id(id) {
            store::install(&fetch, &texthook_root, engine_id, &|done, total| {
                on_progress(EngineDownloadProgressEvent {
                    package_id: id,
                    phase: "downloading".into(),
                    downloaded_bytes: done,
                    total_bytes: Some(total),
                    message: None,
                });
            })
            .map_err(DbError::Validation)?;
        } else {
            return Err(DbError::Validation(format!(
                "Package {id:?} is managed by OCR Model Store."
            )));
        }
        on_progress(EngineDownloadProgressEvent {
            package_id: id,
            phase: "complete".into(),
            downloaded_bytes: 1,
            total_bytes: Some(1),
            message: Some("Installed and verified.".into()),
        });
        Ok(package_status(&app_data_dir, &resource_dirs, id, false))
    })
    .await
    .map_err(|e| DbError::Validation(e.to_string()))?
}

pub fn uninstall_package(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    active_session_blocks_updates: bool,
) -> Result<EnginePackageStatus, DbError> {
    if active_session_blocks_updates {
        return Err(DbError::Conflict(
            "Stop the active hook session before uninstalling engines.".into(),
        ));
    }
    let texthook_root = app_data_dir.join("texthook");
    if id == EnginePackageId::AgentScripts {
        if let Some(dir) = agent::scripts::installed_fast(&texthook_root) {
            let _ = std::fs::remove_dir_all(dir);
        }
    } else if let Some(engine_id) = manifest_engine_id(id) {
        if let Some(dir) = store::installed(&texthook_root, engine_id) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    Ok(package_status(app_data_dir, resource_dirs, id, false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    #[test]
    fn locate_hook_helper_finds_kimochi_hookd_in_user_and_resource_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let app_data = tmp.path().join("app_data");
        let res_dir = tmp.path().join("resources");

        assert!(locate_hook_helper(&app_data, std::slice::from_ref(&res_dir)).is_none());

        let bundled = res_dir.join("hookd").join("kimochi-hookd-x64.exe");
        std::fs::create_dir_all(bundled.parent().unwrap()).unwrap();
        std::fs::write(&bundled, b"MZ").unwrap();
        assert_eq!(
            locate_hook_helper(&app_data, std::slice::from_ref(&res_dir)),
            Some(bundled.clone())
        );

        let user_override = app_data
            .join("texthook")
            .join("helper")
            .join("kimochi-hookd-x64.exe");
        std::fs::create_dir_all(user_override.parent().unwrap()).unwrap();
        std::fs::write(&user_override, b"MZ").unwrap();
        assert_eq!(
            locate_hook_helper(&app_data, &[res_dir]),
            Some(user_override)
        );
    }

    #[test]
    fn apply_text_cleaning_strips_markup_repeats_and_multilingual_translations() {
        let opts = TextCleaningOptions::default();
        let rules = vec![TextReplacementRule {
            id: "r1".into(),
            pattern: "foo".into(),
            replacement: "bar".into(),
            is_regex: false,
            enabled: true,
            builtin: None,
        }];
        let raw = "<b>「こんにちは、foo！」</b>";
        let cleaned = apply_text_cleaning(raw, &opts, &rules);
        assert_eq!(cleaned, "「こんにちは、bar！」");

        // Multilingual KiriKiri-style line keeps Japanese and drops Chinese translation
        let multi = "「あっ、はい。なんですか？」「あっ、はい。なんですか？」「啊，不好意思。怎么了？」「啊，不好意思。怎么了？」";
        let cleaned_multi = apply_text_cleaning(multi, &opts, &[]);
        assert!(cleaned_multi.contains("あっ、はい。なんですか？"));
        assert!(!cleaned_multi.contains("怎么了"));
    }

    #[cfg(unix)]
    #[test]
    fn fake_kimochi_hookd_child_process_jsonl_roundtrip() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let fake_hookd = tmp.path().join("fake-kimochi-hookd.sh");
        // Emulates kimochi-hookd's JSONL protocol: emits ready on startup, then responds to
        // attach / insert / codepage / flush / quit commands on stdin with JSONL events on stdout.
        let script = r#"#!/bin/sh
echo '{"event":"ready","engine":"luna","version":"0.1.0","codepage":932,"flushMs":100}'
while IFS= read -r line; do
  case "$line" in
    *'"cmd":"attach"'*)
      echo '{"event":"attached","pid":4242,"bits":64}'
      echo '{"event":"thread","key":"4242:1000:a1:b2","pid":4242,"addr":"1000","ctx":"a1","ctx2":"b2","hookcode":"HSN-4@1000:Game.exe","name":"SiglusEngine"}'
      echo '{"event":"text","key":"4242:1000:a1:b2","pid":4242,"text":"「おはようございます！」"}'
      ;;
    *'"cmd":"insert"'*)
      echo '{"event":"thread","key":"4242:2000:c3:d4","pid":4242,"addr":"2000","ctx":"c3","ctx2":"d4","hookcode":"HB4@2000:Game.exe","name":"UserHook"}'
      ;;
    *'"cmd":"quit"'*)
      exit 0
      ;;
  esac
done
"#;
        std::fs::write(&fake_hookd, script).unwrap();
        std::fs::set_permissions(&fake_hookd, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut child = Command::new(&fake_hookd)
            .args(["luna", "--dir", "/tmp/luna", "--flush-ms", "100", "--codepage", "932"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn fake kimochi-hookd");

        let mut stdin = child.stdin.take().unwrap();
        let mut reader = BufReader::new(child.stdout.take().unwrap());

        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let ready: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(ready["event"], "ready");
        assert_eq!(ready["engine"], "luna");
        assert_eq!(ready["codepage"], 932);

        writeln!(
            stdin,
            "{}",
            json!({ "cmd": "attach", "pid": 4242, "bits": 64, "pcHooks": "auto" })
        )
        .unwrap();
        stdin.flush().unwrap();

        let mut events = Vec::new();
        for _ in 0..3 {
            line.clear();
            reader.read_line(&mut line).unwrap();
            events.push(serde_json::from_str::<Value>(&line).unwrap());
        }
        assert_eq!(events[0]["event"], "attached");
        assert_eq!(events[1]["event"], "thread");
        assert_eq!(events[1]["hookcode"], "HSN-4@1000:Game.exe");
        assert_eq!(events[2]["event"], "text");
        assert_eq!(events[2]["text"], "「おはようございます！」");

        writeln!(
            stdin,
            "{}",
            json!({ "cmd": "insert", "pid": 4242, "code": "HB4@2000:Game.exe" })
        )
        .unwrap();
        writeln!(stdin, "{}", json!({ "cmd": "quit" })).unwrap();
        stdin.flush().unwrap();

        line.clear();
        reader.read_line(&mut line).unwrap();
        let inserted: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(inserted["event"], "thread");
        assert_eq!(inserted["name"], "UserHook");

        let status = child.wait().unwrap();
        assert!(status.success());
    }
}

