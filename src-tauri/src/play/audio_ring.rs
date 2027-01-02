//! Rolling per-process PCM audio ring buffer and 50-entry Line Snapshot Ring
//! for instant `Shift+M` sentence mining (audio + screenshot + dialogue text).

use std::collections::VecDeque;

use base64::Engine as _;
use serde::{Deserialize, Serialize};

pub const LINE_SNAPSHOT_RING_CAP: usize = 50;
pub const DEFAULT_AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const DEFAULT_AUDIO_CHANNELS: u16 = 2;
pub const DEFAULT_AUDIO_RING_SECONDS: usize = 30;
const MAX_TRACKED_PAUSE_SPANS: usize = 256;

/// Wall-clock interval `[start_ms, end_ms]` (UTC epoch milliseconds) during
/// which the target game process was suspended so audio slicing can excise
/// frozen/silent pause intervals from mined sentence clips.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseSpan {
    pub start_ms: i64,
    pub end_ms: i64,
}

impl PauseSpan {
    pub fn new(start_ms: i64, end_ms: i64) -> Self {
        Self { start_ms, end_ms }
    }

    pub fn is_valid(&self) -> bool {
        self.end_ms > self.start_ms
    }

    pub fn overlaps(&self, window_start: i64, window_end: i64) -> bool {
        self.is_valid() && self.start_ms < window_end && self.end_ms > window_start
    }
}

/// Clamps, sorts, and merges overlapping or adjacent pause spans against
/// `[window_start, window_end]`.
pub(crate) fn normalize_pause_spans_in_window(
    spans: &[PauseSpan],
    window_start: i64,
    window_end: i64,
) -> Vec<PauseSpan> {
    if window_end <= window_start || spans.is_empty() {
        return Vec::new();
    }
    let mut clamped: Vec<PauseSpan> = spans
        .iter()
        .filter(|s| s.overlaps(window_start, window_end))
        .map(|s| PauseSpan {
            start_ms: s.start_ms.max(window_start),
            end_ms: s.end_ms.min(window_end),
        })
        .filter(PauseSpan::is_valid)
        .collect();
    if clamped.is_empty() {
        return clamped;
    }
    clamped.sort_unstable_by_key(|s| (s.start_ms, s.end_ms));

    let mut merged: Vec<PauseSpan> = Vec::with_capacity(clamped.len());
    for span in clamped {
        if let Some(last) = merged.last_mut() {
            if span.start_ms <= last.end_ms {
                last.end_ms = last.end_ms.max(span.end_ms);
                continue;
            }
        }
        merged.push(span);
    }
    merged
}

/// Rolling PCM-16 audio ring buffer that retains the last `max_seconds` of
/// per-process game audio (PipeWire/WASAPI loopback) with timestamps so any
/// recent dialogue line can be sliced into a clean sentence clip.
#[derive(Debug, Clone)]
pub struct PcmAudioRing {
    sample_rate: u32,
    channels: u16,
    max_frames: usize,
    /// Interleaved i16 PCM frames (`len == frames * channels`).
    samples: VecDeque<i16>,
    /// Epoch ms corresponding to the latest pushed frame.
    latest_frame_ms: i64,
    /// Recorded game-pause intervals to excise when slicing audio windows.
    pause_spans: Vec<PauseSpan>,
}

impl Default for PcmAudioRing {
    fn default() -> Self {
        Self::new(
            DEFAULT_AUDIO_SAMPLE_RATE,
            DEFAULT_AUDIO_CHANNELS,
            DEFAULT_AUDIO_RING_SECONDS,
        )
    }
}

impl PcmAudioRing {
    pub fn new(sample_rate: u32, channels: u16, max_seconds: usize) -> Self {
        let sr = sample_rate.max(8_000);
        let ch = channels.clamp(1, 2);
        let max_frames = (sr as usize).saturating_mul(max_seconds.clamp(5, 120));
        Self {
            sample_rate: sr,
            channels: ch,
            max_frames,
            samples: VecDeque::new(),
            latest_frame_ms: 0,
            pause_spans: Vec::new(),
        }
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    pub fn channels(&self) -> u16 {
        self.channels
    }

    pub fn frame_count(&self) -> usize {
        self.samples.len() / (self.channels as usize)
    }

    /// Epoch ms corresponding to the earliest sample currently retained in the ring.
    pub fn ring_start_ms(&self) -> Option<i64> {
        let total_frames = self.frame_count();
        if total_frames == 0 || self.latest_frame_ms <= 0 {
            return None;
        }
        let duration_ms = ((total_frames as u64) * 1000 / u64::from(self.sample_rate)) as i64;
        Some(self.latest_frame_ms - duration_ms)
    }

    /// Records a single pause interval to be excised from future slices.
    pub fn record_pause_span(&mut self, span: PauseSpan) {
        if !span.is_valid() {
            return;
        }
        self.pause_spans.push(span);
        self.prune_pause_spans();
    }

    /// Replaces the tracked pause intervals (e.g. synced from `PauseManager::pause_spans()`).
    pub fn set_pause_spans(&mut self, spans: Vec<PauseSpan>) {
        self.pause_spans = spans.into_iter().filter(PauseSpan::is_valid).collect();
        self.prune_pause_spans();
    }

    pub fn pause_spans(&self) -> &[PauseSpan] {
        &self.pause_spans
    }

    pub fn clear_pause_spans(&mut self) {
        self.pause_spans.clear();
    }

    fn prune_pause_spans(&mut self) {
        if self.latest_frame_ms > 0 {
            let max_horizon_ms =
                ((self.max_frames as u64) * 1000 / u64::from(self.sample_rate)) as i64;
            let cutoff = self
                .latest_frame_ms
                .saturating_sub(max_horizon_ms.saturating_mul(2));
            self.pause_spans.retain(|s| s.is_valid() && s.end_ms > cutoff);
        } else {
            self.pause_spans.retain(PauseSpan::is_valid);
        }
        if self.pause_spans.len() > MAX_TRACKED_PAUSE_SPANS {
            let excess = self.pause_spans.len() - MAX_TRACKED_PAUSE_SPANS;
            self.pause_spans.drain(..excess);
        }
    }

    /// Appends interleaved PCM-16 samples ending at `timestamp_ms`.
    pub fn push_interleaved(&mut self, interleaved: &[i16], timestamp_ms: i64) {
        let ch = self.channels as usize;
        let usable = (interleaved.len() / ch) * ch;
        if usable == 0 {
            return;
        }
        let max_samples = self.max_frames * ch;
        self.samples.extend(&interleaved[..usable]);
        if self.samples.len() > max_samples {
            let excess = self.samples.len() - max_samples;
            self.samples.drain(..excess);
        }
        self.latest_frame_ms = timestamp_ms;
        self.prune_pause_spans();
    }

    /// Extracts interleaved PCM-16 samples between `[start_ms, end_ms]`,
    /// automatically excising any pause spans recorded on this ring.
    pub fn slice_window_ms(&self, start_ms: i64, end_ms: i64) -> Vec<i16> {
        self.slice_window_ms_excising_pauses(start_ms, end_ms, &self.pause_spans)
    }

    /// Extracts interleaved PCM-16 samples between `[start_ms, end_ms]` while
    /// excising all provided `spans` (handling partial overlaps, multiple
    /// spans, open/active pause spans, and stereo frame alignment cleanly).
    pub fn slice_window_ms_excising_pauses(
        &self,
        start_ms: i64,
        end_ms: i64,
        spans: &[PauseSpan],
    ) -> Vec<i16> {
        let Some(ring_start_ms) = self.ring_start_ms() else {
            return Vec::new();
        };
        if end_ms <= start_ms {
            return Vec::new();
        }

        let clamped_start = start_ms.max(ring_start_ms);
        let clamped_end = end_ms.min(self.latest_frame_ms);
        if clamped_end <= clamped_start {
            return Vec::new();
        }

        let merged_pauses = normalize_pause_spans_in_window(spans, clamped_start, clamped_end);
        let ch = self.channels as usize;

        if merged_pauses.is_empty() {
            return self.copy_frame_range_ms(ring_start_ms, clamped_start, clamped_end, ch);
        }

        let mut kept: Vec<(i64, i64)> = Vec::with_capacity(merged_pauses.len() + 1);
        let mut cursor = clamped_start;
        for pause in merged_pauses {
            if pause.start_ms > cursor {
                kept.push((cursor, pause.start_ms));
            }
            cursor = cursor.max(pause.end_ms);
        }
        if clamped_end > cursor {
            kept.push((cursor, clamped_end));
        }
        if kept.is_empty() {
            return Vec::new();
        }

        let mut out = Vec::new();
        for (seg_start, seg_end) in kept {
            out.extend(self.copy_frame_range_ms(ring_start_ms, seg_start, seg_end, ch));
        }
        out
    }

    fn copy_frame_range_ms(
        &self,
        ring_start_ms: i64,
        seg_start_ms: i64,
        seg_end_ms: i64,
        ch: usize,
    ) -> Vec<i16> {
        if seg_end_ms <= seg_start_ms {
            return Vec::new();
        }
        let start_frame = (((seg_start_ms - ring_start_ms) as u64) * u64::from(self.sample_rate)
            / 1000) as usize;
        let end_frame = (((seg_end_ms - ring_start_ms) as u64) * u64::from(self.sample_rate)
            / 1000) as usize;
        let s_idx = (start_frame * ch).min(self.samples.len());
        let e_idx = (end_frame * ch).min(self.samples.len());
        if e_idx <= s_idx {
            return Vec::new();
        }
        self.samples.range(s_idx..e_idx).copied().collect()
    }

    pub fn clear(&mut self) {
        self.samples.clear();
        self.latest_frame_ms = 0;
        self.pause_spans.clear();
    }
}

/// Encodes interleaved PCM-16 samples into a standard RIFF WAVE byte buffer.
pub fn encode_wav_pcm16(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let byte_rate = sample_rate * u32::from(channels) * 2;
    let block_align = channels * 2;
    let riff_size = 36 + data_bytes;

    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineSnapshotEntry {
    pub line_id: String,
    pub work_uid: Option<String>,
    pub thread_key: String,
    pub text: String,
    pub source: String,
    pub timestamp_ms: i64,
    pub has_screenshot: bool,
    pub has_audio: bool,
    pub audio_duration_ms: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_wav_base64: Option<String>,
}

/// 50-entry Line Snapshot Ring storing recent dialogue lines alongside any
/// captured screenshot and sentence audio clip for zero-latency `Shift+M` mining
/// (local desktop or remote Kyaru Connect mobile client).
#[derive(Debug, Clone)]
pub struct LineSnapshotRing {
    cap: usize,
    entries: VecDeque<LineSnapshotEntry>,
}

impl Default for LineSnapshotRing {
    fn default() -> Self {
        Self::new(LINE_SNAPSHOT_RING_CAP)
    }
}

impl LineSnapshotRing {
    pub fn new(cap: usize) -> Self {
        let cap = cap.max(1);
        Self {
            cap,
            entries: VecDeque::with_capacity(cap),
        }
    }

    pub fn push(&mut self, entry: LineSnapshotEntry) {
        if self.entries.len() >= self.cap {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }

    pub fn get(&self, line_id: &str) -> Option<&LineSnapshotEntry> {
        self.entries.iter().rev().find(|e| e.line_id == line_id)
    }

    pub fn latest(&self) -> Option<&LineSnapshotEntry> {
        self.entries.back()
    }

    /// Returns up to `limit` most-recent snapshots (newest first), stripping
    /// heavy base64 blobs for lightweight list responses.
    pub fn list_summaries(&self, limit: usize) -> Vec<LineSnapshotEntry> {
        self.entries
            .iter()
            .rev()
            .take(limit.max(1))
            .map(|e| LineSnapshotEntry {
                screenshot_data_url: None,
                audio_wav_base64: None,
                ..e.clone()
            })
            .collect()
    }

    /// Attaches a sliced WAV clip from `audio_ring` to the matching snapshot,
    /// automatically excising any pause spans recorded on `ring`.
    pub fn attach_audio_from_ring(
        &mut self,
        line_id: &str,
        ring: &PcmAudioRing,
        pad_before_ms: i64,
        pad_after_ms: i64,
    ) -> bool {
        self.attach_audio_from_ring_with_pauses(line_id, ring, pad_before_ms, pad_after_ms, &[])
    }

    /// Attaches a sliced WAV clip from `audio_ring` to the matching snapshot
    /// while excising both `ring.pause_spans()` and `extra_pause_spans`.
    pub fn attach_audio_from_ring_with_pauses(
        &mut self,
        line_id: &str,
        ring: &PcmAudioRing,
        pad_before_ms: i64,
        pad_after_ms: i64,
        extra_pause_spans: &[PauseSpan],
    ) -> bool {
        let Some(entry) = self.entries.iter_mut().rev().find(|e| e.line_id == line_id) else {
            return false;
        };
        let start = entry.timestamp_ms.saturating_sub(pad_before_ms.max(0));
        let end = entry.timestamp_ms.saturating_add(pad_after_ms.max(500));

        let mut combined_spans: Vec<PauseSpan> =
            Vec::with_capacity(ring.pause_spans().len() + extra_pause_spans.len());
        combined_spans.extend_from_slice(ring.pause_spans());
        combined_spans.extend_from_slice(extra_pause_spans);

        let pcm = ring.slice_window_ms_excising_pauses(start, end, &combined_spans);
        if pcm.is_empty() {
            return false;
        }
        let frames = pcm.len() / (ring.channels() as usize);
        let duration_ms = ((frames as u64) * 1000 / u64::from(ring.sample_rate())) as u32;

        let has_pause_overlap = combined_spans.iter().any(|s| s.overlaps(start, end));
        let ring_covers_start = ring.ring_start_ms().is_some_and(|rs| rs <= start);
        let allow_shorter_reencode = has_pause_overlap && ring_covers_start;

        if entry.has_audio && duration_ms <= entry.audio_duration_ms && !allow_shorter_reencode {
            return false;
        }

        let wav = encode_wav_pcm16(&pcm, ring.sample_rate(), ring.channels());
        let encoded = base64::engine::general_purpose::STANDARD.encode(wav);
        if entry.has_audio
            && entry.audio_duration_ms == duration_ms
            && entry.audio_wav_base64.as_deref() == Some(encoded.as_str())
        {
            return false;
        }

        entry.has_audio = true;
        entry.audio_duration_ms = duration_ms;
        entry.audio_wav_base64 = Some(encoded);
        true
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinePlayLineInput {
    #[serde(default)]
    pub line_id: Option<String>,
    #[serde(default)]
    pub expression: Option<String>,
    #[serde(default)]
    pub reading: Option<String>,
    #[serde(default)]
    pub anki_note_id: Option<i64>,
    #[serde(default)]
    pub include_audio: Option<bool>,
    #[serde(default)]
    pub include_screenshot: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinePlayLineResult {
    pub line_id: String,
    pub work_uid: Option<String>,
    pub sentence: String,
    pub expression: Option<String>,
    pub reading: Option<String>,
    pub has_audio: bool,
    pub audio_duration_ms: u32,
    pub has_screenshot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_wav_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_data_url: Option<String>,
    pub telemetry_recorded: bool,
    pub mined_at_ms: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a stereo ring at 10_000 Hz covering `[10_000ms, 14_000ms]` where
    /// each 500ms chunk has distinct left/right marker values so tests can
    /// verify exact kept segments and channel alignment.
    fn make_tagged_stereo_ring() -> PcmAudioRing {
        let sr = 10_000u32;
        let ch = 2u16;
        let mut ring = PcmAudioRing::new(sr, ch, 10);
        // 8 chunks of 500ms = 4000ms total; each chunk has 5_000 frames (10_000 i16 samples).
        let mut samples = Vec::with_capacity(8 * 5_000 * 2);
        for chunk in 1..=8i16 {
            for _ in 0..5_000 {
                samples.push(chunk * 100); // L
                samples.push(chunk * 100 + 1); // R
            }
        }
        ring.push_interleaved(&samples, 14_000);
        ring
    }

    #[test]
    fn audio_ring_slices_window_and_encodes_valid_wav_header() {
        let mut ring = PcmAudioRing::new(16_000, 1, 10);
        // Push 2 seconds of audio ending at t = 10_000ms (covers 8_000..10_000ms)
        let samples = vec![1200i16; 32_000];
        ring.push_interleaved(&samples, 10_000);

        let sliced = ring.slice_window_ms(8_500, 9_500);
        assert_eq!(sliced.len(), 16_000);

        let wav = encode_wav_pcm16(&sliced, 16_000, 1);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + 16_000 * 2);
        let data_size = u32::from_le_bytes(wav[40..44].try_into().unwrap());
        assert_eq!(data_size, 32_000);
        let riff_size = u32::from_le_bytes(wav[4..8].try_into().unwrap());
        assert_eq!(riff_size, 36 + data_size);
    }

    #[test]
    fn audio_ring_excises_single_middle_pause_and_preserves_stereo_alignment() {
        let mut ring = make_tagged_stereo_ring();
        // Chunk 3 = [11_000, 11_500], Chunk 4 = [11_500, 12_000] (paused),
        // Chunk 5 = [12_000, 12_500], Chunk 6 = [12_500, 13_000].
        ring.record_pause_span(PauseSpan::new(11_500, 12_000));

        let sliced = ring.slice_window_ms(11_000, 13_000);
        // 1500ms kept at 10_000 Hz stereo => 15_000 frames => 30_000 samples.
        assert_eq!(sliced.len(), 30_000);
        // First kept frame is chunk 3 (300, 301).
        assert_eq!((sliced[0], sliced[1]), (300, 301));
        // Frame 5_000 (immediately after excised chunk 4) must be chunk 5 (500, 501).
        assert_eq!((sliced[10_000], sliced[10_001]), (500, 501));
        // Last frame must be chunk 6 (600, 601).
        assert_eq!((sliced[29_998], sliced[29_999]), (600, 601));

        let wav = encode_wav_pcm16(&sliced, 10_000, 2);
        let data_size = u32::from_le_bytes(wav[40..44].try_into().unwrap());
        assert_eq!(data_size as usize, sliced.len() * 2);
        assert_eq!(wav.len(), 44 + sliced.len() * 2);
    }

    #[test]
    fn audio_ring_excises_multiple_and_overlapping_boundary_spans() {
        let ring = make_tagged_stereo_ring();
        // Window: [10_500, 13_500] (chunks 2..=7 = 3000ms)
        // Spans:
        // - Left overlap: [10_000, 11_000] (removes chunk 2)
        // - Overlapping pair in middle: [11_500, 12_250] and [12_000, 12_500] (removes chunks 4 & 5)
        // - Open/right overlap: [13_000, i64::MAX] (removes chunk 7)
        // Remaining: chunk 3 [11_000, 11_500] and chunk 6 [12_500, 13_000] = 1000ms.
        let spans = [
            PauseSpan::new(10_000, 11_000),
            PauseSpan::new(12_000, 12_500),
            PauseSpan::new(11_500, 12_250),
            PauseSpan::new(13_000, i64::MAX),
        ];

        let sliced = ring.slice_window_ms_excising_pauses(10_500, 13_500, &spans);
        assert_eq!(sliced.len(), 20_000); // 10_000 stereo frames
        assert_eq!((sliced[0], sliced[1]), (300, 301));
        assert_eq!((sliced[10_000], sliced[10_001]), (600, 601));
    }

    #[test]
    fn audio_ring_returns_empty_when_entire_window_is_paused() {
        let mut ring = make_tagged_stereo_ring();
        ring.record_pause_span(PauseSpan::new(10_000, 14_000));
        assert!(ring.slice_window_ms(11_000, 12_500).is_empty());
    }

    #[test]
    fn line_snapshot_ring_evicts_oldest_and_attaches_audio() {
        let mut ring = LineSnapshotRing::new(3);
        for i in 1..=4 {
            ring.push(LineSnapshotEntry {
                line_id: format!("line-{i}"),
                work_uid: Some("work-1".into()),
                thread_key: "t1".into(),
                text: format!("台詞 {i}"),
                source: "kyaru:hook".into(),
                timestamp_ms: 9_000 + i * 200,
                has_screenshot: false,
                has_audio: false,
                audio_duration_ms: 0,
                screenshot_data_url: None,
                audio_wav_base64: None,
            });
        }
        assert!(ring.get("line-1").is_none());
        assert!(ring.get("line-4").is_some());

        let mut audio = PcmAudioRing::new(16_000, 1, 10);
        audio.push_interleaved(&vec![500i16; 32_000], 11_000);
        assert!(ring.attach_audio_from_ring("line-4", &audio, 300, 700));
        let entry = ring.get("line-4").unwrap();
        assert!(entry.has_audio);
        assert!(entry.audio_duration_ms >= 900);
        assert!(entry.audio_wav_base64.is_some());
    }

    #[test]
    fn line_snapshot_ring_reencodes_with_excised_pause_span() {
        let mut lines = LineSnapshotRing::new(4);
        lines.push(LineSnapshotEntry {
            line_id: "line-p".into(),
            work_uid: Some("work-1".into()),
            thread_key: "t1".into(),
            text: "テスト台詞".into(),
            source: "kyaru:hook".into(),
            timestamp_ms: 11_500,
            has_screenshot: false,
            has_audio: false,
            audio_duration_ms: 0,
            screenshot_data_url: None,
            audio_wav_base64: None,
        });

        let mut audio = make_tagged_stereo_ring();
        // First capture without pauses: [11_000, 13_000] = 2000ms.
        assert!(lines.attach_audio_from_ring("line-p", &audio, 500, 1500));
        assert_eq!(lines.get("line-p").unwrap().audio_duration_ms, 2000);

        // Now record a 500ms pause inside that window and re-attach.
        audio.record_pause_span(PauseSpan::new(11_500, 12_000));
        assert!(lines.attach_audio_from_ring("line-p", &audio, 500, 1500));
        let updated = lines.get("line-p").unwrap();
        assert_eq!(updated.audio_duration_ms, 1500);

        let wav = base64::engine::general_purpose::STANDARD
            .decode(updated.audio_wav_base64.as_ref().unwrap())
            .expect("valid base64 wav");
        let data_bytes = u32::from_le_bytes(wav[40..44].try_into().unwrap());
        assert_eq!(data_bytes, 15_000 * 2 * 2);
        assert_eq!(wav.len(), 44 + data_bytes as usize);
    }
}
