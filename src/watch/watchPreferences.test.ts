import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WATCH_DEVICE_PREFS,
  DEFAULT_WATCH_PORTABLE_PREFS,
  WATCH_DEVICE_PREFS_STORAGE_KEY,
  WATCH_PORTABLE_PREFS_STORAGE_KEY,
  loadWatchDevicePrefs,
  loadWatchPortablePrefs,
  saveWatchDevicePrefs,
  saveWatchPortablePrefs,
} from "./watchPreferences";

describe("watchPreferences", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("round-trips portable preferences and clamps out-of-range or invalid values", () => {
    const saved = saveWatchPortablePrefs({
      ...DEFAULT_WATCH_PORTABLE_PREFS,
      subFontSize: 99,
      subBgOpacity: -10,
      subBottomOffsetPx: 500,
      secondaryAnchor: "above_primary",
      secondaryFontScale: 0.1,
      primaryObscure: "hide",
      secondaryObscure: "none",
      autoPauseAtCueEnd: true,
    });

    expect(saved.subFontSize).toBe(48);
    expect(saved.subBgOpacity).toBe(0);
    expect(saved.subBottomOffsetPx).toBe(240);
    expect(saved.secondaryAnchor).toBe("above_primary");
    expect(saved.secondaryFontScale).toBe(0.5);
    expect(saved.primaryObscure).toBe("hide");
    expect(saved.secondaryObscure).toBe("none");
    expect(saved.autoPauseAtCueEnd).toBe(true);

    const loaded = loadWatchPortablePrefs();
    expect(loaded).toEqual(saved);
  });

  it("round-trips device-local preferences separately from portable preferences", () => {
    const saved = saveWatchDevicePrefs({
      ...DEFAULT_WATCH_DEVICE_PREFS,
      volume: 135,
      muted: true,
      touchDoubleTapAction: "cue_step",
      touchLongPressSpeed: 5.5,
      audioOnlyMode: true,
    });

    expect(saved.volume).toBe(135);
    expect(saved.muted).toBe(true);
    expect(saved.touchDoubleTapAction).toBe("cue_step");
    expect(saved.touchLongPressSpeed).toBe(4);
    expect(saved.audioOnlyMode).toBe(true);

    expect(loadWatchDevicePrefs()).toEqual(saved);
    expect(loadWatchPortablePrefs()).toEqual(DEFAULT_WATCH_PORTABLE_PREFS);
  });

  it("recovers safely from corrupted JSON and invalid enum strings in storage", () => {
    localStorage.setItem(WATCH_PORTABLE_PREFS_STORAGE_KEY, "{not valid json");
    expect(loadWatchPortablePrefs()).toEqual(DEFAULT_WATCH_PORTABLE_PREFS);

    localStorage.setItem(
      WATCH_DEVICE_PREFS_STORAGE_KEY,
      JSON.stringify({
        volume: "loud",
        touchDoubleTapAction: "teleport",
        muted: "yes",
        audioOnlyMode: true,
      }),
    );
    const loaded = loadWatchDevicePrefs();
    expect(loaded.volume).toBe(DEFAULT_WATCH_DEVICE_PREFS.volume);
    expect(loaded.touchDoubleTapAction).toBe(
      DEFAULT_WATCH_DEVICE_PREFS.touchDoubleTapAction,
    );
    expect(loaded.muted).toBe(false);
    expect(loaded.audioOnlyMode).toBe(true);
  });

  it("does not throw when localStorage throws SecurityError or QuotaExceededError", () => {
    const getSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });
    const setSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

    try {
      expect(loadWatchPortablePrefs()).toEqual(DEFAULT_WATCH_PORTABLE_PREFS);
      expect(loadWatchDevicePrefs()).toEqual(DEFAULT_WATCH_DEVICE_PREFS);
      expect(
        saveWatchPortablePrefs({
          ...DEFAULT_WATCH_PORTABLE_PREFS,
          subFontSize: 28,
        }).subFontSize,
      ).toBe(28);
      expect(
        saveWatchDevicePrefs({
          ...DEFAULT_WATCH_DEVICE_PREFS,
          volume: 80,
        }).volume,
      ).toBe(80);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });
});
