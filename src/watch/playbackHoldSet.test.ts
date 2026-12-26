import { describe, expect, it } from "vitest";
import { PlaybackHoldSet } from "./playbackHoldSet";

describe("PlaybackHoldSet", () => {
  it("pauses on first acquire when playing and resumes only when all overlapping holds release", () => {
    const holds = new PlaybackHoldSet();

    expect(holds.acquire("lookup", { isPlaying: true })).toEqual({
      shouldPause: true,
    });
    expect(holds.has("lookup")).toBe(true);
    expect(holds.size()).toBe(1);

    // Second hold while already paused due to first hold does not re-pause
    expect(holds.acquire("sub_settings", { isPlaying: false })).toEqual({
      shouldPause: false,
    });
    expect(holds.size()).toBe(2);

    // Releasing one hold does not resume while another remains active
    expect(holds.release("lookup")).toEqual({ shouldResume: false });
    expect(holds.has("lookup")).toBe(false);
    expect(holds.size()).toBe(1);

    // Releasing the final hold resumes playback
    expect(holds.release("sub_settings")).toEqual({ shouldResume: true });
    expect(holds.size()).toBe(0);
  });

  it("does not resume if playback was already paused before acquiring", () => {
    const holds = new PlaybackHoldSet();

    expect(holds.acquire("subtitle_search", { isPlaying: false })).toEqual({
      shouldPause: false,
    });
    expect(holds.release("subtitle_search")).toEqual({ shouldResume: false });
  });

  it("cancels pending auto-resume after markManualToggle", () => {
    const holds = new PlaybackHoldSet();

    expect(holds.acquire("lookup", { isPlaying: true })).toEqual({
      shouldPause: true,
    });
    holds.markManualToggle();

    expect(holds.release("lookup")).toEqual({ shouldResume: false });
    expect(holds.size()).toBe(0);
  });

  it("never pauses or auto-resumes when at natural end of episode", () => {
    const holds = new PlaybackHoldSet();

    expect(
      holds.acquire("lookup", { isPlaying: true, isAtNaturalEnd: true }),
    ).toEqual({ shouldPause: false });
    expect(holds.release("lookup")).toEqual({ shouldResume: false });

    expect(holds.acquire("lookup", { isPlaying: true })).toEqual({
      shouldPause: true,
    });
    expect(holds.release("lookup", { isAtNaturalEnd: true })).toEqual({
      shouldResume: false,
    });
  });

  it("ignores releasing unheld reasons and supports releaseAll and reset", () => {
    const holds = new PlaybackHoldSet();

    expect(holds.release("gesture_hold")).toEqual({ shouldResume: false });

    holds.acquire("lookup", { isPlaying: true });
    holds.acquire("cue_end_pause", { isPlaying: false });
    expect(holds.release("subtitle_search")).toEqual({ shouldResume: false });
    expect(holds.size()).toBe(2);

    expect(holds.releaseAll()).toEqual({ shouldResume: true });
    expect(holds.size()).toBe(0);
    expect(holds.releaseAll()).toEqual({ shouldResume: false });

    holds.acquire("lookup", { isPlaying: true });
    holds.reset();
    expect(holds.size()).toBe(0);
    expect(holds.release("lookup")).toEqual({ shouldResume: false });
  });

  it("re-pauses and re-arms resume if user manually resumed playback while another hold was open", () => {
    const holds = new PlaybackHoldSet();

    holds.acquire("sub_settings", { isPlaying: true });
    holds.markManualToggle(); // user manually hits Play while popover is open

    expect(holds.acquire("lookup", { isPlaying: true })).toEqual({
      shouldPause: true,
    });
    expect(holds.release("lookup")).toEqual({ shouldResume: false });
    expect(holds.release("sub_settings")).toEqual({ shouldResume: true });
  });
});
