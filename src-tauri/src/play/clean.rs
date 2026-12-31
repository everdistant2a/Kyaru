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
    /// Optional built-in processor identifier from the Processing Pipeline
    /// (e.g. `"remove_repeated_lines"`, `"remove_angle_brackets"`).
    /// When `None`, runs as a standard plain-text or regex replacement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<String>,
}

fn default_rule_enabled() -> bool {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextCleaningOptions {
    #[serde(default)]
    pub repeated_characters: RepeatHandling,
    #[serde(default = "default_rule_enabled")]
    pub join_split_lines: bool,
    #[serde(default = "default_rule_enabled")]
    pub remove_script_codes: bool,
    #[serde(default = "default_rule_enabled")]
    pub separate_speaker_names: bool,
}

impl Default for TextCleaningOptions {
    fn default() -> Self {
        Self {
            repeated_characters: RepeatHandling::Auto,
            join_split_lines: true,
            remove_script_codes: true,
            separate_speaker_names: true,
        }
    }
}

fn is_shift_jis_char(c: char) -> bool {
    matches!(
        c,
        '\n'
            | '\t'
            | '\u{0020}'..='\u{007E}'
            | '\u{00A2}'..='\u{00F7}'
            | '\u{2010}'..='\u{266F}'
            | '\u{3000}'..='\u{30FF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{FF01}'..='\u{FF60}'
            | '\u{FF61}'..='\u{FF9F}'
    )
}

fn collapse_repeated_substring_line(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let n = chars.len();
    if n < 4 {
        return line.to_string();
    }
    for unit_len in 1..=(n / 2) {
        if n.is_multiple_of(unit_len) {
            let unit = &chars[..unit_len];
            if chars.chunks(unit_len).all(|chunk| chunk == unit) {
                return unit.iter().collect();
            }
        }
    }
    line.to_string()
}

fn apply_builtin_processor(input: &str, kind: &str, param: &str) -> String {
    use unicode_normalization::UnicodeNormalization;

    match kind {
        "remove_repeated_chars" => {
            let undone = undo_repeated_characters(input, RepeatHandling::Auto);
            if undone != input {
                undone
            } else {
                // Also collapse arbitrary runs of 2+ identical characters (AAABBBBCCCC -> ABC)
                let mut out = String::with_capacity(input.len());
                let mut prev: Option<char> = None;
                for ch in input.chars() {
                    if prev != Some(ch) {
                        out.push(ch);
                        prev = Some(ch);
                    }
                }
                out
            }
        }
        "remove_repeated_lines" => {
            let mut seen = Vec::<String>::new();
            for raw in input.lines() {
                let collapsed = collapse_repeated_substring_line(raw.trim());
                if !collapsed.is_empty() && !seen.contains(&collapsed) {
                    seen.push(collapsed);
                }
            }
            seen.join("\n")
        }
        "remove_control_chars" => input
            .chars()
            .filter(|&c| !c.is_control() || c == '\n' || c == '\t')
            .collect(),
        "target_language_filter" => input
            .lines()
            .filter(|line| line.chars().any(is_japanese_char))
            .collect::<Vec<_>>()
            .join("\n"),
        "remove_non_shift_jis" => input.chars().filter(|&c| is_shift_jis_char(c)).collect(),
        "remove_newlines" => input.replace(['\r', '\n'], ""),
        "remove_numbers" => input
            .chars()
            .filter(|&c| !c.is_ascii_digit() && !('\u{FF10}'..='\u{FF19}').contains(&c))
            .collect(),
        "remove_english_letters" => input
            .chars()
            .filter(|&c| !c.is_ascii_alphabetic())
            .collect(),
        "remove_curly_braces" => regex::Regex::new(r"\{[^}]*\}")
            .map(|re| re.replace_all(input, "").into_owned())
            .unwrap_or_else(|_| input.to_string()),
        "remove_angle_brackets" => regex::Regex::new(r"<[^>]*>")
            .map(|re| re.replace_all(input, "").into_owned())
            .unwrap_or_else(|_| input.to_string()),
        "extract_jp_brackets" => {
            let mut matches = Vec::new();
            let mut rest = input;
            while let Some(start) = rest.find('「') {
                let after = &rest[start + '「'.len_utf8()..];
                if let Some(end) = after.find('」') {
                    let inner = after[..end].trim();
                    if !inner.is_empty() {
                        matches.push(inner.to_string());
                    }
                    rest = &after[end + '」'.len_utf8()..];
                } else {
                    break;
                }
            }
            if matches.is_empty() {
                input.to_string()
            } else {
                matches.join("\n")
            }
        }
        "limit_lines" => {
            let max_lines = param.trim().parse::<usize>().unwrap_or(1).max(1);
            input
                .lines()
                .filter(|l| !l.trim().is_empty())
                .take(max_lines)
                .collect::<Vec<_>>()
                .join("\n")
        }
        "unicode_nfkc" => input.nfkc().collect(),
        _ => input.to_string(),
    }
}

/// Applies ordered user plain-text, regex, and built-in pipeline rules to a
/// cleaned hook line (ignoring disabled or invalid regex rules safely).
pub fn apply_text_replacements(input: &str, rules: &[TextReplacementRule]) -> String {
    let mut current = input.to_string();
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        if let Some(builtin) = rule.builtin.as_deref() {
            current = apply_builtin_processor(&current, builtin, &rule.replacement);
            continue;
        }
        if rule.pattern.is_empty() {
            continue;
        }
        if rule.is_regex {
            if let Ok(re) = regex::Regex::new(&rule.pattern) {
                current = re
                    .replace_all(&current, rule.replacement.as_str())
                    .into_owned();
            }
        } else {
            current = current.replace(&rule.pattern, &rule.replacement);
        }
    }
    clean_hook_text(&current)
}

/// Collapses game-engine repeated characters (e.g. `ここここ` -> `こ`).
pub fn undo_repeated_characters(input: &str, mode: RepeatHandling) -> String {
    if mode == RepeatHandling::Off || input.is_empty() {
        return input.to_string();
    }
    let chars: Vec<char> = input.chars().collect();
    if chars.len() < 4 {
        return input.to_string();
    }

    let detect_n = |n: usize| -> bool {
        if !chars.len().is_multiple_of(n) || chars.len() < n * 2 {
            return false;
        }
        chars.chunks_exact(n).all(|chunk| {
            let first = chunk[0];
            chunk.iter().all(|&c| c == first)
        })
    };

    let factor = match mode {
        RepeatHandling::Off => return input.to_string(),
        RepeatHandling::Fixed2 => 2,
        RepeatHandling::Fixed3 => 3,
        RepeatHandling::Fixed4 => 4,
        RepeatHandling::Auto => {
            if detect_n(4) {
                4
            } else if detect_n(3) {
                3
            } else if detect_n(2) {
                2
            } else {
                return input.to_string();
            }
        }
    };

    let mut out = String::with_capacity(input.len() / factor + 1);
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let mut run = 1;
        while i + run < chars.len() && chars[i + run] == ch {
            run += 1;
        }
        let emit = (run / factor).max(1);
        for _ in 0..emit {
            out.push(ch);
        }
        i += run;
    }
    out
}

/// Strips RPG Maker / VN engine markup and asset codes (e.g. `\c[1]`, `[color=#fff]`,
/// `chr01chr02`) when `remove_script_codes` is enabled.
pub fn remove_engine_script_codes(input: &str) -> String {
    let mut s = input.to_string();
    // RPG Maker escape codes: \c[1], \v[12], \n[1], \i[4], \{, \}, \., \|, \!, \<, \>, \^
    if let Ok(re) = regex::Regex::new(r"\\([cCvVnNiIpPgG]\[\d+\]|[{}|!.<>^$])") {
        s = re.replace_all(&s, "").into_owned();
    }
    // BBCode-like engine tags: [color=...], [/color], [ruby=...], [font=...]
    if let Ok(re) = regex::Regex::new(r"\[/?(?:color|font|size|ruby|rt|b|i|wait|speed|se|bgm|voice)(?:=[^\]]*)?\]") {
        s = re.replace_all(&s, "").into_owned();
    }
    // Asset/label identifiers embedded in Japanese lines (e.g. chr01chr02, bg_03a)
    if contains_japanese(&s) {
        if let Ok(re) = regex::Regex::new(r"(?:^|[\s\u3000])(?:chr|bg|cg|se|bgm|ev|sys|msg)[0-9_a-zA-Z]{2,}(?:[\s\u3000]|$)") {
            s = re.replace_all(&s, " ").into_owned();
        }
    }
    s
}

/// Joins lines broken mid-sentence by row-at-a-time engines (e.g. SiglusEngine).
pub fn join_unfinished_lines(input: &str) -> String {
    if !input.contains('\n') {
        return input.to_string();
    }
    let lines: Vec<&str> = input.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.len() <= 1 {
        return lines.first().copied().unwrap_or("").to_string();
    }
    let mut out = String::with_capacity(input.len());
    for (idx, line) in lines.iter().enumerate() {
        if idx > 0 {
            let prev = lines[idx - 1];
            let ends_sentence = prev.ends_with(['。', '！', '？', '!', '?', '」', '』', '）', ')']);
            let starts_quote = line.starts_with(['「', '『', '（', '(', '【']);
            if ends_sentence || starts_quote {
                out.push('\n');
            }
        }
        out.push_str(line);
    }
    out
}

/// Full Kimochi-style cleaning pipeline: basic control-char strip, repeat undo,
/// script-code removal, split-line joining, and ordered user replacements.
pub fn apply_text_cleaning(
    raw: &str,
    opts: &TextCleaningOptions,
    rules: &[TextReplacementRule],
) -> String {
    let mut text = clean_hook_text(raw);
    if text.is_empty() {
        return text;
    }
    if opts.remove_script_codes {
        text = remove_engine_script_codes(&text);
    }
    if opts.repeated_characters != RepeatHandling::Off {
        text = undo_repeated_characters(&text, opts.repeated_characters);
    }
    if opts.join_split_lines {
        text = join_unfinished_lines(&text);
    }
    if !rules.is_empty() {
        text = apply_text_replacements(&text, rules);
    } else {
        text = clean_hook_text(&text);
    }
    text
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

    #[test]
    fn applies_prebuilt_processing_pipeline_rules() {
        let mk = |builtin: &str, replacement: &str| TextReplacementRule {
            id: builtin.into(),
            pattern: String::new(),
            replacement: replacement.into(),
            is_regex: false,
            enabled: true,
            builtin: Some(builtin.into()),
        };

        assert_eq!(
            apply_text_replacements("AAABBBBCCCC", &[mk("remove_repeated_chars", "")]),
            "ABC"
        );
        assert_eq!(
            apply_text_replacements("ABCDABCDABCD", &[mk("remove_repeated_lines", "")]),
            "ABCD"
        );
        assert_eq!(
            apply_text_replacements(
                "{color=red}<ruby>漢字</ruby>123abc",
                &[
                    mk("remove_curly_braces", ""),
                    mk("remove_angle_brackets", ""),
                    mk("remove_numbers", ""),
                    mk("remove_english_letters", ""),
                ]
            ),
            "漢字"
        );
        assert_eq!(
            apply_text_replacements(
                "しろは「こんにちは」余計なテキスト",
                &[mk("extract_jp_brackets", "")]
            ),
            "こんにちは"
        );
        assert_eq!(
            apply_text_replacements("ＡＢＣ１２３", &[mk("unicode_nfkc", "")]),
            "ABC123"
        );
    }
}
