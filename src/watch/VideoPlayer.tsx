import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Headphones,
  Loader2,
  Maximize,
  Minimize,
  Music,
  PanelRight,
  Pause,
  Play,
  Puzzle,
  Repeat,
  RotateCcw,
  Scissors,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import {
  extractTextAtPoint,
  matchesDictionaryHoverTrigger,
} from "../dictionary/triggerScan";
import { CoverImage } from "../library/CoverImage";
import { formatTimestampSeconds } from "../reader/progress";
import type {
  AppServices,
  ConnectVideoQuality,
  DictionaryConfig,
  LiveStatsSnapshot,
  MediaCategory,
  MediaPlaybackProgress,
  MediaServerPlaybackContext,
  MpvPluginsOverview,
  ScreenshotMode,
  SubtitleCue,
  SubtitleSlot,
  SubtitleTokenAnnotation,
  Unit,
  VideoSubtitleTrack,
  WatchMiningSettings,
} from "../services/types";
import { detectRuntimeOs } from "../utils/path";
import { formatCueRangeLabel, resolveCueTiming } from "./cueTiming";
import { JimakuSearchModal } from "./JimakuSearchModal";
import { keyboardEventToMpvKey } from "./mpvKeyMap";
import { PlaybackHoldSet } from "./playbackHoldSet";
import { useMediaSession } from "./useMediaSession";
import { useTouchGestures } from "./useTouchGestures";
import { useVideoEngine } from "./useVideoEngine";
import { VideoSubtitleOverlay } from "./VideoSubtitleOverlay";
import { VirtualizedTranscriptSidebar } from "./VirtualizedTranscriptSidebar";
import { YoutubeChatSidebar } from "./YoutubeChatSidebar";
import {
  loadWatchDevicePrefs,
  loadWatchPortablePrefs,
  saveWatchDevicePrefs,
  saveWatchPortablePrefs,
  type SecondarySubtitleAnchor,
  type SubtitleObscureMode,
  type TouchDoubleTapAction,
  type WatchDevicePrefs,
  type WatchPortablePrefs,
} from "./watchPreferences";

const SPEED_PRESETS = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;
const OBSCURE_MODES: readonly SubtitleObscureMode[] = ["none", "blur", "hide"];
const WINDOWS_LIBMPV_GUIDANCE =
  "For native MKV / 10-bit H.264 / HEVC anime playback on Windows, place libmpv-2.dll in %APPDATA%\\dev.kyaru.app\\mpv\\ (or on PATH) and restart Kyaru.";

function nextObscureMode(mode: SubtitleObscureMode): SubtitleObscureMode {
  return OBSCURE_MODES[(OBSCURE_MODES.indexOf(mode) + 1) % OBSCURE_MODES.length];
}

function formatSpeedLabel(rate: number): string {
  const fixed = rate.toFixed(2);
  return `${fixed.endsWith("0") ? fixed.slice(0, -1) : fixed}×`;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "range",
  "checkbox",
  "radio",
  "button",
  "file",
  "reset",
  "submit",
]);

export function isTextEntryElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  if (
    el.isContentEditable ||
    el.getAttribute?.("contenteditable") === "true" ||
    el.getAttribute?.("contenteditable") === ""
  ) {
    return true;
  }
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const inputType = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

function blurRangeInput(e: { currentTarget: HTMLInputElement }): void {
  e.currentTarget.blur();
}

export interface VideoPlayerProps {
  services: AppServices;
  workUid: string;
  workTitle: string;
  workCategory: MediaCategory;
  workSubcategory: string;
  unit: Unit;
  initialPlayback?: MediaPlaybackProgress | null;
  prevUnit?: Unit | null;
  nextUnit?: Unit | null;
  onSelectUnit?: (unitUid: string) => void;
  onSavePlayback: (playback: MediaPlaybackProgress, percentComplete: number) => void;
  onLiveStats?: (snap: LiveStatsSnapshot) => void;
  onClose: () => void;
}

export function VideoPlayer({
  services,
  workUid,
  workTitle,
  workCategory,
  workSubcategory,
  unit,
  initialPlayback = null,
  prevUnit = null,
  nextUnit = null,
  onSelectUnit,
  onSavePlayback,
  onLiveStats,
  onClose,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const subFileInputRef = useRef<HTMLInputElement | null>(null);
  const secondarySubFileInputRef = useRef<HTMLInputElement | null>(null);
  const subOverlayRef = useRef<HTMLDivElement | null>(null);
  const lastHoverScanRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });
  const seenCuesRef = useRef<Set<string>>(new Set());
  const inFlightCuesRef = useRef<Set<string>>(new Set());
  const holdSetRef = useRef<PlaybackHoldSet>(new PlaybackHoldSet());
  const autoSelectedNativeSubRef = useRef<string | null>(null);
  const autoExtractedUnitRef = useRef<string | null>(null);
  const userChoseSubRef = useRef(false);
  const lastHeartbeatAtRef = useRef<number | null>(null);
  const lastAutoPausedCueIdxRef = useRef<number | null>(null);
  const activePlayingCueIdxRef = useRef<number | null>(null);
  const replayPauseCueIdxRef = useRef<number | null>(null);
  const savedRateBeforeLongPressRef = useRef<number | null>(null);
  const lastTouchAtRef = useRef(0);

  const [portablePrefs, setPortablePrefs] = useState<WatchPortablePrefs>(() =>
    loadWatchPortablePrefs(),
  );
  const [devicePrefs, setDevicePrefs] = useState<WatchDevicePrefs>(() =>
    loadWatchDevicePrefs(),
  );
  const portablePrefsRef = useRef(portablePrefs);
  portablePrefsRef.current = portablePrefs;

  const updatePortablePrefs = useCallback((patch: Partial<WatchPortablePrefs>) => {
    setPortablePrefs((prev) => {
      const next = { ...prev, ...patch };
      portablePrefsRef.current = next;
      saveWatchPortablePrefs(next);
      return next;
    });
  }, []);

  const updateDevicePrefs = useCallback((patch: Partial<WatchDevicePrefs>) => {
    setDevicePrefs((prev) => {
      const next = { ...prev, ...patch };
      saveWatchDevicePrefs(next);
      return next;
    });
  }, []);

  const [subTrack, setSubTrack] = useState<VideoSubtitleTrack | null>(null);
  const [secondarySubTrack, setSecondarySubTrack] =
    useState<VideoSubtitleTrack | null>(null);
  const [subsHydrated, setSubsHydrated] = useState(false);
  const subsHydratedRef = useRef(subsHydrated);
  subsHydratedRef.current = subsHydrated;
  const [subError, setSubError] = useState<string | null>(null);
  const [uploadingSub, setUploadingSub] = useState(false);
  const [uploadingSecondarySub, setUploadingSecondarySub] = useState(false);
  const [showJimakuSearch, setShowJimakuSearch] = useState(false);
  const [jimakuDefaultSlot, setJimakuDefaultSlot] =
    useState<SubtitleSlot>("primary");
  const [showMpvPluginsBar, setShowMpvPluginsBar] = useState(false);
  const [mpvPlugins, setMpvPlugins] = useState<MpvPluginsOverview | null>(null);
  const [extractingTrackId, setExtractingTrackId] = useState<number | null>(null);
  const [extractingSecondaryTrackId, setExtractingSecondaryTrackId] = useState<
    number | null
  >(null);
  const [selectedSecondaryEmbeddedId, setSelectedSecondaryEmbeddedId] =
    useState<string>("");
  const isMediaServerUnit = Boolean(
    unit.mediaAssetUri?.startsWith("kyaru-mediaserver://"),
  );
  const [mediaServerCtx, setMediaServerCtx] =
    useState<MediaServerPlaybackContext | null>(null);
  const [fetchingServerTrackId, setFetchingServerTrackId] = useState<
    string | null
  >(null);
  const [selectedServerTrackId, setSelectedServerTrackId] = useState<
    string | null
  >(null);
  const pendingRemoteSeekRef = useRef<number | null>(null);
  const remoteSeekAppliedUnitRef = useRef<string | null>(null);
  const msHasPlayedRef = useRef(false);
  const msPrevPlayingRef = useRef(false);
  const msLatestPosRef = useRef({ currentTime: 0, duration: 0 });
  const initialPosForMediaServerRef = useRef(
    initialPlayback?.positionSeconds ?? 0,
  );
  const initialSubOffsetSecRef = useRef(
    initialPlayback?.subtitleOffsetSeconds ?? 0,
  );
  const initialSecondarySubOffsetSecRef = useRef(
    initialPlayback?.secondarySubtitleOffsetSeconds ?? 0,
  );
  const unitUpdatedAtRef = useRef(unit.updatedAt || 0);
  initialPosForMediaServerRef.current = initialPlayback?.positionSeconds ?? 0;
  initialSubOffsetSecRef.current = initialPlayback?.subtitleOffsetSeconds ?? 0;
  initialSecondarySubOffsetSecRef.current =
    initialPlayback?.secondarySubtitleOffsetSeconds ?? 0;
  unitUpdatedAtRef.current = unit.updatedAt || 0;
  const [dictConfig, setDictConfig] = useState<DictionaryConfig | null>(null);
  const [miningSettings, setMiningSettings] = useState<WatchMiningSettings>({
    audioPadStartMs: 150,
    audioPadEndMs: 250,
    audioFormat: "mp3",
    screenshotMode: "webp",
    animatedAvifFps: 10,
    animatedAvifMaxWidth: 640,
    animatedAvifMaxDurationSec: 6,
    pictureField: null,
    sentenceAudioField: null,
    sentenceField: null,
    updateLastCardOverwrite: false,
  });
  const [savingMiningSettings, setSavingMiningSettings] = useState(false);
  const [annotationsByCue, setAnnotationsByCue] = useState<
    Map<number, SubtitleTokenAnnotation[]>
  >(() => new Map());

  // Subtitle & UI preferences
  const [subOffsetMs, setSubOffsetMs] = useState(
    Math.round((initialPlayback?.subtitleOffsetSeconds ?? 0) * 1000),
  );
  const [secondarySubOffsetMs, setSecondarySubOffsetMs] = useState(
    Math.round((initialPlayback?.secondarySubtitleOffsetSeconds ?? 0) * 1000),
  );
  const subOffsetMsRef = useRef(subOffsetMs);
  const secondarySubOffsetMsRef = useRef(secondarySubOffsetMs);
  subOffsetMsRef.current = subOffsetMs;
  secondarySubOffsetMsRef.current = secondarySubOffsetMs;

  const [showSubSettings, setShowSubSettings] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [oscActive, setOscActive] = useState(true);
  const [hoveringOsc, setHoveringOsc] = useState(false);
  const [cursorActive, setCursorActive] = useState(true);
  const [upNextCountdown, setUpNextCountdown] = useState<number | null>(null);
  const [brightness, setBrightness] = useState(1);
  const [coverArtworkUrl, setCoverArtworkUrl] = useState<string | null>(null);
  const [isPortraitStudy, setIsPortraitStudy] = useState(() =>
    typeof window !== "undefined"
      ? window.innerWidth < 768 && window.innerHeight > window.innerWidth
      : false,
  );
  const isFullscreenRef = useRef(false);
  const oscActiveRef = useRef(true);
  const hoveringOscRef = useRef(false);
  const oscHideTimerRef = useRef<number | null>(null);
  const cursorHideTimerRef = useRef<number | null>(null);
  const lastManualFsToggleAtRef = useRef(0);
  const fullscreenEnteredAtRef = useRef(0);
  const usesViewportFallbackFsRef = useRef(false);
  const sidebarBeforeFullscreenRef = useRef<boolean | null>(null);
  const showSidebarRef = useRef(showSidebar);
  showSidebarRef.current = showSidebar;
  isFullscreenRef.current = isFullscreen;
  oscActiveRef.current = oscActive;
  hoveringOscRef.current = hoveringOsc;

  // A-B Loop (infinite or finite N×) & Multi-cue selection
  const [abLoop, setAbLoop] = useState<{
    start: number;
    end: number;
    remaining: number | null;
  } | null>(null);
  const abLoopRef = useRef(abLoop);
  abLoopRef.current = abLoop;
  const [selectedRange, setSelectedRange] = useState<{
    startIdx: number;
    endIdx: number;
  } | null>(null);
  const lastClickedCueRef = useRef<number | null>(null);

  // Lookup card state
  const [lookupContext, setLookupContext] = useState<{
    query: string;
    sentence: string;
    cueIndex: number | null;
    startNudgeMs: number;
    endNudgeMs: number;
    screenshotMode: ScreenshotMode;
    screenshotDataUrl: string | null;
    screenshotFilename: string | null;
    audioDataUrl: string | null;
    audioFilename: string | null;
    capturingAudio: boolean;
    capturingAvif: boolean;
    mediaNote: string | null;
  } | null>(null);

  // GSM-style Update Last Card toast
  const [updatingLastCard, setUpdatingLastCard] = useState(false);
  const [lastCardToast, setLastCardToast] = useState<{
    message: string;
    ankiNoteId?: number;
    error?: boolean;
  } | null>(null);

  const onSavePlaybackRef = useRef(onSavePlayback);
  onSavePlaybackRef.current = onSavePlayback;
  const onLiveStatsRef = useRef(onLiveStats);
  onLiveStatsRef.current = onLiveStats;

  const cuesRef = useRef<SubtitleCue[]>([]);
  const isPlayingRef = useRef(false);
  const eofReachedRef = useRef(false);
  const playbackRateRef = useRef(1);
  const enginePauseRef = useRef<() => void>(() => {});
  const enginePlayRef = useRef<() => void>(() => {});

  const persistProgress = useCallback(
    (
      pos: number,
      dur: number,
      rate: number,
      offsetMs: number,
      audioTrack?: string | null,
      secOffsetMs?: number,
    ) => {
      const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
      const resolvedSecOffsetMs = secOffsetMs ?? secondarySubOffsetMsRef.current;
      onSavePlaybackRef.current(
        {
          positionSeconds: pos,
          durationSeconds: dur,
          playbackRate: rate,
          subtitleTrack: subTrack?.fileName ?? initialPlayback?.subtitleTrack ?? null,
          audioTrack: audioTrack ?? initialPlayback?.audioTrack ?? null,
          subtitleOffsetSeconds: offsetMs / 1000,
          subtitleAssetUri:
            subTrack?.subtitleAssetUri ?? initialPlayback?.subtitleAssetUri ?? null,
          secondarySubtitleTrack: subsHydratedRef.current
            ? secondarySubTrack?.fileName ?? null
            : secondarySubTrack?.fileName ??
              initialPlayback?.secondarySubtitleTrack ??
              null,
          secondarySubtitleAssetUri: subsHydratedRef.current
            ? secondarySubTrack?.subtitleAssetUri ?? null
            : secondarySubTrack?.subtitleAssetUri ??
              initialPlayback?.secondarySubtitleAssetUri ??
              null,
          secondarySubtitleOffsetSeconds: resolvedSecOffsetMs / 1000,
        },
        pct,
      );
    },
    [
      initialPlayback?.audioTrack,
      initialPlayback?.secondarySubtitleAssetUri,
      initialPlayback?.secondarySubtitleTrack,
      initialPlayback?.subtitleAssetUri,
      initialPlayback?.subtitleTrack,
      secondarySubTrack?.fileName,
      secondarySubTrack?.subtitleAssetUri,
      subTrack?.fileName,
      subTrack?.subtitleAssetUri,
    ],
  );

  const isConnectUnit = Boolean(
    unit.mediaAssetUri?.startsWith("kyaru-connect://"),
  );

  const handleAbLoopTick = useCallback((t: number): number | null => {
    const loop = abLoopRef.current;
    if (!loop || t < loop.end) return null;
    if (loop.remaining === null) {
      return loop.start;
    }
    if (loop.remaining > 1) {
      const next = { ...loop, remaining: loop.remaining - 1 };
      abLoopRef.current = next;
      setAbLoop(next);
      return loop.start;
    }
    abLoopRef.current = null;
    setAbLoop(null);
    return null;
  }, []);

  const handleCueTick = useCallback((t: number, playing: boolean) => {
    if (!playing) return;
    const list = cuesRef.current;
    if (list.length === 0) return;
    const adjT = t + subOffsetMsRef.current / 1000;

    // One-shot Replay-and-Pause (Shift+R)
    if (replayPauseCueIdxRef.current !== null) {
      const target = list.find((c) => c.index === replayPauseCueIdxRef.current);
      if (target && adjT >= target.endSeconds - 0.04) {
        replayPauseCueIdxRef.current = null;
        lastAutoPausedCueIdxRef.current = target.index;
        holdSetRef.current.acquire("cue_end_pause", {
          isPlaying: true,
          isAtNaturalEnd: eofReachedRef.current,
        });
        enginePauseRef.current();
      }
      return;
    }

    // Continuous Auto-Pause at Cue End (yields to active cue loops)
    if (!portablePrefsRef.current.autoPauseAtCueEnd || abLoopRef.current) {
      return;
    }

    const currentInside = list.find(
      (c) => adjT >= c.startSeconds && adjT < c.endSeconds - 0.04,
    );
    if (currentInside) {
      activePlayingCueIdxRef.current = currentInside.index;
      if (
        lastAutoPausedCueIdxRef.current !== null &&
        lastAutoPausedCueIdxRef.current !== currentInside.index
      ) {
        lastAutoPausedCueIdxRef.current = null;
      }
      return;
    }

    const endingCue =
      (activePlayingCueIdxRef.current !== null
        ? list.find(
            (c) =>
              c.index === activePlayingCueIdxRef.current &&
              adjT >= c.endSeconds - 0.04,
          )
        : undefined) ??
      list.find(
        (c) =>
          adjT >= Math.max(c.startSeconds, c.endSeconds - 0.04) &&
          adjT <= c.endSeconds + 0.5,
      );

    if (endingCue && lastAutoPausedCueIdxRef.current !== endingCue.index) {
      lastAutoPausedCueIdxRef.current = endingCue.index;
      activePlayingCueIdxRef.current = null;
      holdSetRef.current.acquire("cue_end_pause", {
        isPlaying: true,
        isAtNaturalEnd: eofReachedRef.current,
      });
      enginePauseRef.current();
    }
  }, []);

  const handleVideoEnded = useCallback(() => {
    if (nextUnit && onSelectUnit && portablePrefsRef.current.upNextAutoPlay) {
      setUpNextCountdown(5);
    }
  }, [nextUnit, onSelectUnit]);

  const engine = useVideoEngine({
    services,
    unitUid: unit.uid,
    isConnectUnit,
    initialPlayback,
    fallbackDurationSeconds: unit.durationSeconds || 0,
    initialVolume: devicePrefs.volume,
    initialMuted: devicePrefs.muted,
    initialVideoEnabled: !devicePrefs.audioOnlyMode,
    stageRef,
    videoRef,
    onPersistProgress: (pos, dur, rate, audioTrack) =>
      persistProgress(
        pos,
        dur,
        rate,
        subOffsetMsRef.current,
        audioTrack,
        secondarySubOffsetMsRef.current,
      ),
    onAbLoopTick: handleAbLoopTick,
    onEnded: handleVideoEnded,
    onCueTick: handleCueTick,
  });

  const {
    backend,
    capabilities,
    loading: loadingStream,
    error: streamError,
    streamUrl,
    isTorrentStream,
    isConnectHostStream,
    isLive,
    youtubeVideoId,
    liveLagSeconds,
    isAtLiveEdge,
    connectVideoQuality,
    supportsTranscode,
    changingQuality,
    isPlaying,
    currentTime,
    duration,
    playbackRate,
    volume,
    muted,
    eofReached,
    videoEnabled,
    bufferingPercent,
    pausedForCache,
    audioTracks,
    embeddedSubtitleTracks,
    chapters,
    selectedAudioTrackId,
    selectedSubtitleTrackId,
    liveSubText,
    liveSubStart,
    liveSubEnd,
    forcedScriptKeys,
    togglePlayPause: engineTogglePlayPause,
    play: enginePlay,
    pause: enginePause,
    seekTo: engineSeekTo,
    jumpToLive,
    setSpeed,
    setVolume: engineSetVolume,
    toggleMute: engineToggleMute,
    setVideoEnabled: engineSetVideoEnabled,
    setConnectQuality,
    setAudioTrack,
    setNativeSubtitleTrack,
    sendKeypress,
    triggerScriptBinding,
    captureFrame,
    html5Handlers,
  } = engine;

  const effectiveYoutubeVideoId = useMemo(() => {
    if (youtubeVideoId) return youtubeVideoId;
    const uri = unit.mediaAssetUri?.trim() ?? "";
    const m = uri.match(
      /(?:youtube\.com\/(?:watch\?v=|live\/|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/,
    );
    return m ? m[1] : null;
  }, [unit.mediaAssetUri, youtubeVideoId]);

  const [sidebarTab, setSidebarTab] = useState<"transcript" | "chat">("transcript");
  const autoSwitchedChatRef = useRef<string | null>(null);

  useEffect(() => {
    if (!effectiveYoutubeVideoId) {
      setSidebarTab("transcript");
      autoSwitchedChatRef.current = null;
      return;
    }
    if (isLive && autoSwitchedChatRef.current !== unit.uid) {
      autoSwitchedChatRef.current = unit.uid;
      setSidebarTab("chat");
    }
  }, [effectiveYoutubeVideoId, isLive, unit.uid]);

  const [html5PlaybackError, setHtml5PlaybackError] = useState<string | null>(
    null,
  );

  useEffect(() => {
    setHtml5PlaybackError(null);
  }, [unit.uid, streamUrl, backend]);

  const showWindowsLibmpvGuidance =
    detectRuntimeOs() === "windows" &&
    backend !== "libmpv" &&
    !capabilities?.libmpvAvailable;

  isPlayingRef.current = isPlaying;
  eofReachedRef.current = eofReached;
  playbackRateRef.current = playbackRate;
  enginePauseRef.current = enginePause;
  enginePlayRef.current = enginePlay;

  const seekTo = useCallback(
    (seconds: number) => {
      lastAutoPausedCueIdxRef.current = null;
      activePlayingCueIdxRef.current = null;
      setUpNextCountdown(null);
      engineSeekTo(seconds);
    },
    [engineSeekTo],
  );

  // Track narrow portrait layout for mobile study view
  useEffect(() => {
    const updatePortrait = () => {
      setIsPortraitStudy(
        window.innerWidth < 768 && window.innerHeight > window.innerWidth,
      );
    };
    window.addEventListener("resize", updatePortrait);
    return () => window.removeEventListener("resize", updatePortrait);
  }, []);

  // Load cover artwork URL for MediaSession & Audio-Only stage
  useEffect(() => {
    let active = true;
    if (!unit.coverBlobSha256) {
      setCoverArtworkUrl(null);
      return;
    }
    void services
      .loadCoverUrl(unit.coverBlobSha256)
      .then((resolved) => {
        if (active) setCoverArtworkUrl(resolved);
      })
      .catch(() => {
        if (active) setCoverArtworkUrl(null);
      });
    return () => {
      active = false;
    };
  }, [services, unit.coverBlobSha256]);

  // Cancel Up Next countdown if playback resumes
  useEffect(() => {
    if (isPlaying && upNextCountdown !== null) {
      setUpNextCountdown(null);
    }
  }, [isPlaying, upNextCountdown]);

  // Up Next 5s auto-play countdown ticker
  useEffect(() => {
    if (upNextCountdown === null) return;
    if (upNextCountdown <= 0) {
      setUpNextCountdown(null);
      if (nextUnit && onSelectUnit) {
        onSelectUnit(nextUnit.uid);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      setUpNextCountdown((c) => (c === null ? null : c - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [nextUnit, onSelectUnit, upNextCountdown]);

  // Load external + secondary subtitles, DictionaryConfig, WatchMiningSettings & MPV plugins per unit
  useEffect(() => {
    let active = true;
    holdSetRef.current.reset();
    lastAutoPausedCueIdxRef.current = null;
    activePlayingCueIdxRef.current = null;
    replayPauseCueIdxRef.current = null;
    setUpNextCountdown(null);
    setLookupContext(null);
    setAbLoop(null);
    setSubError(null);
    setSubTrack(null);
    setSecondarySubTrack(null);
    setSelectedSecondaryEmbeddedId("");
    setSubOffsetMs(Math.round(initialSubOffsetSecRef.current * 1000));
    setSecondarySubOffsetMs(
      Math.round(initialSecondarySubOffsetSecRef.current * 1000),
    );
    setSubsHydrated(false);
    setSelectedRange(null);
    setAnnotationsByCue(new Map());
    seenCuesRef.current = new Set();
    inFlightCuesRef.current = new Set();
    userChoseSubRef.current = false;
    autoSelectedNativeSubRef.current = null;
    autoExtractedUnitRef.current = null;
    setMediaServerCtx(null);
    setSelectedServerTrackId(null);
    setFetchingServerTrackId(null);
    pendingRemoteSeekRef.current = null;
    remoteSeekAppliedUnitRef.current = null;
    msHasPlayedRef.current = false;
    msPrevPlayingRef.current = false;

    const mediaServerPrepPromise = isMediaServerUnit
      ? services.prepareMediaServerPlayback(unit.uid).catch(() => null)
      : Promise.resolve(null);

    void Promise.all([
      services.getUnitSubtitles(unit.uid).catch(() => null),
      services.loadUnitSecondarySubtitles(unit.uid).catch(() => null),
      services.getDictionaryConfig().catch(() => null),
      services.getWatchMiningSettings().catch(() => null),
      mediaServerPrepPromise,
      services.getMpvPluginsOverview().catch(() => null),
    ]).then(([subs, secSubs, dCfg, mCfg, msCtx, pluginsOverview]) => {
      if (!active) return;
      if (pluginsOverview) {
        setMpvPlugins(pluginsOverview);
      }
      if (secSubs && secSubs.cues.length > 0) {
        setSecondarySubTrack(secSubs);
      } else {
        setSecondarySubTrack(null);
      }
      if (msCtx) {
        setMediaServerCtx(msCtx);
        if (msCtx.autoFetchedSubtitles && msCtx.autoFetchedSubtitles.cues.length > 0) {
          setSubTrack(msCtx.autoFetchedSubtitles);
          const jaTrack = msCtx.subtitleTracks.find(
            (t) => t.isJapanese && t.isText && t.downloadable,
          );
          if (jaTrack) {
            setSelectedServerTrackId(jaTrack.trackId);
          }
        } else {
          setSubTrack(subs);
        }
        const localPos = initialPosForMediaServerRef.current;
        const remotePos = msCtx.remotePositionSeconds;
        const remoteIsNewer =
          msCtx.remoteLastPlayedMs != null &&
          msCtx.remoteLastPlayedMs > unitUpdatedAtRef.current;
        if (
          msCtx.syncProgressTwoWay &&
          remotePos > 2 &&
          (localPos < 2 || (remoteIsNewer && Math.abs(remotePos - localPos) > 5))
        ) {
          pendingRemoteSeekRef.current = remotePos;
        }
      } else {
        setSubTrack(subs);
      }
      setSubsHydrated(true);
      if (dCfg) setDictConfig(dCfg);
      if (mCfg) setMiningSettings(mCfg);
    });

    return () => {
      active = false;
    };
  }, [isMediaServerUnit, services, unit.uid]);

  // Apply remote resume position once the media stream finishes loading
  useEffect(() => {
    if (
      !isMediaServerUnit ||
      loadingStream ||
      pendingRemoteSeekRef.current == null ||
      remoteSeekAppliedUnitRef.current === unit.uid
    ) {
      return;
    }
    const target = pendingRemoteSeekRef.current;
    pendingRemoteSeekRef.current = null;
    remoteSeekAppliedUnitRef.current = unit.uid;
    seekTo(target);
  }, [isMediaServerUnit, loadingStream, seekTo, unit.uid]);

  // Keep latest playback position for two-way media server reporting
  useEffect(() => {
    msLatestPosRef.current = { currentTime, duration };
  }, [currentTime, duration]);

  // Report play / pause / 30s heartbeat / stop progress back to Jellyfin or Plex
  // when per-server two-way sync is enabled.
  const syncProgressTwoWay = Boolean(
    isMediaServerUnit && mediaServerCtx?.syncProgressTwoWay,
  );

  useEffect(() => {
    if (!syncProgressTwoWay) return;
    const prevPlaying = msPrevPlayingRef.current;
    msPrevPlayingRef.current = isPlaying;

    const sendReport = (state: "playing" | "paused" | "stopped") => {
      const { currentTime: pos, duration: dur } = msLatestPosRef.current;
      void services
        .reportMediaServerProgress({
          unitUid: unit.uid,
          state,
          positionSeconds: Math.max(0, pos),
          durationSeconds: Math.max(0, dur),
        })
        .catch(() => {
          // Transient media server errors must never disrupt playback or telemetry
        });
    };

    if (isPlaying) {
      msHasPlayedRef.current = true;
      if (!prevPlaying) {
        sendReport("playing");
      }
      const timer = window.setInterval(() => {
        sendReport("playing");
      }, 30_000);
      return () => {
        window.clearInterval(timer);
      };
    } else if (prevPlaying && msHasPlayedRef.current) {
      sendReport("paused");
    }
    return undefined;
  }, [isPlaying, services, syncProgressTwoWay, unit.uid]);

  // Report "stopped" when unmounting or switching episodes
  useEffect(() => {
    if (!syncProgressTwoWay) return;
    const capturedUnitUid = unit.uid;
    return () => {
      if (!msHasPlayedRef.current) return;
      const { currentTime: pos, duration: dur } = msLatestPosRef.current;
      void services
        .reportMediaServerProgress({
          unitUid: capturedUnitUid,
          state: "stopped",
          positionSeconds: Math.max(0, pos),
          durationSeconds: Math.max(0, dur),
        })
        .catch(() => {});
    };
  }, [services, syncProgressTwoWay, unit.uid]);

  const cues: SubtitleCue[] = useMemo(() => subTrack?.cues ?? [], [subTrack]);
  cuesRef.current = cues;

  const secondaryCues: SubtitleCue[] = useMemo(
    () => secondarySubTrack?.cues ?? [],
    [secondarySubTrack],
  );

  // Auto-select the preferred Japanese (or first non-bitmap) embedded subtitle
  // track in libmpv so live sub-text and telemetry stay active even while
  // streaming a torrent, and extract full MKV cues once available locally.
  useEffect(() => {
    if (backend !== "libmpv" || !subsHydrated) return;
    if (userChoseSubRef.current) return;
    if (cues.length > 0 || embeddedSubtitleTracks.length === 0) return;

    const textTracks = embeddedSubtitleTracks.filter((t) => !t.isBitmap);
    if (textTracks.length === 0) return;

    const preferred =
      textTracks.find(
        (t) =>
          /^(ja|jpn)$/i.test(t.lang ?? "") ||
          /jp|jap|日本語/i.test(t.title ?? ""),
      ) ?? textTracks[0];
    const embeddedIndex = embeddedSubtitleTracks.findIndex(
      (t) => t.id === preferred.id,
    );
    if (embeddedIndex < 0) return;

    if (autoSelectedNativeSubRef.current !== unit.uid) {
      autoSelectedNativeSubRef.current = unit.uid;
      setNativeSubtitleTrack(preferred.id);
    }

    if (isTorrentStream || isMediaServerUnit || autoExtractedUnitRef.current === unit.uid) return;

    autoExtractedUnitRef.current = unit.uid;
    let active = true;
    setExtractingTrackId(preferred.id);
    void services
      .extractEmbeddedUnitSubtitle(unit.uid, embeddedIndex)
      .then((extracted) => {
        if (!active || userChoseSubRef.current) return;
        setSubTrack(extracted);
      })
      .catch(() => {
        // Non-fatal during automatic discovery; user can still select manually.
      })
      .finally(() => {
        if (active) setExtractingTrackId(null);
      });

    return () => {
      active = false;
    };
  }, [
    backend,
    cues.length,
    embeddedSubtitleTracks,
    isMediaServerUnit,
    isTorrentStream,
    services,
    setNativeSubtitleTrack,
    subsHydrated,
    unit.uid,
  ]);

  // Fetch sparse inline token annotations (lapsed_anki, lookup_leech, i1_target)
  useEffect(() => {
    if (cues.length === 0) {
      setAnnotationsByCue(new Map());
      return;
    }
    let active = true;
    void services
      .annotateSubtitleCues({
        cues: cues.map((c) => ({ index: c.index, text: c.text })),
      })
      .then((res) => {
        if (!active) return;
        const map = new Map<number, SubtitleTokenAnnotation[]>();
        for (const row of res.cues) {
          if (row.tokens.length > 0) {
            map.set(row.index, row.tokens);
          }
        }
        setAnnotationsByCue(map);
      })
      .catch(() => {
        if (active) setAnnotationsByCue(new Map());
      });
    return () => {
      active = false;
    };
  }, [cues, services]);

  const activeCues = useMemo(() => {
    if (cues.length === 0) return [];
    const t = currentTime + subOffsetMs / 1000;
    return cues.filter((c) => t >= c.startSeconds && t < c.endSeconds);
  }, [cues, currentTime, subOffsetMs]);

  const activeCue = useMemo(
    () => (activeCues.length > 0 ? activeCues[activeCues.length - 1] : null),
    [activeCues],
  );

  // Prefer structured external/extracted cue text (joining overlapping lines)
  // and align lindera token annotations to exact trimmed UTF-16 offsets in the joined text;
  // fall back to live mpv `sub-text` while streaming an incomplete MKV torrent.
  const { displayedSubText, displayedPrimaryAnnotations } = useMemo(() => {
    if (activeCues.length > 0) {
      const uniqueLines: string[] = [];
      const mergedAnnotations: SubtitleTokenAnnotation[] = [];
      let lineOffset = 0;

      for (const c of activeCues) {
        const trimmed = c.text.trim();
        if (!trimmed || uniqueLines.includes(trimmed)) continue;
        if (uniqueLines.length > 0) {
          lineOffset += 1; // "\n" separator
        }
        uniqueLines.push(trimmed);

        const rawAnns = annotationsByCue.get(c.index);
        if (rawAnns && rawAnns.length > 0) {
          const trimStart = c.text.length - c.text.trimStart().length;
          const trimEnd = trimStart + trimmed.length;
          for (const ann of rawAnns) {
            const start = Math.max(0, ann.startUtf16 - trimStart);
            const end = Math.min(trimmed.length, ann.endUtf16 - trimStart);
            if (ann.startUtf16 >= trimStart && ann.endUtf16 <= trimEnd && end > start) {
              mergedAnnotations.push({
                ...ann,
                startUtf16: lineOffset + start,
                endUtf16: lineOffset + end,
              });
            }
          }
        }
        lineOffset += trimmed.length;
      }

      if (uniqueLines.length > 0) {
        return {
          displayedSubText: uniqueLines.join("\n"),
          displayedPrimaryAnnotations:
            mergedAnnotations.length > 0 ? mergedAnnotations : undefined,
        };
      }
    }
    const liveTrimmed = liveSubText?.trim() ?? "";
    return {
      displayedSubText: liveTrimmed.length > 0 ? liveTrimmed : null,
      displayedPrimaryAnnotations: undefined,
    };
  }, [activeCues, annotationsByCue, liveSubText]);

  const activeSecondaryCues = useMemo(() => {
    if (secondaryCues.length === 0) return [];
    const t = currentTime + secondarySubOffsetMs / 1000;
    return secondaryCues.filter((c) => t >= c.startSeconds && t < c.endSeconds);
  }, [secondaryCues, currentTime, secondarySubOffsetMs]);

  const displayedSecondarySubText = useMemo(() => {
    if (activeSecondaryCues.length === 0) return null;
    const uniqueLines: string[] = [];
    for (const c of activeSecondaryCues) {
      const trimmed = c.text.trim();
      if (trimmed && !uniqueLines.includes(trimmed)) {
        uniqueLines.push(trimmed);
      }
    }
    return uniqueLines.length > 0 ? uniqueLines.join("\n") : null;
  }, [activeSecondaryCues]);

  // Emit unique subtitle cue reading events (deduplicated against replays / A-B loops),
  // capturing every active cue even when ASS signs/notes overlap dialogue.
  useEffect(() => {
    if (!isPlaying) return;
    const candidates: Array<{
      key: string;
      rawText: string;
      mediaPositionMs: number;
    }> = [];

    if (activeCues.length > 0) {
      for (const cue of activeCues) {
        const trimmed = cue.text.trim();
        if (!trimmed) continue;
        candidates.push({
          key: `${unit.uid}:cue:${cue.index}`,
          rawText: trimmed,
          mediaPositionMs: Math.max(0, Math.round(cue.startSeconds * 1000)),
        });
      }
    } else if (liveSubText && liveSubText.trim().length > 0) {
      const trimmed = liveSubText.trim();
      candidates.push({
        key: `${unit.uid}:live:${trimmed}`,
        rawText: trimmed,
        mediaPositionMs: Math.max(
          0,
          Math.round((liveSubStart ?? currentTime) * 1000),
        ),
      });
    }

    const pending = candidates.filter(
      (c) =>
        !seenCuesRef.current.has(c.key) && !inFlightCuesRef.current.has(c.key),
    );
    if (pending.length === 0) return;

    const unitAtSend = unit.uid;
    for (const item of pending) {
      inFlightCuesRef.current.add(item.key);
    }

    void services
      .ingestReadingEvents(
        pending.map((item) => ({
          workUid,
          unitUid: unitAtSend,
          category: workCategory,
          subcategory: workSubcategory,
          rawText: item.rawText,
          mediaPositionMs: item.mediaPositionMs,
          source: "kyaru:video",
          externalLineId: item.key,
        })),
      )
      .then((snap) => {
        for (const item of pending) {
          seenCuesRef.current.add(item.key);
        }
        onLiveStatsRef.current?.(snap);
      })
      .catch(() => {
        // Leave out of seenCuesRef so transient failures can retry.
      })
      .finally(() => {
        for (const item of pending) {
          inFlightCuesRef.current.delete(item.key);
        }
      });
  }, [
    activeCues,
    currentTime,
    isPlaying,
    liveSubStart,
    liveSubText,
    services,
    unit.uid,
    workCategory,
    workSubcategory,
    workUid,
  ]);

  // Clock-paced Watching heartbeat every 15s while playing, with partial flush on pause/unmount
  useEffect(() => {
    if (!isPlaying) {
      lastHeartbeatAtRef.current = null;
      return;
    }
    lastHeartbeatAtRef.current = Date.now();
    const sendHeartbeat = (elapsedMs: number) => {
      if (document.hidden || elapsedMs < 1_000) return;
      const wallDeltaMs = Math.min(30_000, Math.round(elapsedMs));
      void services
        .ingestHeartbeat({
          workUid,
          unitUid: unit.uid,
          category: workCategory,
          wallDeltaMs,
          mediaDurationDeltaMs: Math.round(wallDeltaMs * playbackRate),
          playbackSpeed: playbackRate,
          paused: false,
          focused: true,
        })
        .then((snap) => onLiveStatsRef.current?.(snap))
        .catch(() => {});
    };

    const interval = window.setInterval(() => {
      const now = Date.now();
      const prev = lastHeartbeatAtRef.current ?? now - 15_000;
      lastHeartbeatAtRef.current = now;
      sendHeartbeat(now - prev);
    }, 15_000);

    return () => {
      window.clearInterval(interval);
      if (lastHeartbeatAtRef.current != null) {
        const elapsed = Date.now() - lastHeartbeatAtRef.current;
        lastHeartbeatAtRef.current = null;
        sendHeartbeat(elapsed);
      }
    };
  }, [
    isPlaying,
    playbackRate,
    services,
    unit.uid,
    workCategory,
    workUid,
  ]);

  const togglePlayPause = useCallback(() => {
    holdSetRef.current.markManualToggle();
    if (holdSetRef.current.has("cue_end_pause")) {
      holdSetRef.current.release("cue_end_pause", {
        isAtNaturalEnd: eofReachedRef.current,
      });
    }
    setUpNextCountdown(null);
    engineTogglePlayPause();
  }, [engineTogglePlayPause]);

  const handleSetVolume = useCallback(
    (vol: number) => {
      const maxVol = backend === "libmpv" ? 150 : 100;
      const clamped = Math.round(Math.max(0, Math.min(maxVol, vol)));
      engineSetVolume(clamped);
      if (clamped > 0 && muted) {
        engineToggleMute();
        updateDevicePrefs({ volume: clamped, muted: false });
      } else {
        updateDevicePrefs({ volume: clamped });
      }
    },
    [backend, engineSetVolume, engineToggleMute, muted, updateDevicePrefs],
  );

  const handleToggleMute = useCallback(() => {
    const nextMuted = !muted;
    engineToggleMute();
    updateDevicePrefs({ muted: nextMuted });
  }, [engineToggleMute, muted, updateDevicePrefs]);

  const handleToggleAudioOnly = useCallback(() => {
    const nextAudioOnly = !devicePrefs.audioOnlyMode;
    updateDevicePrefs({ audioOnlyMode: nextAudioOnly });
    engineSetVideoEnabled(!nextAudioOnly);
  }, [devicePrefs.audioOnlyMode, engineSetVideoEnabled, updateDevicePrefs]);

  const handleStepSpeed = useCallback(
    (delta: number) => {
      const next = Math.max(
        0.5,
        Math.min(2.0, Math.round((playbackRateRef.current + delta) * 10) / 10),
      );
      setSpeed(next);
    },
    [setSpeed],
  );

  const handleSetTempSpeed = useCallback(
    (speed: number | null) => {
      if (speed !== null) {
        if (savedRateBeforeLongPressRef.current === null) {
          savedRateBeforeLongPressRef.current = playbackRateRef.current;
        }
        setSpeed(speed);
      } else if (savedRateBeforeLongPressRef.current !== null) {
        const restore = savedRateBeforeLongPressRef.current;
        savedRateBeforeLongPressRef.current = null;
        setSpeed(restore);
      }
    },
    [setSpeed],
  );

  const handleUpdateSubOffsetMs = useCallback(
    (nextOffsetMs: number) => {
      const rounded = Math.round(nextOffsetMs);
      subOffsetMsRef.current = rounded;
      setSubOffsetMs(rounded);
      persistProgress(
        currentTime,
        duration,
        playbackRate,
        rounded,
        undefined,
        secondarySubOffsetMsRef.current,
      );
    },
    [currentTime, duration, persistProgress, playbackRate],
  );

  const handleUpdateSecondarySubOffsetMs = useCallback(
    (nextOffsetMs: number) => {
      const rounded = Math.round(nextOffsetMs);
      secondarySubOffsetMsRef.current = rounded;
      setSecondarySubOffsetMs(rounded);
      persistProgress(
        currentTime,
        duration,
        playbackRate,
        subOffsetMsRef.current,
        undefined,
        rounded,
      );
    },
    [currentTime, duration, persistProgress, playbackRate],
  );

  const handleAlignToCue = useCallback(
    (direction: "prev" | "next") => {
      if (cues.length === 0) return;
      const adjT = currentTime + subOffsetMsRef.current / 1000;
      const targetCue =
        direction === "prev"
          ? [...cues].reverse().find((c) => c.startSeconds <= adjT - 0.05) ?? cues[0]
          : cues.find((c) => c.startSeconds > adjT + 0.05) ?? cues[cues.length - 1];
      if (!targetCue) return;
      // Active cues match when `currentTime + subOffsetMs / 1000 >= cue.startSeconds`.
      const nextOffset = Math.round((targetCue.startSeconds - currentTime) * 1000);
      handleUpdateSubOffsetMs(nextOffset);
    },
    [cues, currentTime, handleUpdateSubOffsetMs],
  );

  const openJimakuSearch = useCallback(
    (slot: SubtitleSlot = "primary") => {
      setJimakuDefaultSlot(slot);
      setShowJimakuSearch(true);
      const { shouldPause } = holdSetRef.current.acquire("subtitle_search", {
        isPlaying: isPlayingRef.current,
        isAtNaturalEnd: eofReachedRef.current,
      });
      if (shouldPause) {
        enginePause();
      }
    },
    [enginePause],
  );

  const closeJimakuSearch = useCallback(() => {
    setShowJimakuSearch(false);
    const { shouldResume } = holdSetRef.current.release("subtitle_search", {
      isAtNaturalEnd: eofReachedRef.current,
    });
    if (shouldResume && !eofReachedRef.current) {
      enginePlay();
    }
  }, [enginePlay]);

  const activeAudioStreamIndex = useMemo(() => {
    if (selectedAudioTrackId == null) return 0;
    const idx = audioTracks.findIndex((t) => t.id === selectedAudioTrackId);
    return idx >= 0 ? idx : 0;
  }, [audioTracks, selectedAudioTrackId]);

  const openLookup = useCallback(
    (query: string, sentence: string, cueIndex?: number | null) => {
      const trimmed = query.trim();
      if (!trimmed) return;
      if (portablePrefsRef.current.autoPauseOnLookup) {
        const { shouldPause } = holdSetRef.current.acquire("lookup", {
          isPlaying: isPlayingRef.current,
          isAtNaturalEnd: eofReachedRef.current,
        });
        if (shouldPause) {
          enginePause();
        }
      }
      const mode = miningSettings.screenshotMode;
      setLookupContext({
        query: trimmed,
        sentence,
        cueIndex: cueIndex ?? activeCue?.index ?? null,
        startNudgeMs: 0,
        endNudgeMs: 0,
        screenshotMode: mode,
        screenshotDataUrl: null,
        screenshotFilename: null,
        audioDataUrl: null,
        audioFilename: null,
        capturingAudio: false,
        capturingAvif: false,
        mediaNote: null,
      });
      void captureFrame().then((screenshot) => {
        if (!screenshot) return;
        setLookupContext((prev) =>
          prev && prev.query === trimmed && prev.sentence === sentence
            ? {
                ...prev,
                screenshotDataUrl: screenshot,
                screenshotFilename: `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.webp`,
              }
            : prev,
        );
      });
    },
    [
      activeCue?.index,
      captureFrame,
      enginePause,
      miningSettings.screenshotMode,
      unit.uid,
    ],
  );

  const resolvedLookupTiming = useMemo(() => {
    if (!lookupContext) return null;
    return resolveCueTiming({
      cues,
      selectedRange:
        lookupContext.cueIndex != null ? null : selectedRange,
      activeCueIndex: lookupContext.cueIndex ?? activeCue?.index ?? null,
      subOffsetMs,
      audioPadStartMs: miningSettings.audioPadStartMs,
      audioPadEndMs: miningSettings.audioPadEndMs,
      liveSubStartSec: liveSubStart,
      liveSubEndSec: liveSubEnd,
      currentTimeSec: currentTime,
      durationSec: duration,
      startNudgeMs: lookupContext.startNudgeMs,
      endNudgeMs: lookupContext.endNudgeMs,
    });
  }, [
    activeCue?.index,
    cues,
    currentTime,
    duration,
    liveSubEnd,
    liveSubStart,
    lookupContext,
    miningSettings.audioPadEndMs,
    miningSettings.audioPadStartMs,
    selectedRange,
    subOffsetMs,
  ]);

  const handleExtractLookupAudio = useCallback(async () => {
    if (!lookupContext || !resolvedLookupTiming) return;
    const targetQuery = lookupContext.query;
    const targetSentence = lookupContext.sentence;
    setLookupContext((prev) =>
      prev && prev.query === targetQuery && prev.sentence === targetSentence
        ? { ...prev, capturingAudio: true, mediaNote: null }
        : prev,
    );
    try {
      const media = await services.extractCueAudio({
        unitUid: unit.uid,
        startSeconds: resolvedLookupTiming.startSeconds,
        endSeconds: resolvedLookupTiming.endSeconds,
        audioStreamIndex: activeAudioStreamIndex,
        format: miningSettings.audioFormat,
      });
      setLookupContext((prev) =>
        prev && prev.query === targetQuery && prev.sentence === targetSentence
          ? {
              ...prev,
              capturingAudio: false,
              audioDataUrl: media.dataUrl,
              audioFilename: `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.${media.ext}`,
              mediaNote: `Audio sliced (${media.ext.toUpperCase()})`,
            }
          : prev,
      );
    } catch (err) {
      setLookupContext((prev) =>
        prev && prev.query === targetQuery && prev.sentence === targetSentence
          ? {
              ...prev,
              capturingAudio: false,
              mediaNote: err instanceof Error ? err.message : String(err),
            }
          : prev,
      );
    }
  }, [
    activeAudioStreamIndex,
    lookupContext,
    miningSettings.audioFormat,
    resolvedLookupTiming,
    services,
    unit.uid,
  ]);

  const handleSetLookupScreenshotMode = useCallback(
    async (mode: ScreenshotMode) => {
      if (!lookupContext) return;
      const targetQuery = lookupContext.query;
      const targetSentence = lookupContext.sentence;
      setLookupContext((prev) =>
        prev && prev.query === targetQuery && prev.sentence === targetSentence
          ? {
              ...prev,
              screenshotMode: mode,
              capturingAvif: mode === "animated_avif",
              mediaNote: null,
            }
          : prev,
      );
      if (mode === "webp") {
        const frame = await captureFrame();
        setLookupContext((prev) =>
          prev && prev.query === targetQuery && prev.sentence === targetSentence
            ? {
                ...prev,
                screenshotDataUrl: frame ?? prev.screenshotDataUrl,
                screenshotFilename: frame
                  ? `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.webp`
                  : prev.screenshotFilename,
              }
            : prev,
        );
        return;
      }
      if (!resolvedLookupTiming) return;
      try {
        const avif = await services.captureCueAvif({
          unitUid: unit.uid,
          startSeconds: resolvedLookupTiming.startSeconds,
          endSeconds: resolvedLookupTiming.endSeconds,
        });
        setLookupContext((prev) =>
          prev && prev.query === targetQuery && prev.sentence === targetSentence
            ? {
                ...prev,
                capturingAvif: false,
                screenshotDataUrl: avif.dataUrl,
                screenshotFilename: `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.${avif.ext}`,
                mediaNote:
                  avif.ext === "avif"
                    ? "Animated AVIF ready"
                    : "Fell back to static WebP",
              }
            : prev,
        );
      } catch {
        const fallback = await captureFrame();
        setLookupContext((prev) =>
          prev && prev.query === targetQuery && prev.sentence === targetSentence
            ? {
                ...prev,
                screenshotMode: "webp",
                capturingAvif: false,
                screenshotDataUrl: fallback ?? prev.screenshotDataUrl,
                screenshotFilename: fallback
                  ? `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.webp`
                  : prev.screenshotFilename,
                mediaNote: "AVIF unavailable — fell back to WebP",
              }
            : prev,
        );
      }
    },
    [captureFrame, lookupContext, resolvedLookupTiming, services, unit.uid],
  );

  const closeLookup = useCallback(() => {
    setLookupContext(null);
    const { shouldResume } = holdSetRef.current.release("lookup", {
      isAtNaturalEnd: eofReachedRef.current,
    });
    if (shouldResume && !eofReachedRef.current) {
      enginePlay();
    }
  }, [enginePlay]);

  const handleSubtitleMouseMove = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (!displayedSubText) return;
      const enabled = dictConfig ? dictConfig.enabled : true;
      if (!enabled) return;
      const triggerMode = dictConfig?.triggerMode ?? "shift_hover";
      if (!matchesDictionaryHoverTrigger(triggerMode, e)) return;
      const now = Date.now();
      if (now - lastHoverScanRef.current.at < 140) return;

      const scanLength = dictConfig?.scanLength ?? 16;
      const scanned = extractTextAtPoint(
        e.clientX,
        e.clientY,
        scanLength,
        subOverlayRef.current,
      );
      const query = scanned?.text || displayedSubText.slice(0, scanLength);
      if (!query || lastHoverScanRef.current.key === query) return;
      lastHoverScanRef.current = { key: query, at: now };
      openLookup(query, displayedSubText);
    },
    [dictConfig, displayedSubText, openLookup],
  );

  const handleSubtitleMouseUp = useCallback(() => {
    if (!displayedSubText) return;
    const sel = window.getSelection()?.toString().trim();
    if (sel) {
      openLookup(sel, displayedSubText);
    }
  }, [displayedSubText, openLookup]);

  const handleSubtitleClick = useCallback(() => {
    if (!displayedSubText) return;
    const sel = window.getSelection()?.toString().trim();
    if (sel) return;
    const enabled = dictConfig ? dictConfig.enabled : true;
    if (!enabled) return;
    const scanLength = dictConfig?.scanLength ?? 16;
    openLookup(displayedSubText.slice(0, scanLength), displayedSubText);
  }, [dictConfig, displayedSubText, openLookup]);

  const handleJumpPrevCue = useCallback(() => {
    if (cues.length === 0) {
      seekTo(Math.max(0, currentTime - 5));
      return;
    }
    const t = currentTime + subOffsetMs / 1000;
    const prev = [...cues].reverse().find((c) => c.startSeconds < t - 0.6);
    seekTo(prev ? Math.max(0, prev.startSeconds - subOffsetMs / 1000) : 0);
  }, [cues, currentTime, seekTo, subOffsetMs]);

  const handleJumpNextCue = useCallback(() => {
    if (cues.length === 0) {
      seekTo(currentTime + 5);
      return;
    }
    const t = currentTime + subOffsetMs / 1000;
    const next = cues.find((c) => c.startSeconds > t + 0.15);
    if (next) seekTo(Math.max(0, next.startSeconds - subOffsetMs / 1000 + 0.02));
  }, [cues, currentTime, seekTo, subOffsetMs]);

  const handleReplayCue = useCallback(() => {
    replayPauseCueIdxRef.current = null;
    if (activeCue) {
      seekTo(Math.max(0, activeCue.startSeconds - subOffsetMs / 1000 + 0.02));
    } else {
      seekTo(Math.max(0, currentTime - 3));
    }
  }, [activeCue, currentTime, seekTo, subOffsetMs]);

  const handleReplayAndPauseCue = useCallback(() => {
    const t = currentTime + subOffsetMs / 1000;
    const target =
      activeCue ??
      [...cues].reverse().find((c) => c.startSeconds <= t) ??
      cues[0] ??
      null;
    if (!target) {
      handleReplayCue();
      return;
    }
    replayPauseCueIdxRef.current = target.index;
    seekTo(Math.max(0, target.startSeconds - subOffsetMs / 1000 + 0.02));
    enginePlay();
  }, [activeCue, cues, currentTime, enginePlay, handleReplayCue, seekTo, subOffsetMs]);

  const handleToggleAbLoop = useCallback(() => {
    if (abLoop) {
      abLoopRef.current = null;
      setAbLoop(null);
      return;
    }
    const target = activeCue ?? (cues.length > 0 ? cues[0] : null);
    if (target) {
      const offsetSec = subOffsetMs / 1000;
      const start = Math.max(0, target.startSeconds - offsetSec);
      const end = Math.max(start + 0.1, target.endSeconds - offsetSec);
      const next = { start, end, remaining: null };
      abLoopRef.current = next;
      setAbLoop(next);
    }
  }, [abLoop, activeCue, cues, subOffsetMs]);

  const handleStartFiniteCueLoop = useCallback(
    (count: number) => {
      const t = currentTime + subOffsetMs / 1000;
      const target =
        activeCue ??
        [...cues].reverse().find((c) => c.startSeconds <= t) ??
        cues[0] ??
        null;
      if (!target) return;
      const offsetSec = subOffsetMs / 1000;
      const start = Math.max(0, target.startSeconds - offsetSec);
      const end = Math.max(start + 0.1, target.endSeconds - offsetSec);
      const next = { start, end, remaining: Math.max(1, count) };
      abLoopRef.current = next;
      setAbLoop(next);
    },
    [activeCue, cues, currentTime, subOffsetMs],
  );

  const handleUpdateLastCard = useCallback(
    async (explicitSentence?: string) => {
      if (updatingLastCard) return;
      setUpdatingLastCard(true);
      setLastCardToast(null);
      try {
        const timing = resolveCueTiming({
          cues,
          selectedRange,
          activeCueIndex: activeCue?.index ?? null,
          subOffsetMs,
          audioPadStartMs: miningSettings.audioPadStartMs,
          audioPadEndMs: miningSettings.audioPadEndMs,
          liveSubStartSec: liveSubStart,
          liveSubEndSec: liveSubEnd,
          currentTimeSec: currentTime,
          durationSec: duration,
        });

        let sentence = explicitSentence?.trim() || "";
        if (!sentence && selectedRange) {
          const lo = Math.min(selectedRange.startIdx, selectedRange.endIdx);
          const hi = Math.max(selectedRange.startIdx, selectedRange.endIdx);
          sentence = cues
            .filter((c) => c.index >= lo && c.index <= hi)
            .map((c) => c.text)
            .join(" ");
        }
        if (!sentence) {
          sentence = displayedSubText ?? "";
        }

        let screenshotDataUrl: string | null = null;
        let screenshotFilename: string | null = null;
        if (miningSettings.screenshotMode === "animated_avif") {
          try {
            const avif = await services.captureCueAvif({
              unitUid: unit.uid,
              startSeconds: timing.startSeconds,
              endSeconds: timing.endSeconds,
            });
            screenshotDataUrl = avif.dataUrl;
            screenshotFilename = `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.${avif.ext}`;
          } catch {
            screenshotDataUrl = await captureFrame();
            if (screenshotDataUrl) {
              screenshotFilename = `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.webp`;
            }
          }
        } else {
          screenshotDataUrl = await captureFrame();
          if (screenshotDataUrl) {
            screenshotFilename = `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.webp`;
          }
        }

        let audioDataUrl: string | null = null;
        let audioFilename: string | null = null;
        try {
          const audio = await services.extractCueAudio({
            unitUid: unit.uid,
            startSeconds: timing.startSeconds,
            endSeconds: timing.endSeconds,
            audioStreamIndex: activeAudioStreamIndex,
            format: miningSettings.audioFormat,
          });
          audioDataUrl = audio.dataUrl;
          audioFilename = `kyaru_${unit.uid.slice(0, 8)}_${Date.now()}.${audio.ext}`;
        } catch {
          // Audio slicing is best-effort (e.g., if ffmpeg is unavailable or streaming torrent).
        }

        const res = await services.updateLastAnkiCard({
          sentence: sentence || null,
          screenshotDataUrl,
          screenshotFilename,
          audioDataUrl,
          audioFilename,
          overwrite: miningSettings.updateLastCardOverwrite,
          workUid,
          unitUid: unit.uid,
          sourceTitle: `${workTitle} ${unit.numberLabel}`.trim(),
          pictureField: miningSettings.pictureField,
          sentenceAudioField: miningSettings.sentenceAudioField,
          sentenceField: miningSettings.sentenceField,
        });

        const parts: string[] = [`Updated card "${res.headword}"`];
        if (res.hasScreenshot) parts.push("media");
        if (res.hasAudio) parts.push("audio");
        setLastCardToast({
          message: parts.join(" + "),
          ankiNoteId: res.ankiNoteId,
        });
      } catch (err) {
        setLastCardToast({
          message: err instanceof Error ? err.message : String(err),
          error: true,
        });
      } finally {
        setUpdatingLastCard(false);
      }
    },
    [
      activeAudioStreamIndex,
      activeCue?.index,
      captureFrame,
      cues,
      currentTime,
      displayedSubText,
      duration,
      liveSubEnd,
      liveSubStart,
      miningSettings,
      selectedRange,
      services,
      subOffsetMs,
      unit.numberLabel,
      unit.uid,
      updatingLastCard,
      workTitle,
      workUid,
    ],
  );

  const handleSaveMiningSettings = useCallback(async () => {
    setSavingMiningSettings(true);
    try {
      const saved = await services.updateWatchMiningSettings(miningSettings);
      setMiningSettings(saved);
      setLastCardToast({ message: "Mining settings saved" });
    } catch (err) {
      setLastCardToast({
        message: err instanceof Error ? err.message : String(err),
        error: true,
      });
    } finally {
      setSavingMiningSettings(false);
    }
  }, [miningSettings, services]);

  const handleBrowseLastCardInAnki = useCallback(
    async (noteId: number) => {
      try {
        await services.browseAnkiNote(noteId);
      } catch {
        // Best-effort browser open
      }
    },
    [services],
  );

  const activeMpvPlugins = useMemo(
    () =>
      mpvPlugins?.config.enabled
        ? mpvPlugins.plugins.filter((p) => p.installed && p.enabled)
        : [],
    [mpvPlugins],
  );
  const videoclipActive = useMemo(
    () => activeMpvPlugins.some((p) => p.id === "videoclip"),
    [activeMpvPlugins],
  );
  const sponsorblockActive = useMemo(
    () => activeMpvPlugins.some((p) => p.id === "sponsorblock"),
    [activeMpvPlugins],
  );

  // Live refresh MPV plugins when Settings panel updates config or plugins
  useEffect(() => {
    let active = true;
    const onPluginsChanged = () => {
      void services
        .getMpvPluginsOverview()
        .then((overview) => {
          if (active) setMpvPlugins(overview);
        })
        .catch(() => {});
    };
    window.addEventListener("kyaru:mpv-plugins-changed", onPluginsChanged);
    return () => {
      active = false;
      window.removeEventListener("kyaru:mpv-plugins-changed", onPluginsChanged);
    };
  }, [services]);

  const TOP_OSC_ZONE_PX = 72;
  const BOTTOM_OSC_ZONE_PX = 136;

  const scheduleOscHide = useCallback(() => {
    oscActiveRef.current = true;
    setOscActive(true);
    if (oscHideTimerRef.current !== null) {
      window.clearTimeout(oscHideTimerRef.current);
      oscHideTimerRef.current = null;
    }
    oscHideTimerRef.current = window.setTimeout(() => {
      oscActiveRef.current = false;
      setOscActive(false);
      oscHideTimerRef.current = null;
    }, 1500);
  }, []);

  const scheduleCursorHide = useCallback(() => {
    setCursorActive(true);
    if (cursorHideTimerRef.current !== null) {
      window.clearTimeout(cursorHideTimerRef.current);
      cursorHideTimerRef.current = null;
    }
    cursorHideTimerRef.current = window.setTimeout(() => {
      setCursorActive(false);
      cursorHideTimerRef.current = null;
    }, 1500);
  }, []);

  // Wire mobile touch gestures (strictly ignores desktop mouse & [data-subtitle-overlay]/[data-player-osc])
  const { handlers: touchHandlers, feedback: touchFeedback } = useTouchGestures({
    enabled: devicePrefs.touchGesturesEnabled,
    doubleTapAction: devicePrefs.touchDoubleTapAction,
    longPressSpeed: devicePrefs.touchLongPressSpeed,
    currentTime,
    duration,
    volume,
    brightness,
    playbackRate,
    onSeekTo: seekTo,
    onStepCue: (dir) => {
      if (dir < 0) handleJumpPrevCue();
      else handleJumpNextCue();
    },
    onSetVolume: handleSetVolume,
    onSetBrightness: (b) => setBrightness(Math.max(0.3, Math.min(1.5, b))),
    onSetTempSpeed: handleSetTempSpeed,
    onSingleTapStage: () => {
      if (isFullscreenRef.current) {
        if (oscActiveRef.current) {
          oscActiveRef.current = false;
          setOscActive(false);
        } else {
          scheduleOscHide();
        }
      } else {
        togglePlayPause();
      }
    },
  });

  const handleMediaSessionPlay = useCallback(() => {
    holdSetRef.current.markManualToggle();
    if (holdSetRef.current.has("cue_end_pause")) {
      holdSetRef.current.release("cue_end_pause", {
        isAtNaturalEnd: eofReachedRef.current,
      });
    }
    setUpNextCountdown(null);
    enginePlay();
  }, [enginePlay]);

  const handleMediaSessionPause = useCallback(() => {
    holdSetRef.current.markManualToggle();
    enginePause();
  }, [enginePause]);

  // Wire OS MediaSession (lockscreen / Bluetooth / headset controls)
  useMediaSession({
    title: unit.numberLabel ? `${unit.numberLabel} · ${unit.title}` : unit.title,
    artist: workTitle,
    artworkUrl: coverArtworkUrl,
    isPlaying,
    currentTime,
    duration,
    playbackRate,
    onPlay: handleMediaSessionPlay,
    onPause: handleMediaSessionPause,
    onSeekTo: seekTo,
    onStepBackward: handleJumpPrevCue,
    onStepForward: handleJumpNextCue,
    onPrevEpisode:
      prevUnit && onSelectUnit ? () => onSelectUnit(prevUnit.uid) : undefined,
    onNextEpisode:
      nextUnit && onSelectUnit ? () => onSelectUnit(nextUnit.uid) : undefined,
  });

  const handlePlayerActivity = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (!isFullscreenRef.current) return;
      if (Date.now() - fullscreenEnteredAtRef.current < 300) return;
      scheduleCursorHide();
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.height <= 0) return;
      const y = e.clientY - rect.top;
      const inEdgeZone =
        y <= TOP_OSC_ZONE_PX || y >= rect.height - BOTTOM_OSC_ZONE_PX;
      if (inEdgeZone) {
        scheduleOscHide();
      } else if (oscActiveRef.current && !hoveringOscRef.current) {
        if (oscHideTimerRef.current !== null) {
          window.clearTimeout(oscHideTimerRef.current);
          oscHideTimerRef.current = null;
        }
        oscActiveRef.current = false;
        setOscActive(false);
      }
    },
    [scheduleCursorHide, scheduleOscHide],
  );

  const dismissFullscreenChromeForPlugin = useCallback(() => {
    if (!isFullscreenRef.current) return;
    if (oscHideTimerRef.current !== null) {
      window.clearTimeout(oscHideTimerRef.current);
      oscHideTimerRef.current = null;
    }
    hoveringOscRef.current = false;
    oscActiveRef.current = false;
    setShowMpvPluginsBar(false);
    setHoveringOsc(false);
    setOscActive(false);
  }, []);

  const applyFullscreenUiState = useCallback((next: boolean) => {
    isFullscreenRef.current = next;
    setIsFullscreen(next);
    if (oscHideTimerRef.current !== null) {
      window.clearTimeout(oscHideTimerRef.current);
      oscHideTimerRef.current = null;
    }
    if (cursorHideTimerRef.current !== null) {
      window.clearTimeout(cursorHideTimerRef.current);
      cursorHideTimerRef.current = null;
    }
    if (next) {
      fullscreenEnteredAtRef.current = Date.now();
      if (sidebarBeforeFullscreenRef.current === null) {
        sidebarBeforeFullscreenRef.current = showSidebarRef.current;
      }
      hoveringOscRef.current = false;
      oscActiveRef.current = false;
      setShowSidebar(false);
      setShowMpvPluginsBar(false);
      setShowSubSettings(false);
      setHoveringOsc(false);
      setOscActive(false);
      setCursorActive(false);
    } else {
      usesViewportFallbackFsRef.current = false;
      hoveringOscRef.current = false;
      oscActiveRef.current = true;
      setOscActive(true);
      setHoveringOsc(false);
      setCursorActive(true);
      if (sidebarBeforeFullscreenRef.current !== null) {
        setShowSidebar(sidebarBeforeFullscreenRef.current);
        sidebarBeforeFullscreenRef.current = null;
      }
    }
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event("resize"));
    });
  }, []);

  const setFullscreen = useCallback(
    async (next: boolean) => {
      lastManualFsToggleAtRef.current = Date.now();
      try {
        const applied = await services.setWindowFullscreen(next);
        if (
          applied &&
          backend !== "libmpv" &&
          typeof document !== "undefined" &&
          !document.fullscreenElement
        ) {
          usesViewportFallbackFsRef.current = true;
        } else {
          usesViewportFallbackFsRef.current = false;
        }
        applyFullscreenUiState(applied);
      } catch {
        usesViewportFallbackFsRef.current = next && backend !== "libmpv";
        applyFullscreenUiState(next);
      }
    },
    [applyFullscreenUiState, backend, services],
  );

  const toggleFullscreen = useCallback(async () => {
    await setFullscreen(!isFullscreenRef.current);
  }, [setFullscreen]);

  const handleStageMouseClick = useCallback(() => {
    if (Date.now() - lastTouchAtRef.current < 550) return;
    togglePlayPause();
  }, [togglePlayPause]);

  const handleStageMouseDoubleClick = useCallback(() => {
    if (Date.now() - lastTouchAtRef.current < 550) return;
    void toggleFullscreen();
  }, [toggleFullscreen]);

  // Sync with external OS/compositor (e.g. Hyprland Super+F) and browser fullscreen changes
  useEffect(() => {
    let active = true;
    let resizeTimer: number | null = null;

    const syncWindowFullscreen = async () => {
      if (Date.now() - lastManualFsToggleAtRef.current < 400) return;
      try {
        const osFs = await services.isWindowFullscreen();
        if (!active) return;
        if (osFs && !isFullscreenRef.current) {
          usesViewportFallbackFsRef.current = false;
          applyFullscreenUiState(true);
        } else if (
          !osFs &&
          isFullscreenRef.current &&
          !usesViewportFallbackFsRef.current
        ) {
          applyFullscreenUiState(false);
        }
      } catch {
        // Ignore probe failures
      }
    };

    void syncWindowFullscreen();

    const onResize = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        void syncWindowFullscreen();
      }, 80);
    };

    const onFullscreenChange = () => {
      if (typeof document === "undefined") return;
      const domFs = Boolean(document.fullscreenElement);
      if (domFs && !isFullscreenRef.current) {
        usesViewportFallbackFsRef.current = false;
        applyFullscreenUiState(true);
      } else if (
        !domFs &&
        isFullscreenRef.current &&
        backend !== "libmpv" &&
        !usesViewportFallbackFsRef.current
      ) {
        applyFullscreenUiState(false);
      }
    };

    window.addEventListener("resize", onResize);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      active = false;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [applyFullscreenUiState, backend, services]);

  // Exit window fullscreen cleanly if VideoPlayer unmounts while fullscreen
  useEffect(() => {
    return () => {
      if (oscHideTimerRef.current !== null) {
        window.clearTimeout(oscHideTimerRef.current);
        oscHideTimerRef.current = null;
      }
      if (cursorHideTimerRef.current !== null) {
        window.clearTimeout(cursorHideTimerRef.current);
        cursorHideTimerRef.current = null;
      }
      if (isFullscreenRef.current) {
        void services.setWindowFullscreen(false).catch(() => {});
      }
    };
  }, [services]);

  // When an MPV script opens a forced OSD menu in fullscreen (e.g., pressing 'c' for Videoclip),
  // hide Kyaru's top/bottom chrome immediately so it does not cover the plugin OSD.
  const hadForcedScriptKeysRef = useRef(forcedScriptKeys.length > 0);
  useEffect(() => {
    const hasForced = forcedScriptKeys.length > 0;
    const transitionedToActive = hasForced && !hadForcedScriptKeysRef.current;
    hadForcedScriptKeysRef.current = hasForced;
    if (transitionedToActive && isFullscreenRef.current) {
      dismissFullscreenChromeForPlugin();
    }
  }, [dismissFullscreenChromeForPlugin, forcedScriptKeys]);

  const keepOscVisible =
    !isFullscreen ||
    hoveringOsc ||
    Boolean(lookupContext) ||
    showSubSettings ||
    showJimakuSearch ||
    Boolean(subError) ||
    Boolean(lastCardToast) ||
    upNextCountdown !== null;
  const oscVisible = keepOscVisible || oscActive;

  // Keyboard shortcuts (+ forced & unbound key forwarding to libmpv plugins)
  useEffect(() => {
    const canForwardToMpv =
      backend === "libmpv" &&
      Boolean(mpvPlugins?.config.enabled) &&
      Boolean(mpvPlugins?.config.forwardUnboundKeys) &&
      activeMpvPlugins.length > 0;

    const onKeyDown = (e: KeyboardEvent) => {
      if (showJimakuSearch) return;
      if (isTextEntryElement(e.target)) return;

      // Active forced script bindings (e.g., interactive OSD menus like Videoclip's r/p/s/e/ESC)
      // take priority over Kyaru's own shortcuts while active.
      if (canForwardToMpv && forcedScriptKeys.length > 0) {
        const mpvKey = keyboardEventToMpvKey(e);
        if (mpvKey && forcedScriptKeys.includes(mpvKey)) {
          e.preventDefault();
          sendKeypress(mpvKey);
          return;
        }
      }

      const lower = e.key.toLowerCase();
      const noMods = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
      if (e.key === " " && noMods) {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === "ArrowLeft" && noMods) {
        e.preventDefault();
        handleJumpPrevCue();
      } else if (e.key === "ArrowRight" && noMods) {
        e.preventDefault();
        handleJumpNextCue();
      } else if (lower === "r" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleReplayAndPauseCue();
      } else if (lower === "r" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleReplayCue();
      } else if (lower === "l" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleStartFiniteCueLoop(3);
      } else if (lower === "l" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleToggleAbLoop();
      } else if (lower === "b" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        updatePortablePrefs({
          secondaryObscure: nextObscureMode(portablePrefsRef.current.secondaryObscure),
        });
      } else if (lower === "b" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        updatePortablePrefs({
          primaryObscure: nextObscureMode(portablePrefsRef.current.primaryObscure),
        });
      } else if (
        lower === "p" &&
        !e.altKey &&
        !e.metaKey &&
        ((e.ctrlKey && e.shiftKey) || (!e.ctrlKey && !e.shiftKey))
      ) {
        e.preventDefault();
        updatePortablePrefs({
          autoPauseAtCueEnd: !portablePrefsRef.current.autoPauseAtCueEnd,
        });
      } else if (lower === "m" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        void handleUpdateLastCard();
      } else if (lower === "m" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleToggleMute();
      } else if (e.key === "[" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleStepSpeed(-0.1);
      } else if (e.key === "]" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        handleStepSpeed(0.1);
      } else if (
        (lower === "f" || e.key === "F11") &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey
      ) {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === "Escape" && lookupContext) {
        e.preventDefault();
        closeLookup();
      } else if (e.key === "Escape" && isFullscreenRef.current) {
        e.preventDefault();
        void setFullscreen(false);
      } else if (e.key === "Escape" && upNextCountdown !== null) {
        e.preventDefault();
        setUpNextCountdown(null);
      } else if (canForwardToMpv) {
        const mpvKey = keyboardEventToMpvKey(e);
        if (mpvKey) {
          e.preventDefault();
          sendKeypress(mpvKey);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeMpvPlugins.length,
    backend,
    closeLookup,
    forcedScriptKeys,
    handleJumpNextCue,
    handleJumpPrevCue,
    handleReplayAndPauseCue,
    handleReplayCue,
    handleStartFiniteCueLoop,
    handleStepSpeed,
    handleToggleAbLoop,
    handleToggleMute,
    handleUpdateLastCard,
    lookupContext,
    mpvPlugins,
    sendKeypress,
    setFullscreen,
    showJimakuSearch,
    toggleFullscreen,
    togglePlayPause,
    upNextCountdown,
    updatePortablePrefs,
  ]);

  const handleUploadSubtitleFile = async (file: File | null) => {
    if (!file) return;
    userChoseSubRef.current = true;
    setUploadingSub(true);
    setSubError(null);
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const track = await services.attachUnitSubtitleBytes(
        unit.uid,
        file.name,
        bytes,
      );
      setSubTrack(track);
      setNativeSubtitleTrack(null);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingSub(false);
    }
  };

  const handleUploadSecondarySubtitleFile = async (file: File | null) => {
    if (!file) return;
    setUploadingSecondarySub(true);
    setSubError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const track = await services.attachUnitSecondarySubtitle(
        unit.uid,
        file.name,
        bytes,
      );
      setSecondarySubTrack(track);
      setSelectedSecondaryEmbeddedId("");
    } catch (err) {
      setSubError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingSecondarySub(false);
    }
  };

  const handleSelectSecondaryEmbeddedTrack = async (value: string) => {
    setSelectedSecondaryEmbeddedId(value);
    if (!value) return;
    const trackId = Number(value);
    if (!Number.isFinite(trackId)) return;
    const embeddedIndex = embeddedSubtitleTracks.findIndex(
      (t) => t.id === trackId,
    );
    if (embeddedIndex < 0) return;
    setExtractingSecondaryTrackId(trackId);
    setSubError(null);
    try {
      const extracted = await services.extractEmbeddedUnitSubtitle(
        unit.uid,
        embeddedIndex,
      );
      setSecondarySubTrack(extracted);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtractingSecondaryTrackId(null);
    }
  };

  const handleClearSecondarySubtitles = async () => {
    setSubError(null);
    try {
      await services.clearUnitSecondarySubtitles(unit.uid);
      setSecondarySubTrack(null);
      setSelectedSecondaryEmbeddedId("");
      secondarySubOffsetMsRef.current = 0;
      setSecondarySubOffsetMs(0);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchServerSubtitleTrack = async (trackId: string) => {
    userChoseSubRef.current = true;
    setSubError(null);
    setFetchingServerTrackId(trackId);
    try {
      const fetched = await services.fetchMediaServerSubtitle({
        unitUid: unit.uid,
        trackId,
      });
      setSubTrack(fetched);
      setNativeSubtitleTrack(null);
      setSelectedServerTrackId(trackId);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingServerTrackId(null);
    }
  };

  const handleSelectSubtitleOption = async (value: string) => {
    userChoseSubRef.current = true;
    setSubError(null);
    if (value === "none") {
      setNativeSubtitleTrack(null);
      setSubTrack(null);
      setSelectedServerTrackId(null);
      return;
    }
    if (value === "external") {
      setNativeSubtitleTrack(null);
      setSelectedServerTrackId(null);
      const ext = await services.getUnitSubtitles(unit.uid).catch(() => null);
      if (ext) setSubTrack(ext);
      return;
    }
    if (value.startsWith("server:")) {
      const trackId = value.slice("server:".length);
      const trackInfo = mediaServerCtx?.subtitleTracks.find(
        (t) => t.trackId === trackId,
      );
      if (trackInfo && !trackInfo.downloadable) {
        setSubError(
          "This server subtitle track cannot be downloaded as text. Attach an external .srt/.ass file or pick a text track.",
        );
        return;
      }
      await handleFetchServerSubtitleTrack(trackId);
      return;
    }
    if (value.startsWith("embedded:")) {
      setSelectedServerTrackId(null);
      const trackId = Number(value.slice("embedded:".length));
      if (!Number.isFinite(trackId)) return;
      const embeddedIndex = embeddedSubtitleTracks.findIndex(
        (t) => t.id === trackId,
      );
      const trackInfo =
        embeddedIndex >= 0 ? embeddedSubtitleTracks[embeddedIndex] : undefined;
      setNativeSubtitleTrack(trackId);
      if (trackInfo?.isBitmap) {
        setSubError(
          "Selected embedded track is bitmap (PGS/VobSub) — text lookup unavailable.",
        );
        return;
      }
      if (isTorrentStream || isMediaServerUnit) {
        // Streaming torrent/media server: defer full MKV demux, use live mpv `sub-text`.
        return;
      }
      setExtractingTrackId(trackId);
      try {
        const extracted = await services.extractEmbeddedUnitSubtitle(
          unit.uid,
          embeddedIndex >= 0 ? embeddedIndex : Math.max(0, trackId - 1),
        );
        setSubTrack(extracted);
      } catch (err) {
        setSubError(err instanceof Error ? err.message : String(err));
      } finally {
        setExtractingTrackId(null);
      }
    }
  };

  const handleCueRowClick = (
    cue: SubtitleCue,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => {
    if (event.shiftKey && lastClickedCueRef.current !== null) {
      setSelectedRange({
        startIdx: Math.min(lastClickedCueRef.current, cue.index),
        endIdx: Math.max(lastClickedCueRef.current, cue.index),
      });
      return;
    }
    lastClickedCueRef.current = cue.index;
    setSelectedRange(null);
    seekTo(Math.max(0, cue.startSeconds - subOffsetMs / 1000 + 0.02));
  };

  const handleTokenClick = (
    cue: SubtitleCue,
    token: SubtitleTokenAnnotation,
  ) => {
    openLookup(token.headword || token.surface, cue.text, cue.index);
  };

  const handleLoopSelectedCues = () => {
    if (!selectedRange) return;
    const lo = Math.min(selectedRange.startIdx, selectedRange.endIdx);
    const hi = Math.max(selectedRange.startIdx, selectedRange.endIdx);
    const first = cues.find((c) => c.index === lo);
    const last = cues.find((c) => c.index === hi);
    if (first && last) {
      const offsetSec = subOffsetMs / 1000;
      const start = Math.max(0, first.startSeconds - offsetSec);
      const end = Math.max(start + 0.1, last.endSeconds - offsetSec);
      const next = { start, end, remaining: null };
      abLoopRef.current = next;
      setAbLoop(next);
      seekTo(Math.max(0, start + 0.02));
    }
  };

  const handleMineSelectedCues = () => {
    if (!selectedRange) return;
    const lo = Math.min(selectedRange.startIdx, selectedRange.endIdx);
    const hi = Math.max(selectedRange.startIdx, selectedRange.endIdx);
    const combined = cues
      .filter((c) => c.index >= lo && c.index <= hi)
      .map((c) => c.text)
      .filter(Boolean)
      .join(" ");
    if (!combined) return;
    const scanLen = dictConfig?.scanLength ?? 16;
    openLookup(combined.slice(0, scanLen), combined, null);
  };

  const handleUpdateLastCardRange = () => {
    if (!selectedRange) return;
    const lo = Math.min(selectedRange.startIdx, selectedRange.endIdx);
    const hi = Math.max(selectedRange.startIdx, selectedRange.endIdx);
    const combined = cues
      .filter((c) => c.index >= lo && c.index <= hi)
      .map((c) => c.text)
      .filter(Boolean)
      .join(" ");
    void handleUpdateLastCard(combined || undefined);
  };

  const subSelectValue =
    selectedSubtitleTrackId != null
      ? `embedded:${selectedSubtitleTrackId}`
      : selectedServerTrackId != null
        ? `server:${selectedServerTrackId}`
        : subTrack?.fileName
          ? "external"
          : "none";

  const audioOnlyActive = !videoEnabled || devicePrefs.audioOnlyMode;
  const roundedRate = Math.round(playbackRate * 100) / 100;
  const speedOptions = useMemo(() => {
    const set = new Set<number>(SPEED_PRESETS);
    set.add(roundedRate);
    return Array.from(set).sort((a, b) => a - b);
  }, [roundedRate]);
  const textEmbeddedSubtitleTracks = useMemo(
    () => embeddedSubtitleTracks.filter((t) => !t.isBitmap),
    [embeddedSubtitleTracks],
  );
  const portraitLayoutActive = isPortraitStudy && !isFullscreen;

  return (
    <div
      data-native-video-cutout="true"
      data-fullscreen={isFullscreen ? "true" : "false"}
      data-portrait-study={portraitLayoutActive ? "true" : "false"}
      onMouseMove={handlePlayerActivity}
      className={`relative flex h-full w-full flex-col overflow-hidden text-[var(--m3-on-surface)] ${
        isFullscreen ? "bg-black" : "bg-[var(--m3-surface)]"
      }`}
    >
      {/* Hidden primary subtitle picker */}
      <input
        ref={subFileInputRef}
        type="file"
        accept=".srt,.vtt,.ass,.ssa"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          e.target.value = "";
          void handleUploadSubtitleFile(f);
        }}
      />

      {/* Hidden secondary subtitle picker */}
      <input
        ref={secondarySubFileInputRef}
        type="file"
        accept=".srt,.vtt,.ass,.ssa"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          e.target.value = "";
          void handleUploadSecondarySubtitleFile(f);
        }}
      />

      {/* Top Chrome Wrapper (floats & auto-hides over video in fullscreen) */}
      <div
        data-testid="video-player-topbar"
        data-player-osc="true"
        data-osc-visible={oscVisible ? "true" : "false"}
        onMouseEnter={() => {
          if (isFullscreen && oscVisible) {
            hoveringOscRef.current = true;
            setHoveringOsc(true);
          }
        }}
        onMouseLeave={() => {
          if (isFullscreen) {
            hoveringOscRef.current = false;
            setHoveringOsc(false);
            scheduleOscHide();
          }
        }}
        className={
          isFullscreen
            ? `absolute inset-x-0 top-0 z-20 transition-opacity duration-200 ${
                oscVisible
                  ? "visible opacity-100 pointer-events-auto"
                  : "invisible opacity-0 pointer-events-none"
              }`
            : ""
        }
      >
      {/* Top Player Bar (opaque theme chrome) */}
      <header
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5 text-xs ${
          isFullscreen
            ? "bg-[var(--m3-surface-low)]/92 backdrop-blur-md"
            : "bg-[var(--m3-surface-low)]"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              persistProgress(
                currentTime,
                duration,
                playbackRate,
                subOffsetMs,
                undefined,
                secondarySubOffsetMs,
              );
              if (isFullscreenRef.current) {
                void services.setWindowFullscreen(false).catch(() => {});
              }
              onClose();
            }}
            className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1.5 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Watch
          </button>

          <div className="min-w-0">
            <div className="truncate font-semibold text-[var(--m3-on-surface)]">
              {workTitle} · {unit.numberLabel ? `${unit.numberLabel} ` : ""}
              {unit.title}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--m3-on-surface-variant)]">
              <span>
                {subTrack?.fileName
                  ? `${subTrack.source === "embedded" ? "Embedded: " : ""}${subTrack.fileName} (${cues.length} cues)`
                  : liveSubText
                    ? "Live subtitle stream"
                    : "No subtitles paired"}
              </span>
              {secondarySubTrack?.fileName && (
                <span className="truncate text-[10px] text-[var(--m3-on-surface-variant)]">
                  · 2nd: {secondarySubTrack.fileName}
                </span>
              )}
              <span
                data-testid="video-backend-badge"
                title={
                  backend === "libmpv"
                    ? "Native libmpv GPU renderer active"
                    : [
                        capabilities?.fallbackReason
                          ? `HTML5 fallback active: ${capabilities.fallbackReason}`
                          : "HTML5 video renderer active",
                        showWindowsLibmpvGuidance
                          ? WINDOWS_LIBMPV_GUIDANCE
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" — ")
                }
                className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 font-mono text-[10px]"
              >
                {backend === "libmpv" ? "libmpv" : "HTML5"}
              </span>
              {pausedForCache && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium tabular-nums text-amber-300">
                  Buffering {Math.round(bufferingPercent)}%
                </span>
              )}
              {abLoop && (
                <span className="rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-semibold tabular-nums text-[var(--m3-on-primary-container)]">
                  {abLoop.remaining != null
                    ? `Loop ${abLoop.remaining}×`
                    : `A-B Loop ${formatTimestampSeconds(abLoop.start)}–${formatTimestampSeconds(abLoop.end)}`}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {prevUnit && onSelectUnit && (
            <button
              type="button"
              onClick={() => onSelectUnit(prevUnit.uid)}
              title={`Previous: ${prevUnit.title}`}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-1.5 text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          {nextUnit && onSelectUnit && (
            <button
              type="button"
              onClick={() => onSelectUnit(nextUnit.uid)}
              title={`Next: ${nextUnit.title}`}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-1.5 text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          )}

          {/* Compact Audio Track Selector (♪) */}
          {audioTracks.length > 0 && (
            <label
              title="Audio track"
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1"
            >
              <Music className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <select
                aria-label="Audio track"
                value={selectedAudioTrackId ?? audioTracks[0].id}
                onChange={(e) => setAudioTrack(Number(e.target.value))}
                className="max-w-[120px] bg-transparent text-xs text-[var(--m3-on-surface)] outline-none"
              >
                {audioTracks.map((t) => (
                  <option key={t.id} value={t.id} className="bg-[var(--m3-surface)]">
                    {t.title || t.lang || `Audio ${t.id}`}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Compact Subtitle Track Selector (CC) */}
          {(subTrack?.fileName ||
            embeddedSubtitleTracks.length > 0 ||
            (mediaServerCtx?.subtitleTracks.length ?? 0) > 0) && (
            <label
              title="Subtitle track"
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1"
            >
              {extractingTrackId != null || fetchingServerTrackId != null ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--m3-primary)]" />
              ) : (
                <Subtitles className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              )}
              <select
                aria-label="Subtitle track"
                value={subSelectValue}
                onChange={(e) => void handleSelectSubtitleOption(e.target.value)}
                className="max-w-[160px] bg-transparent text-xs text-[var(--m3-on-surface)] outline-none"
              >
                <option value="none" className="bg-[var(--m3-surface)]">
                  CC: Off
                </option>
                {subTrack?.fileName &&
                  subTrack.source !== "embedded" &&
                  selectedServerTrackId == null && (
                    <option value="external" className="bg-[var(--m3-surface)]">
                      {subTrack.fileName}
                    </option>
                  )}
                {(mediaServerCtx?.subtitleTracks ?? []).map((t) => (
                  <option
                    key={t.trackId}
                    value={`server:${t.trackId}`}
                    className="bg-[var(--m3-surface)]"
                  >
                    Server: {t.title || t.language || `Track ${t.streamIndex}`}
                    {t.codec ? ` (${t.codec.toUpperCase()})` : ""}
                    {!t.downloadable ? " [unavailable]" : ""}
                  </option>
                ))}
                {embeddedSubtitleTracks.map((t) => (
                  <option
                    key={t.id}
                    value={`embedded:${t.id}`}
                    className="bg-[var(--m3-surface)]"
                  >
                    {t.title || t.lang || `Track ${t.id}`}
                    {t.isBitmap ? " (bitmap)" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1.5">
            <input
              type="checkbox"
              checked={portablePrefs.autoPauseOnLookup}
              onChange={(e) =>
                updatePortablePrefs({ autoPauseOnLookup: e.target.checked })
              }
              className="accent-[var(--m3-primary)]"
            />
            <span>Auto-pause on lookup</span>
          </label>

          <button
            type="button"
            onClick={handleToggleAudioOnly}
            aria-label="Audio-only mode"
            aria-pressed={audioOnlyActive}
            title={audioOnlyActive ? "Switch back to video" : "Audio-only mode (hide video)"}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-medium cursor-pointer ${
              audioOnlyActive
                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <Headphones className="h-3.5 w-3.5" />
            Audio Only
          </button>

          <button
            type="button"
            onClick={() => setShowSubSettings((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-medium cursor-pointer ${
              showSubSettings
                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Subtitles
          </button>

          {backend === "libmpv" && activeMpvPlugins.length > 0 && (
            <button
              type="button"
              onClick={() => setShowMpvPluginsBar((v) => !v)}
              data-testid="video-player-mpv-plugins-btn"
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-medium cursor-pointer ${
                showMpvPluginsBar
                  ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <Puzzle className="h-3.5 w-3.5" />
              Plugins ({activeMpvPlugins.length})
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowSidebar((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-medium cursor-pointer ${
              showSidebar
                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border border-[var(--border-subtle)] bg-[var(--m3-surface)]"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
            Transcript
          </button>
        </div>
      </header>

      {/* Collapsible MPV Plugins Quick-Action Strip */}
      {backend === "libmpv" && showMpvPluginsBar && activeMpvPlugins.length > 0 && (
        <div
          data-testid="video-player-mpv-plugins-bar"
          className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-lowest)] px-4 py-2 text-xs"
        >
          <span className="font-medium text-[var(--m3-on-surface-variant)]">
            MPV Plugins:
          </span>

          {videoclipActive && (
            <button
              type="button"
              onClick={() => {
                sendKeypress("c");
                dismissFullscreenChromeForPlugin();
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <Scissors className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              Videoclip Menu (c)
            </button>
          )}

          {sponsorblockActive && (
            <>
              <button
                type="button"
                onClick={() => {
                  triggerScriptBinding("sponsorblock/set_segment");
                  dismissFullscreenChromeForPlugin();
                }}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                Mark Sponsor (g)
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerScriptBinding("sponsorblock/submit_segment");
                  dismissFullscreenChromeForPlugin();
                }}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                Submit (G)
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerScriptBinding("sponsorblock/upvote_segment");
                  dismissFullscreenChromeForPlugin();
                }}
                title="Upvote last SponsorBlock segment (h)"
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <ThumbsUp className="h-3 w-3" />
                Upvote (h)
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerScriptBinding("sponsorblock/downvote_segment");
                  dismissFullscreenChromeForPlugin();
                }}
                title="Downvote last SponsorBlock segment (H)"
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <ThumbsDown className="h-3 w-3" />
                Downvote (H)
              </button>
            </>
          )}

          <span className="ml-auto text-[11px] text-[var(--m3-on-surface-variant)]">
            {mpvPlugins?.config.forwardUnboundKeys
              ? "Script hotkeys active"
              : "Script hotkeys off (Settings → MPV Plugins)"}
          </span>
        </div>
      )}

      {/* Collapsible Subtitle, Study, Touch & Mining Settings Strip */}
      {showSubSettings && (
        <div className="max-h-[45vh] space-y-2.5 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--m3-surface-lowest)] px-4 py-2.5 text-xs">
          {/* Primary Subtitle Timing & Source */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Timing Offset:</span>
              <button
                type="button"
                onClick={() => handleUpdateSubOffsetMs(subOffsetMs - 250)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 cursor-pointer"
              >
                -250ms
              </button>
              <span
                data-testid="primary-sub-offset-readout"
                className="min-w-[60px] text-center font-mono tabular-nums"
              >
                {subOffsetMs > 0 ? `+${subOffsetMs}` : subOffsetMs} ms
              </span>
              <button
                type="button"
                onClick={() => handleUpdateSubOffsetMs(subOffsetMs + 250)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 cursor-pointer"
              >
                +250ms
              </button>
              <button
                type="button"
                disabled={cues.length === 0}
                onClick={() => handleAlignToCue("prev")}
                title="Snap subtitle offset so the previous cue starts right now"
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
              >
                Align Prev Cue
              </button>
              <button
                type="button"
                disabled={cues.length === 0}
                onClick={() => handleAlignToCue("next")}
                title="Snap subtitle offset so the next cue starts right now"
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
              >
                Align Next Cue
              </button>
            </div>

            <button
              type="button"
              disabled={uploadingSub}
              onClick={() => subFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              {uploadingSub ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              Attach .srt / .vtt / .ass
            </button>

            <button
              type="button"
              onClick={() => openJimakuSearch("primary")}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 font-medium hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5" />
              Search Jimaku
            </button>
          </div>

          {/* Secondary Subtitle Controls */}
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Secondary:
            </span>
            <span className="max-w-[200px] truncate text-[var(--m3-on-surface)]">
              {secondarySubTrack?.fileName
                ? `${secondarySubTrack.fileName} (${secondaryCues.length} cues)`
                : "None"}
            </span>

            <button
              type="button"
              disabled={uploadingSecondarySub}
              onClick={() => secondarySubFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              {uploadingSecondarySub ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Upload className="h-3 w-3" />
              )}
              Attach Secondary
            </button>

            <button
              type="button"
              onClick={() => openJimakuSearch("secondary")}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-medium hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <Search className="h-3 w-3" />
              Jimaku (Secondary)
            </button>

            {textEmbeddedSubtitleTracks.length > 0 &&
              !isTorrentStream &&
              !isMediaServerUnit && (
                <label className="inline-flex items-center gap-1.5">
                  <span className="text-[var(--m3-on-surface-variant)]">MKV Track</span>
                  {extractingSecondaryTrackId != null && (
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--m3-primary)]" />
                  )}
                  <select
                    aria-label="Secondary embedded subtitle track"
                    value={selectedSecondaryEmbeddedId}
                    onChange={(e) =>
                      void handleSelectSecondaryEmbeddedTrack(e.target.value)
                    }
                    className="max-w-[150px] rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 text-xs"
                  >
                    <option value="">Pick embedded…</option>
                    {textEmbeddedSubtitleTracks.map((t) => (
                      <option key={t.id} value={String(t.id)}>
                        {t.title || t.lang || `Track ${t.id}`}
                      </option>
                    ))}
                  </select>
                </label>
              )}

            {secondarySubTrack && (
              <>
                <div className="flex items-center gap-1.5">
                  <span className="text-[var(--m3-on-surface-variant)]">2nd Offset:</span>
                  <button
                    type="button"
                    aria-label="Secondary subtitle offset -250ms"
                    onClick={() =>
                      handleUpdateSecondarySubOffsetMs(secondarySubOffsetMs - 250)
                    }
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 cursor-pointer"
                  >
                    -250ms
                  </button>
                  <span
                    data-testid="secondary-sub-offset-readout"
                    className="min-w-[60px] text-center font-mono tabular-nums"
                  >
                    {secondarySubOffsetMs > 0
                      ? `+${secondarySubOffsetMs}`
                      : secondarySubOffsetMs}{" "}
                    ms
                  </span>
                  <button
                    type="button"
                    aria-label="Secondary subtitle offset +250ms"
                    onClick={() =>
                      handleUpdateSecondarySubOffsetMs(secondarySubOffsetMs + 250)
                    }
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 cursor-pointer"
                  >
                    +250ms
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void handleClearSecondarySubtitles()}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-rose-300 cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" />
                  Clear Secondary
                </button>
              </>
            )}
          </div>

          {/* Overlay Styling, Obscure & Study Behavior */}
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2">
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Size</span>
              <input
                type="range"
                aria-label="Subtitle font size"
                min={16}
                max={36}
                value={portablePrefs.subFontSize}
                onChange={(e) =>
                  updatePortablePrefs({ subFontSize: Number(e.target.value) })
                }
                onPointerUp={blurRangeInput}
                onMouseUp={blurRangeInput}
                onTouchEnd={blurRangeInput}
                className="w-20 accent-[var(--m3-primary)]"
              />
              <span className="font-mono tabular-nums">{portablePrefs.subFontSize}px</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Bg</span>
              <input
                type="range"
                aria-label="Subtitle background opacity"
                min={0}
                max={100}
                step={5}
                value={portablePrefs.subBgOpacity}
                onChange={(e) =>
                  updatePortablePrefs({ subBgOpacity: Number(e.target.value) })
                }
                onPointerUp={blurRangeInput}
                onMouseUp={blurRangeInput}
                onTouchEnd={blurRangeInput}
                className="w-20 accent-[var(--m3-primary)]"
              />
              <span className="font-mono tabular-nums">{portablePrefs.subBgOpacity}%</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Bottom</span>
              <input
                type="range"
                aria-label="Subtitle bottom offset"
                min={0}
                max={160}
                step={4}
                value={portablePrefs.subBottomOffsetPx}
                onChange={(e) =>
                  updatePortablePrefs({ subBottomOffsetPx: Number(e.target.value) })
                }
                onPointerUp={blurRangeInput}
                onMouseUp={blurRangeInput}
                onTouchEnd={blurRangeInput}
                className="w-20 accent-[var(--m3-primary)]"
              />
              <span className="font-mono tabular-nums">{portablePrefs.subBottomOffsetPx}px</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={portablePrefs.subOutline}
                onChange={(e) =>
                  updatePortablePrefs({ subOutline: e.target.checked })
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Outline</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={portablePrefs.showOverlayTokenHints}
                onChange={(e) =>
                  updatePortablePrefs({ showOverlayTokenHints: e.target.checked })
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Show vocab underlines on video</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Secondary pos</span>
              <select
                aria-label="Secondary subtitle position"
                value={portablePrefs.secondaryAnchor}
                onChange={(e) =>
                  updatePortablePrefs({
                    secondaryAnchor: e.target.value as SecondarySubtitleAnchor,
                  })
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="top">Top</option>
                <option value="above_primary">Above Primary</option>
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Primary (B)</span>
              <select
                aria-label="Primary subtitle obscure mode"
                value={portablePrefs.primaryObscure}
                onChange={(e) =>
                  updatePortablePrefs({
                    primaryObscure: e.target.value as SubtitleObscureMode,
                  })
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="none">Visible</option>
                <option value="blur">Blur</option>
                <option value="hide">Hide</option>
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">2nd (Shift+B)</span>
              <select
                aria-label="Secondary subtitle obscure mode"
                value={portablePrefs.secondaryObscure}
                onChange={(e) =>
                  updatePortablePrefs({
                    secondaryObscure: e.target.value as SubtitleObscureMode,
                  })
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="none">Visible</option>
                <option value="blur">Blur</option>
                <option value="hide">Hide</option>
              </select>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={portablePrefs.autoPauseAtCueEnd}
                onChange={(e) =>
                  updatePortablePrefs({ autoPauseAtCueEnd: e.target.checked })
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Auto-pause at cue end (P)</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={portablePrefs.upNextAutoPlay}
                onChange={(e) =>
                  updatePortablePrefs({ upNextAutoPlay: e.target.checked })
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Up Next auto-play</span>
            </label>
          </div>

          {/* Device-Local Touch & Gesture Controls (never synced) */}
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={devicePrefs.touchGesturesEnabled}
                onChange={(e) =>
                  updateDevicePrefs({ touchGesturesEnabled: e.target.checked })
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Touch gestures</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Double-tap</span>
              <select
                aria-label="Touch double-tap action"
                value={devicePrefs.touchDoubleTapAction}
                onChange={(e) =>
                  updateDevicePrefs({
                    touchDoubleTapAction: e.target.value as TouchDoubleTapAction,
                  })
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="seek_5s">±5s</option>
                <option value="seek_10s">±10s</option>
                <option value="cue_step">Prev/Next Cue</option>
                <option value="off">Off</option>
              </select>
            </label>
          </div>

          {/* Media Server Subtitle Track Switcher */}
          {isMediaServerUnit && mediaServerCtx && (
            <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2">
              <span className="inline-flex items-center gap-1 font-medium text-[var(--m3-on-surface-variant)]">
                <Server className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                {mediaServerCtx.serverKind === "plex" ? "Plex" : "Jellyfin"} Subtitles:
              </span>
              {mediaServerCtx.subtitleTracks.length === 0 ? (
                <span className="text-[var(--m3-on-surface-variant)]">
                  No server subtitle tracks reported
                </span>
              ) : (
                mediaServerCtx.subtitleTracks.map((track) => {
                  const isActive = selectedServerTrackId === track.trackId;
                  const isFetching = fetchingServerTrackId === track.trackId;
                  const label = [
                    track.title || track.language || `Track ${track.streamIndex}`,
                    track.codec ? track.codec.toUpperCase() : null,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={track.trackId}
                      type="button"
                      disabled={!track.downloadable || isFetching}
                      onClick={() =>
                        void handleFetchServerSubtitleTrack(track.trackId)
                      }
                      title={
                        track.downloadable
                          ? `Fetch "${label}" from server`
                          : "Bitmap or embedded-only track cannot be downloaded as text"
                      }
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${
                        isActive
                          ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                          : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                      }`}
                    >
                      {isFetching && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>{label}</span>
                      {!track.isText && (
                        <span className="text-[10px] text-[var(--m3-on-surface-variant)]">
                          bitmap
                        </span>
                      )}
                    </button>
                  );
                })
              )}
              {mediaServerCtx.subtitleNotice && (
                <span className="text-[11px] text-amber-300">
                  {mediaServerCtx.subtitleNotice}
                </span>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2">
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Pad start</span>
              <input
                type="number"
                min={0}
                max={5000}
                step={50}
                value={miningSettings.audioPadStartMs}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    audioPadStartMs: Math.max(0, Number(e.target.value) || 0),
                  }))
                }
                className="w-16 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 font-mono tabular-nums"
              />
              <span className="text-[var(--m3-on-surface-variant)]">ms</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Pad end</span>
              <input
                type="number"
                min={0}
                max={5000}
                step={50}
                value={miningSettings.audioPadEndMs}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    audioPadEndMs: Math.max(0, Number(e.target.value) || 0),
                  }))
                }
                className="w-16 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 font-mono tabular-nums"
              />
              <span className="text-[var(--m3-on-surface-variant)]">ms</span>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Audio</span>
              <select
                aria-label="Cue audio format"
                value={miningSettings.audioFormat}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    audioFormat: e.target.value as "mp3" | "opus",
                  }))
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="mp3">MP3</option>
                <option value="opus">Opus</option>
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="text-[var(--m3-on-surface-variant)]">Capture</span>
              <select
                aria-label="Default screenshot mode"
                value={miningSettings.screenshotMode}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    screenshotMode: e.target.value as ScreenshotMode,
                  }))
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5"
              >
                <option value="webp">Static WebP</option>
                <option value="animated_avif">Animated AVIF</option>
              </select>
            </label>

            {miningSettings.screenshotMode === "animated_avif" && (
              <>
                <label className="flex items-center gap-1">
                  <span className="text-[var(--m3-on-surface-variant)]">FPS</span>
                  <input
                    type="number"
                    min={4}
                    max={24}
                    value={miningSettings.animatedAvifFps}
                    onChange={(e) =>
                      setMiningSettings((s) => ({
                        ...s,
                        animatedAvifFps: Math.max(4, Math.min(24, Number(e.target.value) || 10)),
                      }))
                    }
                    className="w-12 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1 py-0.5 font-mono tabular-nums"
                  />
                </label>
                <label className="flex items-center gap-1">
                  <span className="text-[var(--m3-on-surface-variant)]">Width</span>
                  <input
                    type="number"
                    min={240}
                    max={1280}
                    step={40}
                    value={miningSettings.animatedAvifMaxWidth}
                    onChange={(e) =>
                      setMiningSettings((s) => ({
                        ...s,
                        animatedAvifMaxWidth: Math.max(
                          240,
                          Math.min(1280, Number(e.target.value) || 640),
                        ),
                      }))
                    }
                    className="w-16 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1 py-0.5 font-mono tabular-nums"
                  />
                </label>
                <label className="flex items-center gap-1">
                  <span className="text-[var(--m3-on-surface-variant)]">Max s</span>
                  <input
                    type="number"
                    min={1}
                    max={15}
                    value={miningSettings.animatedAvifMaxDurationSec}
                    onChange={(e) =>
                      setMiningSettings((s) => ({
                        ...s,
                        animatedAvifMaxDurationSec: Math.max(
                          1,
                          Math.min(15, Number(e.target.value) || 6),
                        ),
                      }))
                    }
                    className="w-12 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1 py-0.5 font-mono tabular-nums"
                  />
                </label>
              </>
            )}

            <label className="flex items-center gap-1">
              <span className="text-[var(--m3-on-surface-variant)]">Pic field</span>
              <input
                type="text"
                placeholder="Auto"
                value={miningSettings.pictureField ?? ""}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    pictureField: e.target.value.trim() ? e.target.value : null,
                  }))
                }
                className="w-24 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 text-xs"
              />
            </label>

            <label className="flex items-center gap-1">
              <span className="text-[var(--m3-on-surface-variant)]">Audio field</span>
              <input
                type="text"
                placeholder="Auto"
                value={miningSettings.sentenceAudioField ?? ""}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    sentenceAudioField: e.target.value.trim() ? e.target.value : null,
                  }))
                }
                className="w-24 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 text-xs"
              />
            </label>

            <label className="flex items-center gap-1">
              <span className="text-[var(--m3-on-surface-variant)]">Sentence field</span>
              <input
                type="text"
                placeholder="Auto"
                value={miningSettings.sentenceField ?? ""}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    sentenceField: e.target.value.trim() ? e.target.value : null,
                  }))
                }
                className="w-24 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 py-0.5 text-xs"
              />
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={miningSettings.updateLastCardOverwrite}
                onChange={(e) =>
                  setMiningSettings((s) => ({
                    ...s,
                    updateLastCardOverwrite: e.target.checked,
                  }))
                }
                className="accent-[var(--m3-primary)]"
              />
              <span>Overwrite fields on Update Last Card</span>
            </label>

            <button
              type="button"
              disabled={savingMiningSettings}
              onClick={() => void handleSaveMiningSettings()}
              className="ml-auto rounded-full bg-[var(--m3-primary)] px-3 py-1 font-semibold text-[var(--m3-on-primary)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {savingMiningSettings ? "Saving…" : "Save Mining Settings"}
            </button>
          </div>
        </div>
      )}

      {/* Non-blocking Subtitle Warning Banner (opaque, dismissible) */}
      {subError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-rose-500/35 bg-[var(--m3-surface-lowest)] px-4 py-2 text-xs text-rose-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span className="truncate">{subError}</span>
          </div>
          <button
            type="button"
            onClick={() => setSubError(null)}
            aria-label="Dismiss subtitle warning"
            className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      </div>

      {/* Main Split: Video Stage + Transcript Sidebar (or Portrait Study Stack on narrow phones) */}
      <div
        data-native-video-cutout="true"
        className={
          portraitLayoutActive
            ? "flex min-h-0 flex-1 flex-col"
            : "flex min-h-0 flex-1 flex-col lg:flex-row"
        }
      >
        {/* Video Column */}
        <div
          data-native-video-cutout="true"
          className={
            portraitLayoutActive
              ? "relative flex shrink-0 flex-col gap-2 p-2"
              : backend === "libmpv" || isFullscreen
                ? "relative flex min-h-0 min-w-0 flex-1 flex-col justify-between gap-0 p-0"
                : "relative flex min-h-0 min-w-0 flex-1 flex-col justify-between gap-3 p-4"
          }
        >
          <div
            ref={stageRef}
            data-native-video-cutout="true"
            onClick={backend === "libmpv" ? handleStageMouseClick : undefined}
            onDoubleClick={handleStageMouseDoubleClick}
            onPointerDown={(e) => {
              if (e.pointerType === "touch") lastTouchAtRef.current = Date.now();
              touchHandlers.onPointerDown(e);
            }}
            onPointerMove={touchHandlers.onPointerMove}
            onPointerUp={(e) => {
              if (e.pointerType === "touch") lastTouchAtRef.current = Date.now();
              touchHandlers.onPointerUp(e);
            }}
            onPointerCancel={(e) => {
              if (e.pointerType === "touch") lastTouchAtRef.current = Date.now();
              touchHandlers.onPointerCancel(e);
            }}
            className={`relative flex items-center justify-center overflow-hidden ${
              portraitLayoutActive ? "aspect-video w-full shrink-0" : "min-h-0 flex-1"
            } ${
              audioOnlyActive
                ? isFullscreen
                  ? "rounded-none border-0 bg-[var(--m3-surface-low)]"
                  : "rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)]"
                : backend === "libmpv"
                  ? "rounded-none border-0 bg-transparent"
                  : isFullscreen
                    ? "rounded-none border-0 bg-black"
                    : "rounded-2xl border border-[var(--border-subtle)] bg-black"
            } ${
              isFullscreen && !oscVisible && !cursorActive
                ? "cursor-none"
                : backend === "libmpv"
                  ? "cursor-pointer"
                  : ""
            }`}
          >
            {loadingStream ? (
              <div className="flex items-center gap-2 text-xs text-white/80">
                <Loader2 className="h-4 w-4 animate-spin" />
                Resolving video stream...
              </div>
            ) : streamError ? (
              <div className="flex max-w-md items-start gap-2 rounded-2xl border border-rose-500/40 bg-rose-500/15 p-4 text-xs text-rose-200 backdrop-blur-sm">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{streamError}</span>
              </div>
            ) : (
              <>
                {backend !== "libmpv" && streamUrl ? (
                  <video
                    ref={videoRef}
                    src={streamUrl}
                    crossOrigin="anonymous"
                    playsInline
                    onLoadedMetadata={(e) => {
                      const el = e.currentTarget;
                      if (
                        !audioOnlyActive &&
                        el.videoWidth === 0 &&
                        el.videoHeight === 0
                      ) {
                        const fallbackDetail = capabilities?.fallbackReason
                          ? ` Native libmpv is inactive: ${capabilities.fallbackReason}.`
                          : "";
                        setHtml5PlaybackError(
                          `HTML5 video could not decode this video track (commonly 10-bit H.264 / HEVC inside .mkv), resulting in a black screen.${fallbackDetail}`,
                        );
                      } else {
                        setHtml5PlaybackError(null);
                      }
                      html5Handlers.onLoadedMetadata(el);
                    }}
                    onPlay={(e) => {
                      const el = e.currentTarget;
                      if (
                        audioOnlyActive ||
                        el.videoWidth > 0 ||
                        el.videoHeight > 0
                      ) {
                        setHtml5PlaybackError(null);
                      }
                      html5Handlers.onPlay();
                    }}
                    onPause={(e) => html5Handlers.onPause(e.currentTarget)}
                    onTimeUpdate={(e) =>
                      html5Handlers.onTimeUpdate(e.currentTarget)
                    }
                    onEnded={() => html5Handlers.onEnded()}
                    onError={(e) => {
                      const code = e.currentTarget.error?.code;
                      const base =
                        code === 4
                          ? "HTML5 video cannot decode this container or codec (e.g., MKV, HEVC/H.265, or AC-3 audio)."
                          : "HTML5 video playback failed. This container or codec (e.g., MKV, HEVC, or AC-3) may not be supported by the browser/WebView.";
                      const fallbackDetail = capabilities?.fallbackReason
                        ? ` Native libmpv is inactive: ${capabilities.fallbackReason}.`
                        : "";
                      setHtml5PlaybackError(`${base}${fallbackDetail}`);
                    }}
                    onClick={handleStageMouseClick}
                    style={{
                      filter:
                        brightness !== 1 ? `brightness(${brightness})` : undefined,
                    }}
                    className={
                      audioOnlyActive
                        ? "sr-only"
                        : "h-full w-full object-contain"
                    }
                  />
                ) : backend !== "libmpv" && !audioOnlyActive ? (
                  <div className="text-xs text-white/60">
                    No video stream bound for this episode.
                  </div>
                ) : null}

                {backend !== "libmpv" && html5PlaybackError && (
                  <div
                    role="alert"
                    data-testid="video-html5-error-banner"
                    className="absolute inset-x-4 top-4 z-30 mx-auto flex max-w-lg items-start gap-2.5 rounded-2xl border border-rose-500/45 bg-black/85 px-4 py-3 text-xs text-rose-200 shadow-xl backdrop-blur-md"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <div className="flex-1 space-y-1.5 leading-relaxed">
                      <div>{html5PlaybackError}</div>
                      {showWindowsLibmpvGuidance && (
                        <div className="text-[11px] text-rose-100/90">
                          For native MKV / 10-bit H.264 / HEVC anime playback on
                          Windows, place{" "}
                          <code className="rounded bg-white/10 px-1 py-0.5 font-mono text-[10px]">
                            libmpv-2.dll
                          </code>{" "}
                          in{" "}
                          <code className="rounded bg-white/10 px-1 py-0.5 font-mono text-[10px]">
                            {"%APPDATA%\\dev.kyaru.app\\mpv\\"}
                          </code>{" "}
                          (or on{" "}
                          <code className="rounded bg-white/10 px-1 py-0.5 font-mono text-[10px]">
                            PATH
                          </code>
                          ) and restart Kyaru.
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setHtml5PlaybackError(null);
                      }}
                      aria-label="Dismiss playback error"
                      className="rounded-full p-1 text-rose-200/80 transition hover:bg-white/10 hover:text-white cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {/* Calm minimal Audio-Only Stage */}
                {audioOnlyActive && (
                  <div
                    data-testid="audio-only-stage"
                    onClick={backend !== "libmpv" ? handleStageMouseClick : undefined}
                    className="flex flex-col items-center justify-center gap-3 px-6 text-center"
                  >
                    {unit.coverBlobSha256 ? (
                      <CoverImage
                        services={services}
                        sha256={unit.coverBlobSha256}
                        title={workTitle}
                        className="h-28 w-20 rounded-xl border border-[var(--border-subtle)]"
                      />
                    ) : (
                      <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-primary)]">
                        <Headphones className="h-7 w-7" />
                      </div>
                    )}
                    <div className="space-y-0.5">
                      <div className="text-sm font-semibold text-[var(--m3-on-surface)]">
                        {workTitle}
                      </div>
                      <div className="text-xs text-[var(--m3-on-surface-variant)]">
                        {unit.numberLabel ? `${unit.numberLabel} · ` : ""}
                        {unit.title}
                      </div>
                      <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                        Audio-Only Mode
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* Unified Dual Subtitle Overlay (Primary + Secondary + Obscure + Vocab Underlines) */}
            <VideoSubtitleOverlay
              primaryText={displayedSubText}
              primaryAnnotations={displayedPrimaryAnnotations}
              secondaryText={displayedSecondarySubText}
              isPlaying={isPlaying}
              lookupOpen={Boolean(lookupContext)}
              oscVisible={isFullscreen && oscVisible}
              prefs={portablePrefs}
              overlayRef={subOverlayRef}
              onPrimaryMouseMove={handleSubtitleMouseMove}
              onPrimaryMouseUp={handleSubtitleMouseUp}
              onPrimaryClick={(e) => {
                e.stopPropagation();
                handleSubtitleClick();
              }}
              onTokenClick={(ann) => {
                if (displayedSubText) {
                  openLookup(
                    ann.headword || ann.surface,
                    displayedSubText,
                    activeCue?.index ?? null,
                  );
                }
              }}
            />

            {/* Transient Mobile Touch Gesture OSD Pill */}
            {touchFeedback && (
              <div
                data-testid="touch-gesture-osd"
                className="pointer-events-none absolute top-1/2 left-1/2 z-30 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/15 bg-black/75 px-4 py-1.5 font-mono text-sm font-semibold tabular-nums text-white backdrop-blur-sm"
              >
                {touchFeedback.label}
              </div>
            )}

            {/* Up Next 5s Auto-Play Card */}
            {upNextCountdown !== null && nextUnit && onSelectUnit && (
              <div
                data-testid="up-next-card"
                data-player-osc="true"
                onClick={(e) => e.stopPropagation()}
                className="absolute right-4 bottom-4 z-30 w-72 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)]/95 p-3.5 text-xs shadow-xl backdrop-blur-md"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--m3-on-surface-variant)]">
                  <span className="font-semibold uppercase tracking-wider">
                    Up Next
                  </span>
                  <span
                    data-testid="up-next-countdown"
                    className="font-mono tabular-nums"
                  >
                    {upNextCountdown}s
                  </span>
                </div>
                <div className="mt-1 truncate text-sm font-semibold text-[var(--m3-on-surface)]">
                  {nextUnit.numberLabel ? `${nextUnit.numberLabel} · ` : ""}
                  {nextUnit.title}
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setUpNextCountdown(null);
                      onSelectUnit(nextUnit.uid);
                    }}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 py-1.5 font-semibold text-[var(--m3-on-primary)] hover:opacity-90 cursor-pointer"
                  >
                    <Play className="h-3 w-3" />
                    Play Now
                  </button>
                  <button
                    type="button"
                    onClick={() => setUpNextCountdown(null)}
                    className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1.5 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Opaque Bottom Dock / Floating Fullscreen OSC: Lookup Card + Scrubber Controls */}
          <div
            data-testid="video-player-osc"
            data-player-osc="true"
            data-osc-visible={oscVisible ? "true" : "false"}
            onMouseEnter={() => {
              if (isFullscreen && oscVisible) {
                hoveringOscRef.current = true;
                setHoveringOsc(true);
              }
            }}
            onMouseLeave={() => {
              if (isFullscreen) {
                hoveringOscRef.current = false;
                setHoveringOsc(false);
                scheduleOscHide();
              }
            }}
            className={
              isFullscreen
                ? `absolute inset-x-0 bottom-0 z-20 flex flex-col gap-3 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-4 pb-4 pt-8 transition-opacity duration-200 ${
                    oscVisible
                      ? "visible opacity-100 pointer-events-auto"
                      : "invisible opacity-0 pointer-events-none"
                  }`
                : backend === "libmpv"
                  ? "flex flex-col gap-3 border-t border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3"
                  : "flex flex-col gap-3"
            }
          >
            {/* Inline Hachidori Lookup Card (opaque surface) */}
          {lookupContext && dictConfig?.enabled !== false && (
            <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3 shadow-lg">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="truncate font-semibold text-[var(--m3-on-surface)]">
                    Lookup: {lookupContext.query}
                  </span>
                  {resolvedLookupTiming && (
                    <span
                      data-testid="lookup-timing-range"
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]"
                    >
                      {formatCueRangeLabel(
                        resolvedLookupTiming.startSeconds,
                        resolvedLookupTiming.endSeconds,
                      )}
                    </span>
                  )}
                  {lookupContext.screenshotDataUrl && (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                      {lookupContext.screenshotMode === "animated_avif"
                        ? "AVIF ready"
                        : "Frame captured"}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={closeLookup}
                  aria-label="Close lookup"
                  className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Cue Timing Nudge, WebP/AVIF Toggle & Audio Preview Controls */}
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <div className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5">
                  <span className="text-[var(--m3-on-surface-variant)]">Start</span>
                  <button
                    type="button"
                    aria-label="Nudge start -250ms"
                    onClick={() =>
                      setLookupContext((prev) =>
                        prev ? { ...prev, startNudgeMs: prev.startNudgeMs - 250 } : prev,
                      )
                    }
                    className="rounded px-1 font-mono hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    -250ms
                  </button>
                  <span className="min-w-[40px] text-center font-mono text-[10px] tabular-nums">
                    {lookupContext.startNudgeMs > 0
                      ? `+${lookupContext.startNudgeMs}`
                      : lookupContext.startNudgeMs}
                  </span>
                  <button
                    type="button"
                    aria-label="Nudge start +250ms"
                    onClick={() =>
                      setLookupContext((prev) =>
                        prev ? { ...prev, startNudgeMs: prev.startNudgeMs + 250 } : prev,
                      )
                    }
                    className="rounded px-1 font-mono hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    +250ms
                  </button>
                </div>

                <div className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5">
                  <span className="text-[var(--m3-on-surface-variant)]">End</span>
                  <button
                    type="button"
                    aria-label="Nudge end -250ms"
                    onClick={() =>
                      setLookupContext((prev) =>
                        prev ? { ...prev, endNudgeMs: prev.endNudgeMs - 250 } : prev,
                      )
                    }
                    className="rounded px-1 font-mono hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    -250ms
                  </button>
                  <span className="min-w-[40px] text-center font-mono text-[10px] tabular-nums">
                    {lookupContext.endNudgeMs > 0
                      ? `+${lookupContext.endNudgeMs}`
                      : lookupContext.endNudgeMs}
                  </span>
                  <button
                    type="button"
                    aria-label="Nudge end +250ms"
                    onClick={() =>
                      setLookupContext((prev) =>
                        prev ? { ...prev, endNudgeMs: prev.endNudgeMs + 250 } : prev,
                      )
                    }
                    className="rounded px-1 font-mono hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    +250ms
                  </button>
                </div>

                <div
                  role="group"
                  aria-label="Screenshot capture mode"
                  className="inline-flex overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)]"
                >
                  <button
                    type="button"
                    onClick={() => void handleSetLookupScreenshotMode("webp")}
                    className={`px-2.5 py-0.5 font-medium cursor-pointer ${
                      lookupContext.screenshotMode === "webp"
                        ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                        : "text-[var(--m3-on-surface-variant)]"
                    }`}
                  >
                    WebP
                  </button>
                  <button
                    type="button"
                    disabled={lookupContext.capturingAvif}
                    onClick={() => void handleSetLookupScreenshotMode("animated_avif")}
                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 font-medium cursor-pointer disabled:opacity-50 ${
                      lookupContext.screenshotMode === "animated_avif"
                        ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                        : "text-[var(--m3-on-surface-variant)]"
                    }`}
                  >
                    {lookupContext.capturingAvif && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    AVIF
                  </button>
                </div>

                <button
                  type="button"
                  disabled={lookupContext.capturingAudio}
                  onClick={() => void handleExtractLookupAudio()}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-0.5 font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                >
                  {lookupContext.capturingAudio ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Volume2 className="h-3 w-3" />
                  )}
                  Slice Audio ({miningSettings.audioFormat.toUpperCase()})
                </button>

                {lookupContext.mediaNote && (
                  <span className="text-[10px] text-[var(--m3-on-surface-variant)]">
                    {lookupContext.mediaNote}
                  </span>
                )}
              </div>

              {lookupContext.audioDataUrl && (
                <audio
                  controls
                  preload="metadata"
                  src={lookupContext.audioDataUrl}
                  aria-label="Cue audio preview"
                  className="h-8 w-full"
                />
              )}

              <DictionaryPopup
                services={services}
                inline
                recordTelemetry
                context={{
                  query: lookupContext.query,
                  sentence: lookupContext.sentence,
                  workUid,
                  unitUid: unit.uid,
                  sourceTitle: `${workTitle} ${unit.numberLabel}`.trim(),
                  screenshotDataUrl: lookupContext.screenshotDataUrl ?? undefined,
                  screenshotFilename: lookupContext.screenshotFilename ?? undefined,
                  audioDataUrl: lookupContext.audioDataUrl ?? undefined,
                  audioFilename: lookupContext.audioFilename ?? undefined,
                  pictureField: miningSettings.pictureField ?? undefined,
                  sentenceAudioField: miningSettings.sentenceAudioField ?? undefined,
                  sentenceField: miningSettings.sentenceField ?? undefined,
                }}
                onClose={closeLookup}
              />
            </div>
          )}

          {/* Scrubber & Playback Controls (opaque surface) */}
          <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3 text-xs">
            <div className="flex items-center gap-3 font-mono">
              <span className="w-12 text-right tabular-nums">
                {formatTimestampSeconds(currentTime)}
              </span>
              <div className="relative flex flex-1 items-center">
                <input
                  type="range"
                  aria-label="Seek timeline"
                  data-testid="video-seek-slider"
                  min={0}
                  max={Math.max(1, duration)}
                  step={0.1}
                  value={Math.min(currentTime, Math.max(1, duration))}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  onPointerUp={blurRangeInput}
                  onMouseUp={blurRangeInput}
                  onTouchEnd={blurRangeInput}
                  className="w-full cursor-pointer accent-[var(--m3-primary)]"
                />
                {duration > 0 && chapters.length > 0 && (
                  <div className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-3">
                    {chapters.map((ch, idx) => {
                      const pct = Math.min(
                        100,
                        Math.max(0, (ch.time / duration) * 100),
                      );
                      const isSponsor = /\[sponsorblock\]/i.test(
                        ch.title ?? "",
                      );
                      return (
                        <button
                          key={`${ch.time}-${idx}`}
                          type="button"
                          onClick={() => seekTo(ch.time)}
                          title={`${ch.title || `Chapter ${idx + 1}`} (${formatTimestampSeconds(ch.time)})`}
                          style={{ left: `${pct}%` }}
                          className={`pointer-events-auto absolute top-0 h-3 w-1 -translate-x-1/2 rounded-full cursor-pointer ${
                            isSponsor
                              ? "bg-amber-400/90 hover:bg-amber-300"
                              : "bg-[var(--m3-on-surface-variant)]/60 hover:bg-[var(--m3-primary)]"
                          }`}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
              <span className="w-12 tabular-nums text-[var(--m3-on-surface-variant)]">
                {formatTimestampSeconds(duration)}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={togglePlayPause}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 py-1.5 font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                >
                  {isPlaying ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  {isPlaying ? "Pause" : "Play"}
                </button>

                {isLive && (
                  <button
                    type="button"
                    data-testid="jump-to-live-btn"
                    onClick={() => void jumpToLive()}
                    title={
                      isAtLiveEdge
                        ? "Watching live"
                        : `Jump to live edge (${formatTimestampSeconds(Math.round(liveLagSeconds))} behind)`
                    }
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-semibold tabular-nums cursor-pointer transition-colors ${
                      isAtLiveEdge
                        ? "border border-red-500/40 bg-red-600/20 text-red-400"
                        : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface-variant)] hover:border-red-500/50 hover:text-red-400"
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        isAtLiveEdge ? "bg-red-500 animate-pulse" : "bg-neutral-400"
                      }`}
                    />
                    {isAtLiveEdge
                      ? "LIVE"
                      : `LIVE (-${formatTimestampSeconds(Math.round(liveLagSeconds))})`}
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleJumpPrevCue}
                  className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  Prev Cue
                </button>

                <button
                  type="button"
                  onClick={handleReplayCue}
                  title="Replay cue (r) · Replay & pause at end (Shift+R)"
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  Replay
                </button>

                <button
                  type="button"
                  onClick={handleJumpNextCue}
                  className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  Next Cue
                </button>

                <button
                  type="button"
                  onClick={handleToggleAbLoop}
                  title="Toggle infinite loop (l) · Start 3× loop (Shift+L)"
                  className={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 font-medium tabular-nums cursor-pointer ${
                    abLoop
                      ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                      : "border border-[var(--border-subtle)] bg-[var(--m3-surface)]"
                  }`}
                >
                  <Repeat className="h-3 w-3" />
                  {abLoop
                    ? abLoop.remaining != null
                      ? `Loop ${abLoop.remaining}×`
                      : "A-B Loop: On"
                    : "A-B Loop"}
                </button>

                <button
                  type="button"
                  disabled={updatingLastCard}
                  onClick={() => void handleUpdateLastCard()}
                  title="Update latest Anki card with current cue audio, screenshot & sentence (Shift+M)"
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--m3-primary)]/50 bg-[var(--m3-surface)] px-3 py-1.5 font-medium text-[var(--m3-primary)] hover:bg-[var(--m3-primary)]/10 disabled:opacity-50 cursor-pointer"
                >
                  {updatingLastCard ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  Update Last Card
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Compact Mute + Volume Slider */}
                <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1">
                  <button
                    type="button"
                    onClick={handleToggleMute}
                    aria-label={muted || volume === 0 ? "Unmute" : "Mute"}
                    title={muted || volume === 0 ? "Unmute (m)" : "Mute (m)"}
                    className="text-[var(--m3-on-surface)] hover:text-[var(--m3-primary)] cursor-pointer"
                  >
                    {muted || volume === 0 ? (
                      <VolumeX className="h-3.5 w-3.5" />
                    ) : (
                      <Volume2 className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <input
                    type="range"
                    aria-label="Volume"
                    min={0}
                    max={backend === "libmpv" ? 150 : 100}
                    step={1}
                    value={muted ? 0 : volume}
                    onChange={(e) => handleSetVolume(Number(e.target.value))}
                    onPointerUp={blurRangeInput}
                    onMouseUp={blurRangeInput}
                    onTouchEnd={blurRangeInput}
                    className="w-16 cursor-pointer accent-[var(--m3-primary)]"
                  />
                  <span
                    data-testid="volume-readout"
                    className="w-9 text-right font-mono text-[11px] tabular-nums text-[var(--m3-on-surface-variant)]"
                  >
                    {muted ? 0 : Math.round(volume)}%
                  </span>
                </div>

                {isConnectHostStream && (
                  <label className="flex items-center gap-1.5 text-[var(--m3-on-surface-variant)]">
                    <span>Quality</span>
                    <select
                      aria-label="Stream quality"
                      disabled={changingQuality}
                      value={connectVideoQuality}
                      onChange={(e) => {
                        const q = e.target.value as ConnectVideoQuality;
                        void setConnectQuality(q);
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-1 text-xs text-[var(--m3-on-surface)] disabled:opacity-50"
                    >
                      <option value="original">Original / Auto Remux</option>
                      <option value="720p" disabled={!supportsTranscode}>
                        720p
                      </option>
                      <option value="480p" disabled={!supportsTranscode}>
                        480p
                      </option>
                    </select>
                  </label>
                )}

                <label className="flex items-center gap-1.5 text-[var(--m3-on-surface-variant)]">
                  <span>Speed</span>
                  <select
                    aria-label="Playback speed"
                    value={roundedRate}
                    onChange={(e) => {
                      const rate = Number(e.target.value) || 1;
                      setSpeed(rate);
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-1 font-mono text-xs tabular-nums text-[var(--m3-on-surface)]"
                  >
                    {speedOptions.map((rate) => (
                      <option key={rate} value={rate}>
                        {formatSpeedLabel(rate)}
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  type="button"
                  data-testid="video-fullscreen-btn"
                  onClick={() => void toggleFullscreen()}
                  aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                  title={isFullscreen ? "Exit fullscreen (f)" : "Fullscreen (f)"}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  {isFullscreen ? (
                    <Minimize className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {isFullscreen ? "Exit" : "Fullscreen"}
                  </span>
                </button>
              </div>
            </div>
          </div>

            {lastCardToast && (
              <div
                role="status"
                className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11px] ${
                  lastCardToast.error
                    ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                    : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                }`}
              >
                <span>{lastCardToast.message}</span>
                <div className="flex items-center gap-2">
                  {lastCardToast.ankiNoteId != null && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleBrowseLastCardInAnki(lastCardToast.ankiNoteId!)
                      }
                      className="rounded-md border border-current/40 px-2 py-0.5 font-medium hover:bg-white/10 cursor-pointer"
                    >
                      Browse in Anki
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Dismiss notification"
                    onClick={() => setLastCardToast(null)}
                    className="rounded p-0.5 hover:bg-white/10 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Virtualized Transcript / YouTube Live Chat Sidebar (full-width stacked below video in Portrait Study Layout) */}
        {(() => {
          const sidebarHeaderSlot = effectiveYoutubeVideoId ? (
            <div
              data-testid="video-sidebar-tabs"
              className="grid grid-cols-2 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-lowest)] p-1 text-xs"
            >
              <button
                type="button"
                data-testid="sidebar-tab-transcript"
                onClick={() => setSidebarTab("transcript")}
                className={`rounded-md py-1.5 font-semibold transition-colors cursor-pointer ${
                  sidebarTab === "transcript"
                    ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                    : "text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                }`}
              >
                Transcript
              </button>
              <button
                type="button"
                data-testid="sidebar-tab-chat"
                onClick={() => setSidebarTab("chat")}
                className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 font-semibold transition-colors cursor-pointer ${
                  sidebarTab === "chat"
                    ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                    : "text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                }`}
              >
                {isLive && (
                  <span className="h-1.5 w-1.5 rounded-full bg-red-500 animate-pulse" />
                )}
                Live Chat
              </button>
            </div>
          ) : undefined;

          const activeSidebarNode =
            effectiveYoutubeVideoId && sidebarTab === "chat" ? (
              <YoutubeChatSidebar
                services={services}
                videoUrlOrId={effectiveYoutubeVideoId}
                currentTime={currentTime}
                isPlaying={isPlaying}
                open={showSidebar}
                onLookupText={(query, sentence) =>
                  openLookup(query, sentence, null)
                }
                onClose={() => setShowSidebar(false)}
                headerSlot={sidebarHeaderSlot}
              />
            ) : (
              <VirtualizedTranscriptSidebar
                cues={cues}
                annotationsByCue={annotationsByCue}
                activeCueIndex={activeCue?.index ?? null}
                searchQuery={transcriptQuery}
                onSearchChange={setTranscriptQuery}
                selectedRange={selectedRange}
                onCueClick={handleCueRowClick}
                onTokenClick={handleTokenClick}
                onLoopRange={handleLoopSelectedCues}
                onMineRange={handleMineSelectedCues}
                onUpdateLastCardRange={handleUpdateLastCardRange}
                onClearRange={() => setSelectedRange(null)}
                formatTime={formatTimestampSeconds}
                headerSlot={sidebarHeaderSlot}
                open={showSidebar}
                onClose={() => setShowSidebar(false)}
              />
            );

          if (portraitLayoutActive) {
            return (
              showSidebar && (
                <div
                  data-testid="portrait-transcript-pane"
                  className="min-h-0 w-full flex-1 overflow-hidden border-t border-[var(--border-subtle)] [&>aside]:w-full [&>aside]:border-l-0"
                >
                  {activeSidebarNode}
                </div>
              )
            );
          }
          return activeSidebarNode;
        })()}
      </div>

      {showJimakuSearch && (
        <JimakuSearchModal
          services={services}
          unitUid={unit.uid}
          workTitle={workTitle}
          unitLabel={unit.numberLabel || unit.title}
          defaultSlot={jimakuDefaultSlot}
          allowSlotChoice
          onAttached={(track, slot) => {
            if (slot === "secondary") {
              setSecondarySubTrack(track);
              setSelectedSecondaryEmbeddedId("");
              setSubError(null);
            } else {
              userChoseSubRef.current = true;
              setSubTrack(track);
              setNativeSubtitleTrack(null);
              setSelectedServerTrackId(null);
              setSubError(null);
            }
          }}
          onClose={closeJimakuSearch}
        />
      )}
    </div>
  );
}
