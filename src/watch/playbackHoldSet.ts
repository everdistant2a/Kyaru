export type PlaybackHoldReason =
  | "lookup"
  | "sub_settings"
  | "subtitle_search"
  | "cue_end_pause"
  | "gesture_hold";

/**
 * Coordinates overlapping temporary playback holds (dictionary lookups,
 * settings popovers, subtitle search modals, cue-end auto-pauses, touch holds)
 * so playback only auto-resumes when the last hold clears and only if the user
 * did not manually toggle play/pause or hit natural end-of-episode.
 */
export class PlaybackHoldSet {
  private readonly holds = new Set<PlaybackHoldReason>();
  private shouldResumeWhenEmpty = false;

  acquire(
    reason: PlaybackHoldReason,
    state: { isPlaying: boolean; isAtNaturalEnd?: boolean },
  ): { shouldPause: boolean } {
    const canPauseNow = Boolean(state.isPlaying && !state.isAtNaturalEnd);

    if (this.holds.size === 0) {
      this.holds.add(reason);
      this.shouldResumeWhenEmpty = canPauseNow;
      return { shouldPause: canPauseNow };
    }

    this.holds.add(reason);
    if (canPauseNow) {
      this.shouldResumeWhenEmpty = true;
      return { shouldPause: true };
    }
    return { shouldPause: false };
  }

  release(
    reason: PlaybackHoldReason,
    state?: { isAtNaturalEnd?: boolean },
  ): { shouldResume: boolean } {
    if (!this.holds.delete(reason)) {
      return { shouldResume: false };
    }
    if (this.holds.size > 0) {
      return { shouldResume: false };
    }
    const shouldResume =
      this.shouldResumeWhenEmpty && !state?.isAtNaturalEnd;
    this.shouldResumeWhenEmpty = false;
    return { shouldResume };
  }

  releaseAll(state?: { isAtNaturalEnd?: boolean }): { shouldResume: boolean } {
    if (this.holds.size === 0) {
      this.shouldResumeWhenEmpty = false;
      return { shouldResume: false };
    }
    this.holds.clear();
    const shouldResume =
      this.shouldResumeWhenEmpty && !state?.isAtNaturalEnd;
    this.shouldResumeWhenEmpty = false;
    return { shouldResume };
  }

  markManualToggle(): void {
    this.shouldResumeWhenEmpty = false;
  }

  has(reason: PlaybackHoldReason): boolean {
    return this.holds.has(reason);
  }

  size(): number {
    return this.holds.size;
  }

  reset(): void {
    this.holds.clear();
    this.shouldResumeWhenEmpty = false;
  }
}
