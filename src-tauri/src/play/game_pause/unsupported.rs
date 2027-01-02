//! Compile-safe fallback stub for platforms without native game pause support
//! (macOS, Android, etc.).

use super::{
    CorkedAudioStream, DiscoverOutcome, PauseBackend, ResumeResult, SuspendOutcome,
    SuspendedTarget,
};

#[derive(Debug, Clone, Copy, Default)]
pub struct UnsupportedPauseBackend;

const UNSUPPORTED_NOTICE: &str =
    "Auto-pause is currently supported on Linux and Windows only.";

impl PauseBackend for UnsupportedPauseBackend {
    fn is_supported(&self) -> bool {
        false
    }

    fn discover_targets(&self, _target_pid: u32) -> DiscoverOutcome {
        DiscoverOutcome::Unsupported {
            notice: UNSUPPORTED_NOTICE.to_string(),
        }
    }

    fn suspend_targets(&self, _targets: &[SuspendedTarget]) -> SuspendOutcome {
        SuspendOutcome::Unsupported {
            notice: UNSUPPORTED_NOTICE.to_string(),
        }
    }

    fn resume_target(&self, _target: &SuspendedTarget) -> ResumeResult {
        ResumeResult::Failed(UNSUPPORTED_NOTICE.to_string())
    }

    fn uncork_audio_streams(&self, _streams: &[CorkedAudioStream]) -> usize {
        0
    }

    fn process_start_time(&self, _pid: u32) -> Option<u64> {
        None
    }
}
