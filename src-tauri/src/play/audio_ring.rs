//! Rolling per-process PCM audio ring buffer and 50-entry Line Snapshot Ring
//! for instant `Shift+M` sentence mining (audio + screenshot + dialogue text).

use std::collections::VecDeque;

use base64::Engine as _;
use serde::{Deserialize, Serialize};

pub const LINE_SNAPSHOT_RING_CAP: usize = 50;
pub const DEFAULT_AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const DEFAULT_AUDIO_CHANNELS: u16 = 2;
pub const DEFAULT_AUDIO_RING_SECONDS: usize = 30;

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
    }

    /// Extracts interleaved PCM-16 samples between `[start_ms, end_ms]`.
    pub fn slice_window_ms(&self, start_ms: i64, end_ms: i64) -> Vec<i16> {
        let total_frames = self.frame_count();
        if total_frames == 0 || self.latest_frame_ms <= 0 || end_ms <= start_ms {
            return Vec::new();
        }
        let duration_ms = ((total_frames as u64) * 1000 / u64::from(self.sample_rate)) as i64;
        let ring_start_ms = self.latest_frame_ms - duration_ms;

        let clamped_start = start_ms.max(ring_start_ms);
        let clamped_end = end_ms.min(self.latest_frame_ms);
        if clamped_end <= clamped_start {
            return Vec::new();
        }

        let start_frame =
            (((clamped_start - ring_start_ms) as u64) * u64::from(self.sample_rate) / 1000)
                as usize;
        let end_frame =
            (((clamped_end - ring_start_ms) as u64) * u64::from(self.sample_rate) / 1000) as usize;
        let ch = self.channels as usize;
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

    /// Attaches a sliced WAV clip from `audio_ring` to the matching snapshot.
    pub fn attach_audio_from_ring(
        &mut self,
        line_id: &str,
        ring: &PcmAudioRing,
        pad_before_ms: i64,
        pad_after_ms: i64,
    ) -> bool {
        let Some(entry) = self.entries.iter_mut().rev().find(|e| e.line_id == line_id) else {
            return false;
        };
        let start = entry.timestamp_ms.saturating_sub(pad_before_ms.max(0));
        let end = entry.timestamp_ms.saturating_add(pad_after_ms.max(500));
        let pcm = ring.slice_window_ms(start, end);
        if pcm.is_empty() {
            return false;
        }
        let frames = pcm.len() / (ring.channels() as usize);
        let duration_ms = ((frames as u64) * 1000 / u64::from(ring.sample_rate())) as u32;
        if entry.has_audio && duration_ms <= entry.audio_duration_ms {
            return false;
        }
        let wav = encode_wav_pcm16(&pcm, ring.sample_rate(), ring.channels());
        entry.has_audio = true;
        entry.audio_duration_ms = duration_ms;
        entry.audio_wav_base64 = Some(base64::engine::general_purpose::STANDARD.encode(wav));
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
}
