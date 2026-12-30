//! Hook text normalization, typewriter `RevisionWindow` coalescing, cumulative
//! Unity box diffing, duplicate spam filtering, and thread noise heuristics.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

const MAX_LINE_CHARS: usize = 2000;
const RECENT_DEDUPE_CAP: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextReplacementRule {
    pub id: String,
    pub pattern: String,
    pub replacement: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default = "default_rule_enabled")]
    pub enabled: bool,
}

fn default_rule_enabled() -> bool {
    true
}

/// Applies ordered user plain-text and regex replacement rules to a cleaned
/// hook line (ignoring disabled or invalid regex rules safely).
pub fn apply_text_replacements(input: &str, rules: &[TextReplacementRule]) -> String {
    let mut current = input.to_string();
    for rule in rules {
        if !rule.enabled || rule.pattern.is_empty() {
            continue;
        }
        if rule.is_regex {
            if let Ok(re) = regex::Regex::new(&rule.pattern) {
                current = re.replace_all(&current, rule.replacement.as_str()).into_owned();
            }
        } else {
            current = current.replace(&rule.pattern, &rule.replacement);
        }
    }
    clean_hook_text(&current)
}

/// Strips control characters and common VN script markup (`\r`, ruby tags,
/// color/delay tags) while preserving readable dialogue text.
pub fn clean_hook_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch == '\r' || ch == '\u{feff}' || ch == '\0' {
            continue;
        }
        if ch.is_control() && ch != '\n' && ch != '\t' {
            continue;
        }
        if ch == ' ' || ch == '\t' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        prev_space = false;
        out.push(ch);
    }
    let trimmed = out.trim();
    if trimmed.chars().count() > MAX_LINE_CHARS {
        trimmed.chars().take(MAX_LINE_CHARS).collect()
    } else {
        trimmed.to_string()
    }
}

/// Returns true when `text` contains at least one Hiragana, Katakana, or CJK
/// Unified Ideograph character.
pub fn contains_japanese(text: &str) -> bool {
    text.chars().any(is_japanese_char)
}

pub fn is_japanese_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x309F // Hiragana
            | 0x30A0..=0x30FF // Katakana
            | 0x3400..=0x4DBF // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xFF66..=0xFF9F // Half-width Katakana
    )
}

/// Heuristic classifier for hiding noisy engine/HUD threads behind "Show likely noise".
pub fn is_likely_noise_thread(name: &str, latest_text: &str, recent_burst_count: usize) -> bool {
    let trimmed = latest_text.trim();
    if trimmed.is_empty() {
        return true;
    }
    // Rapidly spamming HUD/FPS/timer threads.
    if recent_burst_count >= 18 {
        return true;
    }
    let lower_name = name.to_ascii_lowercase();
    if lower_name.contains("console") || lower_name.contains("clipboard") {
        return true;
    }
    let char_count = trimmed.chars().count();
    let jp_count = trimmed.chars().filter(|&c| is_japanese_char(c)).count();
    // Purely ASCII/numeric identifiers, file paths, or script labels.
    if jp_count == 0 {
        if char_count <= 2 {
            return true;
        }
        if trimmed.contains(".ogg")
            || trimmed.contains(".wav")
            || trimmed.contains(".png")
            || trimmed.contains(".bmp")
            || trimmed.contains(":\\")
            || trimmed.chars().all(|c| c.is_ascii_digit() || c.is_ascii_punctuation() || c.is_whitespace())
        {
            return true;
        }
    }
    false
}

/// Strips the previously emitted prefix from cumulative text boxes (e.g. Unity
/// TextMeshPro NVL logs that keep appending to the same string).
pub fn extract_cumulative_delta(previous_box: &str, current_box: &str) -> String {
    if !previous_box.is_empty() && current_box.len() > previous_box.len() {
        if let Some(rest) = current_box.strip_prefix(previous_box) {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    current_box.to_string()
}

/// Coalesces typewriter/character-by-character bursts within `window_ms` and
/// drops spammed duplicate redraws.
#[derive(Debug, Clone)]
pub struct RevisionWindow {
    window_ms: u64,
    pending: Option<PendingRevision>,
    recent_emitted: VecDeque<String>,
}

#[derive(Debug, Clone)]
struct PendingRevision {
    thread_key: String,
    text: String,
    updated_at_ms: u64,
}

impl RevisionWindow {
    pub fn new(window_ms: u64) -> Self {
        Self {
            window_ms: window_ms.clamp(20, 3000),
            pending: None,
            recent_emitted: VecDeque::with_capacity(RECENT_DEDUPE_CAP),
        }
    }

    pub fn set_window_ms(&mut self, window_ms: u64) {
        self.window_ms = window_ms.clamp(20, 3000);
    }

    pub fn window_ms(&self) -> u64 {
        self.window_ms
    }

    /// Feeds a new raw piece from `thread_key` at `now_ms`.
    /// Returns any completed line ready to emit immediately.
    pub fn push(&mut self, thread_key: &str, raw_text: &str, now_ms: u64) -> Option<(String, String)> {
        let cleaned = clean_hook_text(raw_text);
        if cleaned.is_empty() {
            return None;
        }
        // If another thread speaks or the pending burst already expired, flush first.
        let mut ready = None;
        if let Some(prev) = &self.pending {
            let expired = now_ms.saturating_sub(prev.updated_at_ms) >= self.window_ms;
            let same_thread = prev.thread_key == thread_key;
            if same_thread && !expired {
                // Typewriter extension: `prev.text` is a prefix of `cleaned`.
                if cleaned.starts_with(&prev.text) {
                    self.pending = Some(PendingRevision {
                        thread_key: thread_key.to_string(),
                        text: cleaned,
                        updated_at_ms: now_ms,
                    });
                    return None;
                }
                // Redundant prefix shrink / redraw of the same prefix: ignore.
                if prev.text.starts_with(&cleaned) {
                    return None;
                }
            }
            ready = self.flush();
        }

        self.pending = Some(PendingRevision {
            thread_key: thread_key.to_string(),
            text: cleaned,
            updated_at_ms: now_ms,
        });
        ready
    }

    /// Flushes the pending line if `window_ms` has elapsed since its last update.
    pub fn poll_due(&mut self, now_ms: u64) -> Option<(String, String)> {
        let due = self
            .pending
            .as_ref()
            .is_some_and(|p| now_ms.saturating_sub(p.updated_at_ms) >= self.window_ms);
        if due {
            self.flush()
        } else {
            None
        }
    }

    /// Force-flushes the pending line (e.g. on session stop or thread switch),
    /// suppressing consecutive duplicate redraws.
    pub fn flush(&mut self) -> Option<(String, String)> {
        let pending = self.pending.take()?;
        if self.recent_emitted.back().is_some_and(|last| last == &pending.text) {
            return None;
        }
        if self.recent_emitted.len() >= RECENT_DEDUPE_CAP {
            self.recent_emitted.pop_front();
        }
        self.recent_emitted.push_back(pending.text.clone());
        Some((pending.thread_key, pending.text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_typewriter_burst_and_drops_duplicate_redraws() {
        let mut rw = RevisionWindow::new(250);
        assert_eq!(rw.push("t1", "こん", 1000), None);
        assert_eq!(rw.push("t1", "こんにち", 1080), None);
        assert_eq!(rw.push("t1", "こんにちは。", 1150), None);
        // Not due yet at 1350ms (200ms after 1150ms)
        assert_eq!(rw.poll_due(1350), None);
        // Due at 1400ms
        assert_eq!(
            rw.poll_due(1400),
            Some(("t1".into(), "こんにちは。".into()))
        );
        // Duplicate redraw right after is suppressed
        assert_eq!(rw.push("t1", "こんにちは。", 1500), None);
        assert_eq!(rw.poll_due(1800), None);
    }

    #[test]
    fn extracts_cumulative_box_delta_and_classifies_noise() {
        assert_eq!(
            extract_cumulative_delta("前のセリフ。", "前のセリフ。\n新しいセリフ！"),
            "新しいセリフ！"
        );
        assert!(is_likely_noise_thread("TextOutA", "C:\\game\\vo_001.ogg", 1));
        assert!(is_likely_noise_thread("Timer", "12345", 20));
        assert!(!is_likely_noise_thread("Siglus", "「おはよう、今日もいい天気だね。」", 1));
    }
}
