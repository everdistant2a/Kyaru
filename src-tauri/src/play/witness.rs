//! Kimochi-style bigram-overlap OCR Witness (`witness.rs`).
//!
//! Evaluates a single on-demand OCR reading of the game window against the
//! currently selected hook thread and all rival threads, folding small kana
//! (`ゃ→や`, `っ→つ`) so minor OCR misreads never break thread matching.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::clean::contains_japanese;
use super::ocr::{group_ocr_lines_into_blocks, OcrLine};
use super::pick::normalize_for_match;

/// Minimum bigram overlap ratio for a thread's text to count as shown on screen.
pub const SHOWN_THRESHOLD: f64 = 0.6;
/// Minimum normalized character count before the screen can vouch for a thread.
pub const MIN_CHOSEN_CHARS: usize = 4;
/// Minimum normalized character count for a rival thread to take over.
pub const MIN_RIVAL_CHARS: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "threadKey")]
pub enum WitnessVerdict {
    /// The chosen thread's latest line is visibly on screen.
    Shown,
    /// The visible screen text is a substring of the chosen thread (typewriter still drawing).
    Within,
    /// A rival thread's line is on screen while the chosen thread's is not -> switch!
    Other(String),
    /// The screen shows an earlier line from the chosen thread (hook is ahead of screen).
    Earlier,
    /// Screen shows Japanese dialogue that no hook thread emitted.
    Unhooked,
    /// Screen has no readable Japanese text or chosen line is too short to judge.
    Unclear,
}

#[derive(Debug, Clone)]
pub struct RivalThread<'a> {
    pub key: &'a str,
    pub text: &'a str,
    pub generic: bool,
    pub fresh: bool,
    pub count: u64,
}

/// Folds small hiragana/katakana to full-size forms (`ゃ→や`, `っ→つ`) to tolerate
/// common OCR size confusion.
pub fn fold_small_kana(c: char) -> char {
    const SMALL: &str = "ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ";
    const LARGE: &str = "あいうえおつやゆよわかけアイウエオツヤユヨワカケ";
    SMALL
        .chars()
        .position(|s| s == c)
        .and_then(|i| LARGE.chars().nth(i))
        .unwrap_or(c)
}

pub fn fold_for_witness(text: &str) -> String {
    normalize_for_match(text)
        .chars()
        .map(fold_small_kana)
        .collect()
}

fn char_bigrams(text: &str) -> Vec<(char, char)> {
    let chars: Vec<char> = text.chars().collect();
    chars.windows(2).map(|w| (w[0], w[1])).collect()
}

/// Returns the fraction (`0.0..=1.0`) of `needle`'s adjacent character bigrams
/// present in `haystack` (both already folded via [`fold_for_witness`]).
pub fn bigram_overlap(needle: &str, haystack: &str) -> f64 {
    let wanted = char_bigrams(needle);
    if wanted.is_empty() {
        return if !needle.is_empty() && haystack.contains(needle) {
            1.0
        } else {
            0.0
        };
    }
    let shown: HashSet<(char, char)> = char_bigrams(haystack).into_iter().collect();
    let hits = wanted.iter().filter(|pair| shown.contains(pair)).count();
    hits as f64 / wanted.len() as f64
}

/// Runs a single Witness verdict comparing `ocr_lines` against the chosen thread
/// (its latest + recent lines) and rival threads.
pub fn evaluate_witness(
    ocr_lines: &[OcrLine],
    chosen_latest: Option<&str>,
    chosen_earlier: &[&str],
    rivals: &[RivalThread<'_>],
) -> WitnessVerdict {
    let blocks = group_ocr_lines_into_blocks(ocr_lines);
    if blocks.is_empty() {
        return WitnessVerdict::Unclear;
    }
    let screen_raw: String = blocks
        .iter()
        .map(|b| b.text.as_str())
        .collect::<Vec<_>>()
        .join("");
    if !contains_japanese(&screen_raw) {
        return WitnessVerdict::Unclear;
    }
    let screen = fold_for_witness(&screen_raw);
    if screen.chars().count() < MIN_CHOSEN_CHARS {
        return WitnessVerdict::Unclear;
    }

    // 1. Check whether the chosen thread's latest line is on screen or still typing out.
    if let Some(latest) = chosen_latest {
        let folded = fold_for_witness(latest);
        if folded.chars().count() >= MIN_CHOSEN_CHARS {
            if bigram_overlap(&folded, &screen) >= SHOWN_THRESHOLD {
                return WitnessVerdict::Shown;
            }
            // Typewriter still drawing: largest OCR block is inside the chosen line.
            if let Some(largest) = blocks.first() {
                let largest_folded = fold_for_witness(&largest.text);
                if largest_folded.chars().count() >= MIN_CHOSEN_CHARS
                    && bigram_overlap(&largest_folded, &folded) >= SHOWN_THRESHOLD
                {
                    return WitnessVerdict::Within;
                }
            }
        }
    }

    // 2. Check whether the screen matches an earlier line from the chosen thread (hook ahead).
    for prev in chosen_earlier {
        let folded = fold_for_witness(prev);
        if folded.chars().count() >= MIN_CHOSEN_CHARS
            && bigram_overlap(&folded, &screen) >= SHOWN_THRESHOLD
        {
            return WitnessVerdict::Earlier;
        }
    }

    // 3. Check whether any rival thread is on screen (preferring non-generic engine hooks,
    //    fresh text, higher overlap, and steady dialogue threads with higher sample counts).
    let mut best_rival: Option<(&str, bool, f64, u64)> = None;
    for r in rivals {
        if !r.fresh {
            continue;
        }
        let folded = fold_for_witness(r.text);
        if folded.chars().count() < MIN_RIVAL_CHARS {
            continue;
        }
        let overlap = bigram_overlap(&folded, &screen);
        if overlap < SHOWN_THRESHOLD {
            continue;
        }
        let replace = match best_rival {
            None => true,
            Some((_, prev_generic, prev_ov, prev_count)) => {
                // Non-generic engine hook beats generic Win32 API hook
                (prev_generic && !r.generic)
                    || (prev_generic == r.generic
                        && (overlap > prev_ov + 0.05
                            || ((overlap - prev_ov).abs() <= 0.05 && r.count > prev_count)))
            }
        };
        if replace {
            best_rival = Some((r.key, r.generic, overlap, r.count));
        }
    }

    if let Some((key, _, _, _)) = best_rival {
        return WitnessVerdict::Other(key.to_string());
    }

    WitnessVerdict::Unhooked
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str) -> OcrLine {
        OcrLine {
            text: text.into(),
            x: 100.0,
            y: 600.0,
            width: 500.0,
            height: 36.0,
            confidence: 0.98,
        }
    }

    #[test]
    fn folds_small_kana_and_returns_shown_within_and_other_verdicts() {
        // OCR misread っ as つ and ゃ as や
        let ocr = vec![line("ちよつと待つて、しやべりたいことがあるんだ。")];
        let v = evaluate_witness(
            &ocr,
            Some("ちょっと待って、しゃべりたいことがあるんだ。"),
            &[],
            &[],
        );
        assert_eq!(v, WitnessVerdict::Shown);

        // Rival thread takes over when chosen thread is stale
        let rivals = vec![
            RivalThread {
                key: "generic:1",
                text: "ちょっと待って、しゃべりたいことがあるんだ。",
                generic: true,
                fresh: true,
                count: 50,
            },
            RivalThread {
                key: "engine:2",
                text: "ちょっと待って、しゃべりたいことがあるんだ。",
                generic: false,
                fresh: true,
                count: 5,
            },
        ];
        let v2 = evaluate_witness(&ocr, Some("前のシーンの古い台詞です。"), &[], &rivals);
        assert_eq!(v2, WitnessVerdict::Other("engine:2".into()));

        // Typewriter still drawing (early prefix < 55% of full line) -> Within
        let partial = vec![line("ちょっと待って")];
        let v3 = evaluate_witness(
            &partial,
            Some("ちょっと待って、しゃべりたいことがあるんだ。"),
            &[],
            &[],
        );
        assert_eq!(v3, WitnessVerdict::Within);
    }
}
