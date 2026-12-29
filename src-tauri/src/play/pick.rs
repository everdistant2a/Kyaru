//! OCR-guided automatic dialogue thread selection and exponential-backoff
//! continuous witness state machine.
//!
//! Eliminates manual thread hunting:
//! - Normalizes width, half-width voiced katakana (`ｶﾞ` -> `ガ`), and strips
//!   punctuation/whitespace while keeping `ー`.
//! - Scores candidate hook threads by exact containment against OCR screen
//!   blocks (preferring the largest dialogue block and engine-specific hooks
//!   over generic Win32 API hooks).
//! - Runs an exponential-backoff witness (`4s` -> `60s`) when rival threads
//!   fire while the chosen thread is silent (`MISSED_LINES = 3`), checking the
//!   last 4 emitted lines so a hook ahead of the screen is never falsely dropped.

use std::collections::VecDeque;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::clean::is_japanese_char;
use super::ocr::OcrBlock;

pub const PICK_MIN_MATCH_CHARS: usize = 6;
pub const MISSED_LINES_THRESHOLD: u32 = 3;
pub const MISS_BURST_GAP_MS: i64 = 1500;
pub const WITNESS_BASE_GAP: Duration = Duration::from_secs(4);
pub const WITNESS_MAX_GAP: Duration = Duration::from_secs(60);
pub const WITNESS_SILENT_RESET: Duration = Duration::from_secs(10);
pub const WITNESS_UNSURE_DROP: u32 = 3;
pub const WITNESS_RECENT_SENT_CAP: usize = 4;

const HALF_KANA: &str =
    "ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン";

fn fold_width(c: char) -> char {
    match c {
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFF01 + 0x21).unwrap_or(c),
        '\u{3000}' => ' ',
        '\u{FF66}'..='\u{FF9D}' => HALF_KANA
            .chars()
            .nth((c as u32 - 0xFF66) as usize)
            .unwrap_or(c),
        _ => c,
    }
}

fn combine_voiced_kana(kana: char, mark: char) -> Option<char> {
    match mark {
        '\u{FF9E}' if kana == 'ウ' => Some('ヴ'),
        '\u{FF9E}' if "カキクケコサシスセソタチツテトハヒフヘホ".contains(kana) => {
            char::from_u32(kana as u32 + 1)
        }
        '\u{FF9F}' if "ハヒフヘホ".contains(kana) => char::from_u32(kana as u32 + 2),
        _ => None,
    }
}

fn is_ignorable_punct(c: char) -> bool {
    c.is_whitespace()
        || c.is_ascii_punctuation()
        || "、。，．・：；？！゛゜´｀¨＾￣＿〃〆〇―‐─━—–／＼～∥｜…‥‘’“”（）〔〕［］｛｝〈〉《》「」『』【】＋－±×÷＝≠＜＞≦≧∞∴♪☆★○●◎◇◆□■△▲▽▼※→←↑↓〜｡｢｣､･«»„‚‹›¿¡"
            .contains(c)
}

/// Normalizes hooked and OCR text into a canonical comparison string.
pub fn normalize_for_match(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    for c in text.chars().map(fold_width) {
        if let Some(last) = folded.chars().last() {
            if let Some(joined) = combine_voiced_kana(last, c) {
                folded.pop();
                folded.push(joined);
                continue;
            }
        }
        folded.push(c);
    }
    folded
        .chars()
        .filter(|&c| c == 'ー' || !is_ignorable_punct(c))
        .flat_map(char::to_lowercase)
        .collect()
}

#[derive(Debug, Clone)]
pub struct ThreadCandidate<'a> {
    pub key: &'a str,
    pub name: &'a str,
    pub hookcode: &'a str,
    pub text: &'a str,
    pub recent_burst: usize,
    pub sample_count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPickResult {
    pub key: String,
    pub score: f64,
    pub matched_chars: usize,
    pub effective_chars: f64,
    pub in_largest_block: bool,
}

fn is_generic_api_hook(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "textouta"
            | "textoutw"
            | "exttextouta"
            | "exttextoutw"
            | "getglyphoutlinea"
            | "getglyphoutlinew"
            | "drawtexta"
            | "drawtextw"
            | "drawtextexa"
            | "drawtextexw"
            | "multibytetowidechar"
            | "widechartomultibyte"
    )
}

/// Ranks hook thread candidates against OCR blocks from the current game frame.
/// Returns candidates sorted best-first that meet `PICK_MIN_MATCH_CHARS`.
pub fn rank_candidates_against_blocks(
    candidates: &[ThreadCandidate<'_>],
    blocks: &[OcrBlock],
) -> Vec<ThreadPickResult> {
    if candidates.is_empty() || blocks.is_empty() {
        return Vec::new();
    }
    let norm_blocks: Vec<(String, bool)> = blocks
        .iter()
        .enumerate()
        .map(|(i, b)| (normalize_for_match(&b.text), i == 0))
        .filter(|(s, _)| !s.is_empty())
        .collect();
    if norm_blocks.is_empty() {
        return Vec::new();
    }

    let mut scored = Vec::new();
    for cand in candidates {
        let norm_cand = normalize_for_match(cand.text);
        let cand_len = norm_cand.chars().count();
        if cand_len < PICK_MIN_MATCH_CHARS {
            continue;
        }
        let mut best: Option<ThreadPickResult> = None;
        for (block_text, is_largest) in &norm_blocks {
            let matched = if block_text.contains(&norm_cand) {
                cand_len
            } else if norm_cand.contains(block_text.as_str()) {
                block_text.chars().count()
            } else {
                0
            };
            if matched < PICK_MIN_MATCH_CHARS {
                continue;
            }
            let coverage = (matched as f64) / (cand_len as f64);
            let effective = (matched as f64) * coverage;
            if effective < (PICK_MIN_MATCH_CHARS as f64) * 0.75 {
                continue;
            }
            let mut score = effective;
            if *is_largest {
                score += 25.0;
            }
            if !is_generic_api_hook(cand.name) {
                score += 15.0;
            }
            let jp_ratio = cand.text.chars().filter(|&c| is_japanese_char(c)).count() as f64
                / cand.text.chars().count().max(1) as f64;
            score += jp_ratio * 8.0;
            if cand.recent_burst >= 12 {
                score -= 20.0;
            }
            let res = ThreadPickResult {
                key: cand.key.to_string(),
                score,
                matched_chars: matched,
                effective_chars: effective,
                in_largest_block: *is_largest,
            };
            if best.as_ref().is_none_or(|prev| res.score > prev.score) {
                best = Some(res);
            }
        }
        if let Some(hit) = best {
            scored.push(hit);
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.matched_chars.cmp(&a.matched_chars))
    });
    scored
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WitnessAction {
    None,
    /// Trigger an OCR witness read of the game window.
    RequestWitnessRead,
    /// Switch active selection to a better-matching thread found on screen.
    SwitchThread(String),
    /// Drop the silent thread after repeated unsure reads.
    DropSelectedThread,
}

/// Exponential-backoff witness state machine for an active hook session.
#[derive(Debug, Clone)]
pub struct WitnessTracker {
    pub missed_clicks: u32,
    last_miss_ms: Option<i64>,
    last_selected_at_ms: Option<i64>,
    last_witness_at_ms: Option<i64>,
    pub current_gap: Duration,
    pub consecutive_unsure: u32,
    pub vouched_at_ms: Option<i64>,
    recent_sent_norm: VecDeque<String>,
}

impl Default for WitnessTracker {
    fn default() -> Self {
        Self {
            missed_clicks: 0,
            last_miss_ms: None,
            last_selected_at_ms: None,
            last_witness_at_ms: None,
            current_gap: WITNESS_BASE_GAP,
            consecutive_unsure: 0,
            vouched_at_ms: None,
            recent_sent_norm: VecDeque::with_capacity(WITNESS_RECENT_SENT_CAP),
        }
    }
}

impl WitnessTracker {
    pub fn reset_for_selection(&mut self, now_ms: i64) {
        self.missed_clicks = 0;
        self.last_miss_ms = None;
        self.last_selected_at_ms = Some(now_ms);
        self.current_gap = WITNESS_BASE_GAP;
        self.consecutive_unsure = 0;
        self.recent_sent_norm.clear();
    }

    pub fn note_selected_line(&mut self, text: &str, now_ms: i64) {
        self.missed_clicks = 0;
        self.consecutive_unsure = 0;
        self.last_selected_at_ms = Some(now_ms);
        let norm = normalize_for_match(text);
        if !norm.is_empty() {
            if self.recent_sent_norm.len() >= WITNESS_RECENT_SENT_CAP {
                self.recent_sent_norm.pop_front();
            }
            self.recent_sent_norm.push_back(norm);
        }
    }

    /// Called when a rival (non-selected) thread emits text. Returns
    /// `WitnessAction::RequestWitnessRead` once `MISSED_LINES_THRESHOLD` distinct
    /// click bursts have passed and the backoff interval has elapsed.
    pub fn note_rival_line(&mut self, now_ms: i64) -> WitnessAction {
        let is_new_click = self
            .last_miss_ms
            .is_none_or(|prev| now_ms.saturating_sub(prev) >= MISS_BURST_GAP_MS);
        if is_new_click {
            self.missed_clicks = self.missed_clicks.saturating_add(1);
            self.last_miss_ms = Some(now_ms);
        }
        if self.missed_clicks < MISSED_LINES_THRESHOLD {
            return WitnessAction::None;
        }
        // Reset backoff to base gap if selected thread has been silent >= 10s.
        let silent_long = self
            .last_selected_at_ms
            .is_none_or(|t| now_ms.saturating_sub(t) >= WITNESS_SILENT_RESET.as_millis() as i64);
        if silent_long {
            self.current_gap = WITNESS_BASE_GAP;
        }
        let gap_ms = self.current_gap.as_millis() as i64;
        if self
            .last_witness_at_ms
            .is_some_and(|prev| now_ms.saturating_sub(prev) < gap_ms)
        {
            return WitnessAction::None;
        }
        self.last_witness_at_ms = Some(now_ms);
        WitnessAction::RequestWitnessRead
    }

    /// Evaluates a fresh OCR witness frame against the selected thread and rivals.
    pub fn evaluate_witness(
        &mut self,
        selected_key: &str,
        candidates: &[ThreadCandidate<'_>],
        blocks: &[OcrBlock],
        now_ms: i64,
    ) -> WitnessAction {
        let ranked = rank_candidates_against_blocks(candidates, blocks);
        // Check if the screen still matches any of the last 4 emitted lines (hook ahead of render).
        let screen_matches_recent = blocks.iter().any(|b| {
            let nb = normalize_for_match(&b.text);
            !nb.is_empty()
                && self
                    .recent_sent_norm
                    .iter()
                    .any(|sent| nb.contains(sent.as_str()) || sent.contains(nb.as_str()))
        });
        if screen_matches_recent
            || ranked
                .first()
                .is_some_and(|top| top.key == selected_key)
        {
            self.vouched_at_ms = Some(now_ms);
            self.missed_clicks = 0;
            self.consecutive_unsure = 0;
            self.current_gap = (self.current_gap * 2).min(WITNESS_MAX_GAP);
            return WitnessAction::None;
        }
        if let Some(best) = ranked.first() {
            if best.key != selected_key {
                self.reset_for_selection(now_ms);
                self.vouched_at_ms = Some(now_ms);
                return WitnessAction::SwitchThread(best.key.clone());
            }
        }
        self.consecutive_unsure = self.consecutive_unsure.saturating_add(1);
        if self.consecutive_unsure >= WITNESS_UNSURE_DROP {
            self.consecutive_unsure = 0;
            self.missed_clicks = 0;
            return WitnessAction::DropSelectedThread;
        }
        WitnessAction::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::ocr::OcrLine;

    #[test]
    fn normalizes_width_half_kana_voiced_marks_and_punctuation() {
        assert_eq!(
            normalize_for_match("「ｶﾞｯｺｳへ７Ｆ行こうー！」"),
            "ガッコウへ7f行こうー"
        );
    }

    #[test]
    fn prefers_engine_hook_in_largest_block_over_nameplate_and_generic_api() {
        let blocks = vec![
            OcrBlock {
                text: "「今日は本当にいい天気だね、一緒に帰ろう。」".into(),
                lines: vec![OcrLine {
                    text: "「今日は本当にいい天気だね、一緒に帰ろう。」".into(),
                    x: 80.0,
                    y: 620.0,
                    width: 700.0,
                    height: 40.0,
                    confidence: 0.99,
                }],
                bbox: [80.0, 620.0, 780.0, 660.0],
                area: 28_000.0,
            },
            OcrBlock {
                text: "ヒロイン名前".into(),
                lines: vec![],
                bbox: [80.0, 540.0, 220.0, 570.0],
                area: 4200.0,
            },
        ];
        let cands = vec![
            ThreadCandidate {
                key: "t_name",
                name: "BGI_Name",
                hookcode: "HB1",
                text: "ヒロイン名前",
                recent_burst: 1,
                sample_count: 5,
            },
            ThreadCandidate {
                key: "t_generic",
                name: "TextOutW",
                hookcode: "HW-4",
                text: "「今日は本当にいい天気だね、一緒に帰ろう。」",
                recent_burst: 1,
                sample_count: 5,
            },
            ThreadCandidate {
                key: "t_engine",
                name: "BGI",
                hookcode: "HB0",
                text: "「今日は本当にいい天気だね、一緒に帰ろう。」",
                recent_burst: 1,
                sample_count: 5,
            },
        ];
        let ranked = rank_candidates_against_blocks(&cands, &blocks);
        assert_eq!(ranked[0].key, "t_engine");
        assert!(ranked[0].in_largest_block);
    }

    #[test]
    fn witness_tracks_backoff_vouches_recent_lines_and_switches_when_stale() {
        let mut wt = WitnessTracker::default();
        wt.reset_for_selection(0);
        wt.note_selected_line("「最初のセリフだよ。」", 100);

        // 3 rival clicks spaced >= 1500ms trigger a witness read.
        assert_eq!(wt.note_rival_line(2000), WitnessAction::None);
        assert_eq!(wt.note_rival_line(4000), WitnessAction::None);
        assert_eq!(wt.note_rival_line(6000), WitnessAction::RequestWitnessRead);

        // If screen still shows recent line, witness vouches & doubles backoff (4s -> 8s).
        let old_block = vec![OcrBlock {
            text: "「最初のセリフだよ。」".into(),
            lines: vec![],
            bbox: [0.0; 4],
            area: 10_000.0,
        }];
        let cands = vec![
            ThreadCandidate {
                key: "t_adv",
                name: "BGI_ADV",
                hookcode: "HB0",
                text: "「最初のセリフだよ。」",
                recent_burst: 0,
                sample_count: 5,
            },
            ThreadCandidate {
                key: "t_nvl",
                name: "BGI_NVL",
                hookcode: "HB2",
                text: "「こちらは新しいNVLモードの長い文章です。」",
                recent_burst: 1,
                sample_count: 3,
            },
        ];
        assert_eq!(
            wt.evaluate_witness("t_adv", &cands, &old_block, 6100),
            WitnessAction::None
        );
        assert_eq!(wt.current_gap, Duration::from_secs(8));

        // Now screen transitions to NVL thread -> witness switches automatically!
        let new_block = vec![OcrBlock {
            text: "「こちらは新しいNVLモードの長い文章です。」".into(),
            lines: vec![],
            bbox: [0.0; 4],
            area: 15_000.0,
        }];
        assert_eq!(
            wt.evaluate_witness("t_adv", &cands, &new_block, 20_000),
            WitnessAction::SwitchThread("t_nvl".into())
        );
    }
}
