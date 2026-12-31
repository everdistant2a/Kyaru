//! 1-slot latest-wins OCR observer with 8-frame recent-read caching so blinking
//! dialogue cursors (`▼`) cost zero extra OCR passes.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use super::capture::CapturedFrame;

const RECENT_CACHE_CAP: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub confidence: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBlock {
    pub text: String,
    pub lines: Vec<OcrLine>,
    /// Bounding box `[x0, y0, x1, y1]` in frame pixels.
    pub bbox: [f64; 4],
    /// Sum of individual line areas (used to identify the dialogue box vs HUD).
    pub area: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrObservation {
    pub engine: String,
    pub lines: Vec<OcrLine>,
    pub blocks: Vec<OcrBlock>,
    pub cached: bool,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone)]
struct CachedObservation {
    dhash: u64,
    pixel_hash: u64,
    observation: OcrObservation,
}

/// Spatial clustering of OCR lines into logical blocks (dialogue box, nameplate,
/// HUD, menu) ordered from largest area to smallest.
pub fn group_ocr_lines_into_blocks(lines: &[OcrLine]) -> Vec<OcrBlock> {
    let mut non_empty: Vec<OcrLine> = lines
        .iter()
        .filter(|l| !l.text.trim().is_empty() && l.width > 0.0 && l.height > 0.0)
        .cloned()
        .collect();
    if non_empty.is_empty() {
        return Vec::new();
    }
    // Reading order: top-to-bottom, left-to-right.
    non_empty.sort_by(|a, b| {
        a.y.partial_cmp(&b.y)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut groups: Vec<Vec<OcrLine>> = Vec::new();
    for line in non_empty {
        let mut placed = false;
        for group in &mut groups {
            if belongs_to_group(group, &line) {
                group.push(line.clone());
                placed = true;
                break;
            }
        }
        if !placed {
            groups.push(vec![line]);
        }
    }

    let mut blocks: Vec<OcrBlock> = groups
        .into_iter()
        .map(|mut glines| {
            glines.sort_by(|a, b| {
                a.y.partial_cmp(&b.y)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
            });
            let mut x0 = f64::INFINITY;
            let mut y0 = f64::INFINITY;
            let mut x1 = f64::NEG_INFINITY;
            let mut y1 = f64::NEG_INFINITY;
            let mut area = 0.0;
            let mut joined = String::new();
            for (idx, l) in glines.iter().enumerate() {
                if idx > 0 {
                    joined.push('\n');
                }
                joined.push_str(l.text.trim());
                x0 = x0.min(l.x);
                y0 = y0.min(l.y);
                x1 = x1.max(l.x + l.width);
                y1 = y1.max(l.y + l.height);
                area += l.width * l.height;
            }
            OcrBlock {
                text: joined,
                lines: glines,
                bbox: [x0, y0, x1, y1],
                area,
            }
        })
        .collect();

    blocks.sort_by(|a, b| {
        b.area
            .partial_cmp(&a.area)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    blocks
}

fn belongs_to_group(group: &[OcrLine], candidate: &OcrLine) -> bool {
    group.iter().any(|existing| {
        let ref_h = existing.height.max(candidate.height).max(8.0);
        let vert_gap = if candidate.y >= existing.y + existing.height {
            candidate.y - (existing.y + existing.height)
        } else if existing.y >= candidate.y + candidate.height {
            existing.y - (candidate.y + candidate.height)
        } else {
            0.0
        };
        let horiz_overlap = candidate.x <= existing.x + existing.width + ref_h * 2.0
            && existing.x <= candidate.x + candidate.width + ref_h * 2.0;
        vert_gap <= ref_h * 1.4 && horiz_overlap
    })
}

/// Kimochi-style furigana and small-text filter (`strength` in `1..=5`:
/// 1 = Gentle `0.48x`, 2 = Light `0.55x`, 3 = Balanced `0.62x`,
/// 4 = Firm `0.70x`, 5 = Strict `0.78x` of reference main-text minor axis).
/// Works for both horizontal and vertical Japanese lines.
pub fn filter_furigana_lines(lines: Vec<OcrLine>, strength: u8) -> Vec<OcrLine> {
    if lines.len() <= 1 {
        return lines;
    }
    let ratio = match strength.clamp(1, 5) {
        1 => 0.48,
        2 => 0.55,
        3 => 0.62,
        4 => 0.70,
        _ => 0.78,
    };
    let mut minor_sizes: Vec<f64> = lines
        .iter()
        .filter(|l| !l.text.trim().is_empty() && l.width > 0.0 && l.height > 0.0)
        .map(|l| l.width.min(l.height))
        .collect();
    if minor_sizes.len() <= 1 {
        return lines;
    }
    minor_sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    // Use the 75th-percentile minor axis as the main-text reference so a cluster
    // of small furigana boxes does not pull the reference size downward.
    let ref_idx = ((minor_sizes.len() - 1) * 3) / 4;
    let ref_size = minor_sizes[ref_idx];
    let threshold = ref_size * ratio;
    let filtered: Vec<OcrLine> = lines
        .iter()
        .filter(|l| l.width.min(l.height) >= threshold)
        .cloned()
        .collect();
    if filtered.is_empty() {
        lines
    } else {
        filtered
    }
}

/// Recent-frame OCR cache avoiding redundant inference on static or
/// cursor-blinking (`▼`) screens.
#[derive(Debug, Default)]
pub struct RecentOcrCache {
    entries: VecDeque<CachedObservation>,
}

impl RecentOcrCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a cached observation if the exact pixel hash matches or the
    /// 64-bit dHash Hamming distance is <= 1 bit (blinking dialogue icon).
    pub fn lookup(&self, frame: &CapturedFrame) -> Option<OcrObservation> {
        self.entries.iter().rev().find_map(|entry| {
            let exact = entry.pixel_hash == frame.pixel_hash;
            let near_identical = (entry.dhash ^ frame.dhash).count_ones() <= 1;
            if exact || near_identical {
                let mut obs = entry.observation.clone();
                obs.cached = true;
                Some(obs)
            } else {
                None
            }
        })
    }

    pub fn insert(&mut self, frame: &CapturedFrame, observation: OcrObservation) {
        if self.entries.len() >= RECENT_CACHE_CAP {
            self.entries.pop_front();
        }
        self.entries.push_back(CachedObservation {
            dhash: frame.dhash,
            pixel_hash: frame.pixel_hash,
            observation,
        });
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

/// Evaluates `frame` through `RecentOcrCache`, invoking `recognize` only on
/// cache miss and populating grouped `OcrBlock`s.
pub fn observe_frame_cached<F>(
    cache: &mut RecentOcrCache,
    frame: &CapturedFrame,
    engine_name: &str,
    recognize: F,
) -> Result<OcrObservation, String>
where
    F: FnOnce(&CapturedFrame) -> Result<Vec<OcrLine>, String>,
{
    if let Some(hit) = cache.lookup(frame) {
        return Ok(hit);
    }
    let lines = recognize(frame)?;
    let blocks = group_ocr_lines_into_blocks(&lines);
    let obs = OcrObservation {
        engine: engine_name.to_string(),
        lines,
        blocks,
        cached: false,
        observed_at_ms: frame.captured_at_ms,
    };
    cache.insert(frame, obs.clone());
    Ok(obs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_dialogue_lines_separately_from_nameplate_and_caches_blinking_cursor() {
        let lines = vec![
            OcrLine {
                text: "ヒロイン".into(),
                x: 80.0,
                y: 500.0,
                width: 120.0,
                height: 28.0,
                confidence: 0.99,
            },
            OcrLine {
                text: "「おはよう、今日もいい天気だね。」".into(),
                x: 80.0,
                y: 620.0,
                width: 640.0,
                height: 36.0,
                confidence: 0.98,
            },
            OcrLine {
                text: "「早く学校へ行こうよ！」".into(),
                x: 80.0,
                y: 668.0,
                width: 520.0,
                height: 36.0,
                confidence: 0.97,
            },
        ];
        let blocks = group_ocr_lines_into_blocks(&lines);
        assert_eq!(blocks.len(), 2);
        // Largest area block is the 2-line dialogue box, not the nameplate.
        assert!(blocks[0].text.contains("おはよう"));
        assert!(blocks[0].text.contains("学校"));
        assert_eq!(blocks[1].text, "ヒロイン");

        let mut cache = RecentOcrCache::new();
        let frame = CapturedFrame::from_rgba(16, 16, vec![120; 16 * 16 * 4], 1000);
        let mut calls = 0usize;
        let obs1 = observe_frame_cached(&mut cache, &frame, "vocr6", |_| {
            calls += 1;
            Ok(lines.clone())
        })
        .unwrap();
        assert!(!obs1.cached);
        assert_eq!(calls, 1);

        let obs2 = observe_frame_cached(&mut cache, &frame, "vocr6", |_| {
            calls += 1;
            Ok(vec![])
        })
        .unwrap();
        assert!(obs2.cached);
        assert_eq!(calls, 1);
    }

    #[test]
    fn filters_furigana_and_small_text_by_strength() {
        let lines = vec![
            OcrLine {
                text: "かんじ".into(), // small furigana (14px height vs 36px main text = 0.39x)
                x: 100.0,
                y: 590.0,
                width: 60.0,
                height: 14.0,
                confidence: 0.9,
            },
            OcrLine {
                text: "ヒント".into(), // medium-small hint (24px = 0.67x)
                x: 100.0,
                y: 550.0,
                width: 90.0,
                height: 24.0,
                confidence: 0.95,
            },
            OcrLine {
                text: "漢字の読み方を調べる。".into(),
                x: 100.0,
                y: 610.0,
                width: 500.0,
                height: 36.0,
                confidence: 0.98,
            },
            OcrLine {
                text: "次の行も普通に表示される。".into(),
                x: 100.0,
                y: 655.0,
                width: 520.0,
                height: 36.0,
                confidence: 0.98,
            },
        ];
        // Balanced (3 -> 0.62x = 22.3px): drops furigana (14px), keeps 24px + 36px
        let balanced = filter_furigana_lines(lines.clone(), 3);
        assert_eq!(balanced.len(), 3);
        assert!(!balanced.iter().any(|l| l.text == "かんじ"));

        // Strict (5 -> 0.78x = 28.1px): drops both 14px and 24px, keeps only 36px main lines
        let strict = filter_furigana_lines(lines, 5);
        assert_eq!(strict.len(), 2);
        assert!(strict.iter().all(|l| l.height >= 36.0));
    }
}
