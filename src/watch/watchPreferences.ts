export type SubtitleObscureMode = "none" | "blur" | "hide";
export type SecondarySubtitleAnchor = "top" | "above_primary";
export type TouchDoubleTapAction = "seek_5s" | "seek_10s" | "cue_step" | "off";

export interface WatchPortablePrefs {
  subFontSize: number;
  subBgOpacity: number;
  subOutline: boolean;
  subBottomOffsetPx: number;
  secondaryAnchor: SecondarySubtitleAnchor;
  secondaryFontScale: number;
  primaryObscure: SubtitleObscureMode;
  secondaryObscure: SubtitleObscureMode;
  revealOnInteraction: boolean;
  showOverlayTokenHints: boolean;
  autoPauseOnLookup: boolean;
  autoPauseAtCueEnd: boolean;
  upNextAutoPlay: boolean;
}

export interface WatchDevicePrefs {
  volume: number;
  muted: boolean;
  desktopClickTogglesPlayback: boolean;
  touchGesturesEnabled: boolean;
  touchDoubleTapAction: TouchDoubleTapAction;
  touchLongPressSpeed: number;
  audioOnlyMode: boolean;
}

export const WATCH_PORTABLE_PREFS_STORAGE_KEY = "kyaru.watch.portablePrefs.v1";
export const WATCH_DEVICE_PREFS_STORAGE_KEY = "kyaru.watch.devicePrefs.v1";

export const DEFAULT_WATCH_PORTABLE_PREFS: WatchPortablePrefs = {
  subFontSize: 22,
  subBgOpacity: 75,
  subOutline: true,
  subBottomOffsetPx: 0,
  secondaryAnchor: "top",
  secondaryFontScale: 0.85,
  primaryObscure: "none",
  secondaryObscure: "blur",
  revealOnInteraction: true,
  showOverlayTokenHints: true,
  autoPauseOnLookup: true,
  autoPauseAtCueEnd: false,
  upNextAutoPlay: true,
};

export const DEFAULT_WATCH_DEVICE_PREFS: WatchDevicePrefs = {
  volume: 100,
  muted: false,
  desktopClickTogglesPlayback: true,
  touchGesturesEnabled: true,
  touchDoubleTapAction: "seek_5s",
  touchLongPressSpeed: 2.0,
  audioOnlyMode: false,
};

function clampFinite(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asObscureMode(
  value: unknown,
  fallback: SubtitleObscureMode,
): SubtitleObscureMode {
  return value === "none" || value === "blur" || value === "hide"
    ? value
    : fallback;
}

function asSecondaryAnchor(
  value: unknown,
  fallback: SecondarySubtitleAnchor,
): SecondarySubtitleAnchor {
  return value === "top" || value === "above_primary" ? value : fallback;
}

function asDoubleTapAction(
  value: unknown,
  fallback: TouchDoubleTapAction,
): TouchDoubleTapAction {
  return value === "seek_5s" ||
    value === "seek_10s" ||
    value === "cue_step" ||
    value === "off"
    ? value
    : fallback;
}

export function sanitizeWatchPortablePrefs(raw: unknown): WatchPortablePrefs {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_WATCH_PORTABLE_PREFS;
  return {
    subFontSize: Math.round(clampFinite(obj.subFontSize, 12, 48, d.subFontSize)),
    subBgOpacity: Math.round(
      clampFinite(obj.subBgOpacity, 0, 100, d.subBgOpacity),
    ),
    subOutline: asBoolean(obj.subOutline, d.subOutline),
    subBottomOffsetPx: Math.round(
      clampFinite(obj.subBottomOffsetPx, 0, 240, d.subBottomOffsetPx),
    ),
    secondaryAnchor: asSecondaryAnchor(obj.secondaryAnchor, d.secondaryAnchor),
    secondaryFontScale:
      Math.round(
        clampFinite(obj.secondaryFontScale, 0.5, 1.5, d.secondaryFontScale) *
          100,
      ) / 100,
    primaryObscure: asObscureMode(obj.primaryObscure, d.primaryObscure),
    secondaryObscure: asObscureMode(obj.secondaryObscure, d.secondaryObscure),
    revealOnInteraction: asBoolean(
      obj.revealOnInteraction,
      d.revealOnInteraction,
    ),
    showOverlayTokenHints: asBoolean(
      obj.showOverlayTokenHints,
      d.showOverlayTokenHints,
    ),
    autoPauseOnLookup: asBoolean(obj.autoPauseOnLookup, d.autoPauseOnLookup),
    autoPauseAtCueEnd: asBoolean(obj.autoPauseAtCueEnd, d.autoPauseAtCueEnd),
    upNextAutoPlay: asBoolean(obj.upNextAutoPlay, d.upNextAutoPlay),
  };
}

export function sanitizeWatchDevicePrefs(raw: unknown): WatchDevicePrefs {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_WATCH_DEVICE_PREFS;
  return {
    volume: Math.round(clampFinite(obj.volume, 0, 150, d.volume)),
    muted: asBoolean(obj.muted, d.muted),
    desktopClickTogglesPlayback: asBoolean(
      obj.desktopClickTogglesPlayback,
      d.desktopClickTogglesPlayback,
    ),
    touchGesturesEnabled: asBoolean(
      obj.touchGesturesEnabled,
      d.touchGesturesEnabled,
    ),
    touchDoubleTapAction: asDoubleTapAction(
      obj.touchDoubleTapAction,
      d.touchDoubleTapAction,
    ),
    touchLongPressSpeed:
      Math.round(
        clampFinite(obj.touchLongPressSpeed, 1.25, 4.0, d.touchLongPressSpeed) *
          100,
      ) / 100,
    audioOnlyMode: asBoolean(obj.audioOnlyMode, d.audioOnlyMode),
  };
}

function safeGetStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function loadWatchPortablePrefs(): WatchPortablePrefs {
  const storage = safeGetStorage();
  if (!storage) return { ...DEFAULT_WATCH_PORTABLE_PREFS };
  try {
    const raw = storage.getItem(WATCH_PORTABLE_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WATCH_PORTABLE_PREFS };
    return sanitizeWatchPortablePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WATCH_PORTABLE_PREFS };
  }
}

export function saveWatchPortablePrefs(
  prefs: WatchPortablePrefs,
): WatchPortablePrefs {
  const clean = sanitizeWatchPortablePrefs(prefs);
  const storage = safeGetStorage();
  if (storage) {
    try {
      storage.setItem(WATCH_PORTABLE_PREFS_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // ignore quota / restricted storage errors
    }
  }
  return clean;
}

export function loadWatchDevicePrefs(): WatchDevicePrefs {
  const storage = safeGetStorage();
  if (!storage) return { ...DEFAULT_WATCH_DEVICE_PREFS };
  try {
    const raw = storage.getItem(WATCH_DEVICE_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WATCH_DEVICE_PREFS };
    return sanitizeWatchDevicePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WATCH_DEVICE_PREFS };
  }
}

export function saveWatchDevicePrefs(
  prefs: WatchDevicePrefs,
): WatchDevicePrefs {
  const clean = sanitizeWatchDevicePrefs(prefs);
  const storage = safeGetStorage();
  if (storage) {
    try {
      storage.setItem(WATCH_DEVICE_PREFS_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // ignore quota / restricted storage errors
    }
  }
  return clean;
}
