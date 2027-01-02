import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  AppServices,
  ConnectVideoQuality,
  MediaPlaybackProgress,
  NativeChapter,
  NativeMediaTrack,
  NativeSurfaceRect,
  NativeVideoCommand,
  NativeVideoState,
  VideoBackendCapabilities,
} from "../services/types";

const ENDED_LIVE_STATUSES = new Set(["was_live", "not_live", "post_live"]);

function resolveEffectiveIsLive(
  isLive?: boolean | null,
  liveStatus?: string | null,
): boolean {
  if (liveStatus && ENDED_LIVE_STATUSES.has(liveStatus.trim().toLowerCase())) {
    return false;
  }
  return Boolean(isLive);
}

export interface UseVideoEngineOptions {
  services: AppServices;
  unitUid: string;
  isConnectUnit?: boolean;
  initialPlayback?: MediaPlaybackProgress | null;
  fallbackDurationSeconds?: number;
  initialVolume?: number;
  initialMuted?: boolean;
  initialVideoEnabled?: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  onPersistProgress: (pos: number, dur: number, rate: number, audioTrack?: string | null) => void;
  onAbLoopTick?: (currentTime: number) => number | null;
  onEnded?: () => void;
  onCueTick?: (currentTime: number, isPlaying: boolean) => void;
}

export interface VideoEngineApi {
  backend: "libmpv" | "html5";
  capabilities: VideoBackendCapabilities | null;
  loading: boolean;
  error: string | null;
  streamUrl: string | null;
  isTorrentStream: boolean;
  isConnectHostStream: boolean;
  isLive: boolean;
  liveStatus: string | null;
  youtubeVideoId: string | null;
  liveEdgeSeconds: number;
  liveLagSeconds: number;
  isAtLiveEdge: boolean;
  connectVideoQuality: ConnectVideoQuality;
  supportsTranscode: boolean;
  changingQuality: boolean;
  availableQualities: number[];
  selectedQualityHeight: number | null;
  activeQualityHeight: number | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  eofReached: boolean;
  videoEnabled: boolean;
  bufferingPercent: number;
  pausedForCache: boolean;
  audioTracks: NativeMediaTrack[];
  embeddedSubtitleTracks: NativeMediaTrack[];
  chapters: NativeChapter[];
  selectedAudioTrackId: number | null;
  selectedSubtitleTrackId: number | null;
  liveSubText: string | null;
  liveSubStart: number | null;
  liveSubEnd: number | null;
  forcedScriptKeys: string[];
  togglePlayPause: () => void;
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
  jumpToLive: () => Promise<void>;
  setSpeed: (speed: number) => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  setVideoEnabled: (enabled: boolean) => void;
  setConnectQuality: (quality: ConnectVideoQuality) => Promise<void>;
  setYoutubeQuality: (maxHeight: number | null) => Promise<void>;
  setAudioTrack: (trackId: number) => void;
  setNativeSubtitleTrack: (trackId: number | null) => void;
  sendKeypress: (key: string) => void;
  triggerScriptBinding: (name: string) => void;
  captureFrame: () => Promise<string | null>;
  retryLoad: () => void;
  html5Handlers: {
    onLoadedMetadata: (v: HTMLVideoElement) => void;
    onPlay: () => void;
    onPause: (v: HTMLVideoElement) => void;
    onTimeUpdate: (v: HTMLVideoElement) => void;
    onEnded: () => void;
    onError: () => boolean;
  };
}

const EMPTY_FORCED_SCRIPT_KEYS: string[] = [];

// Serialize native libmpv unmount -> next mount across rapid player exit/resume
// so an in-flight unmount can never race with or abort the resumed session's mount/load.
let pendingNativeUnmount: Promise<void> = Promise.resolve();

function clampVolume(vol: number, maxVol: number): number {
  if (!Number.isFinite(vol)) return 100;
  return Math.round(Math.max(0, Math.min(maxVol, vol)));
}

function readStageRect(el: HTMLElement | null): NativeSurfaceRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
    dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
  };
}

function captureHtml5Frame(video: HTMLVideoElement | null): string | null {
  if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  try {
    const maxW = 1280;
    const scale = Math.min(1, maxW / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", 0.85);
  } catch {
    return null;
  }
}

export function useVideoEngine({
  services,
  unitUid,
  isConnectUnit = false,
  initialPlayback = null,
  fallbackDurationSeconds = 0,
  initialVolume = 100,
  initialMuted = false,
  initialVideoEnabled = true,
  stageRef,
  videoRef,
  onPersistProgress,
  onAbLoopTick,
  onEnded,
  onCueTick,
}: UseVideoEngineOptions): VideoEngineApi {
  const [capabilities, setCapabilities] = useState<VideoBackendCapabilities | null>(
    null,
  );
  const [backend, setBackend] = useState<"libmpv" | "html5">("html5");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [isTorrentStream, setIsTorrentStream] = useState(false);
  const [isConnectHostStream, setIsConnectHostStream] = useState(isConnectUnit);
  const [isLive, setIsLive] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [youtubeVideoId, setYoutubeVideoId] = useState<string | null>(null);
  const youtubeVideoIdRef = useRef<string | null>(null);
  youtubeVideoIdRef.current = youtubeVideoId;
  const ytForceRefreshAttemptedRef = useRef(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const forceRefreshOnBootRef = useRef(false);
  const [demuxerCacheTime, setDemuxerCacheTime] = useState(0);
  const [html5SeekableEnd, setHtml5SeekableEnd] = useState(0);
  const [connectVideoQuality, setConnectVideoQuality] =
    useState<ConnectVideoQuality>("original");
  const [supportsTranscode, setSupportsTranscode] = useState(isConnectUnit);
  const [changingQuality, setChangingQuality] = useState(false);
  const [availableQualities, setAvailableQualities] = useState<number[]>([]);
  const [selectedQualityHeight, setSelectedQualityHeight] = useState<number | null>(
    null,
  );
  const [activeQualityHeight, setActiveQualityHeight] = useState<number | null>(
    null,
  );
  const activeQualityHeightRef = useRef<number | null>(null);
  activeQualityHeightRef.current = activeQualityHeight;
  const qualityResumePosRef = useRef<number | null>(null);
  const qualityResumePlayRef = useRef(false);
  const qualityResumePendingRef = useRef(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(initialPlayback?.positionSeconds ?? 0);
  const [duration, setDuration] = useState(
    initialPlayback?.durationSeconds || fallbackDurationSeconds || 0,
  );
  const [playbackRate, setPlaybackRate] = useState(initialPlayback?.playbackRate ?? 1.0);
  const [volume, setVolumeState] = useState(() => clampVolume(initialVolume, 150));
  const [muted, setMutedState] = useState(Boolean(initialMuted));
  const [eofReached, setEofReached] = useState(false);
  const [videoEnabled, setVideoEnabledState] = useState(Boolean(initialVideoEnabled));
  const [pausedForCache, setPausedForCache] = useState(false);
  const [bufferingPercent, setBufferingPercent] = useState(0);
  const [tracks, setTracks] = useState<NativeMediaTrack[]>([]);
  const [chapters, setChapters] = useState<NativeChapter[]>([]);
  const [selectedAudioTrackId, setSelectedAudioTrackId] = useState<number | null>(
    null,
  );
  const [selectedSubtitleTrackId, setSelectedSubtitleTrackId] = useState<
    number | null
  >(null);
  const [liveSubText, setLiveSubText] = useState<string | null>(null);
  const [liveSubStart, setLiveSubStart] = useState<number | null>(null);
  const [liveSubEnd, setLiveSubEnd] = useState<number | null>(null);
  const [forcedScriptKeys, setForcedScriptKeys] = useState<string[]>(
    EMPTY_FORCED_SCRIPT_KEYS,
  );

  const initialSeekDoneRef = useRef(false);
  const initialAudioAppliedRef = useRef(false);
  const initialAudioPrefsAppliedRef = useRef(false);
  const lastNativeVolumeRef = useRef<number | null>(null);
  const lastNativeMutedRef = useRef<boolean | null>(null);
  const lastNativeVideoEnabledRef = useRef<boolean | null>(null);
  const eofFiredRef = useRef(false);
  const prevNativeEofRef = useRef(false);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const videoEnabledRef = useRef(videoEnabled);
  const isLiveRef = useRef(isLive);
  volumeRef.current = volume;
  mutedRef.current = muted;
  videoEnabledRef.current = videoEnabled;
  isLiveRef.current = isLive;

  const initialPlaybackRef = useRef<MediaPlaybackProgress | null>(initialPlayback);
  const latestAudioTrackRef = useRef<string | null>(initialPlayback?.audioTrack ?? null);
  const fallbackDurationRef = useRef(fallbackDurationSeconds);
  const prevUnitUidRef = useRef(unitUid);

  if (prevUnitUidRef.current !== unitUid) {
    prevUnitUidRef.current = unitUid;
    initialPlaybackRef.current = initialPlayback;
  } else if (!initialPlaybackRef.current && initialPlayback) {
    initialPlaybackRef.current = initialPlayback;
  }
  latestAudioTrackRef.current = initialPlayback?.audioTrack ?? null;
  fallbackDurationRef.current = fallbackDurationSeconds;

  const onPersistRef = useRef(onPersistProgress);
  const onAbLoopTickRef = useRef(onAbLoopTick);
  const onEndedRef = useRef(onEnded);
  const onCueTickRef = useRef(onCueTick);
  onPersistRef.current = onPersistProgress;
  onAbLoopTickRef.current = onAbLoopTick;
  onEndedRef.current = onEnded;
  onCueTickRef.current = onCueTick;

  const currentAudioLabel = useCallback(
    (audioId: number | null) => {
      if (audioId == null) return latestAudioTrackRef.current;
      const t = tracks.find((tr) => tr.trackType === "audio" && tr.id === audioId);
      if (!t) return String(audioId);
      return t.title || t.lang || String(t.id);
    },
    [tracks],
  );

  // 1. Detect backend & load unit source
  useEffect(() => {
    let active = true;
    let unsubNative: (() => void) | null = null;
    let mountedNative = false;
    let nativeInitialLoadInFlight = false;
    let deferredNativeError: string | null = null;

    const forceRefreshThisBoot = forceRefreshOnBootRef.current;
    forceRefreshOnBootRef.current = false;
    const unitInitialPlayback = initialPlaybackRef.current;

    setLoading(true);
    setError(null);
    setStreamUrl(null);
    setIsTorrentStream(false);
    setIsConnectHostStream(isConnectUnit);
    setIsLive(false);
    setLiveStatus(null);
    setYoutubeVideoId(null);
    setDemuxerCacheTime(0);
    setHtml5SeekableEnd(0);
    setConnectVideoQuality("original");
    setSupportsTranscode(isConnectUnit);
    setChangingQuality(false);
    setAvailableQualities([]);
    setSelectedQualityHeight(null);
    setActiveQualityHeight(null);
    qualityResumePosRef.current = null;
    qualityResumePlayRef.current = false;
    qualityResumePendingRef.current = false;
    setIsPlaying(false);
    setEofReached(false);
    setCurrentTime(unitInitialPlayback?.positionSeconds ?? 0);
    setDuration(unitInitialPlayback?.durationSeconds || fallbackDurationRef.current || 0);
    setPlaybackRate(unitInitialPlayback?.playbackRate ?? 1.0);
    setTracks([]);
    setChapters([]);
    setLiveSubText(null);
    setLiveSubStart(null);
    setLiveSubEnd(null);
    setForcedScriptKeys(EMPTY_FORCED_SCRIPT_KEYS);
    setPausedForCache(false);
    setBufferingPercent(0);
    setSelectedAudioTrackId(null);
    setSelectedSubtitleTrackId(null);
    initialSeekDoneRef.current = false;
    initialAudioAppliedRef.current = false;
    initialAudioPrefsAppliedRef.current = false;
    lastNativeVolumeRef.current = null;
    lastNativeMutedRef.current = null;
    lastNativeVideoEnabledRef.current = null;
    eofFiredRef.current = false;
    prevNativeEofRef.current = false;
    ytForceRefreshAttemptedRef.current = forceRefreshThisBoot;

    const triggerYoutubeNativeForceRefresh = () => {
      ytForceRefreshAttemptedRef.current = true;
      setError(null);
      setLoading(true);
      void services
        .nativeVideoLoad(unitUid, activeQualityHeightRef.current, true)
        .then((reloaded) => {
          if (!active) return;
          setIsTorrentStream(reloaded.isTorrentStream);
          const reloadedIsLive = resolveEffectiveIsLive(
            reloaded.isLive,
            reloaded.liveStatus,
          );
          isLiveRef.current = reloadedIsLive;
          setIsLive(reloadedIsLive);
          setLiveStatus(reloaded.liveStatus ?? null);
          if (reloaded.youtubeVideoId) {
            youtubeVideoIdRef.current = reloaded.youtubeVideoId;
            setYoutubeVideoId(reloaded.youtubeVideoId);
          }
          setAvailableQualities(reloaded.availableQualities ?? []);
          setActiveQualityHeight(reloaded.activeQuality ?? null);
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setLoading(false);
          setError(err instanceof Error ? err.message : String(err));
        });
    };

    const applyNativeState = (st: NativeVideoState) => {
      if (!active) return;
      if (st.unitUid && st.unitUid !== unitUid) return;
      if (st.error) {
        if (!st.loaded && nativeInitialLoadInFlight) {
          // Hold fast MPV_EVENT_END_FILE errors until nativeVideoLoad returns
          // youtubeVideoId so the automatic force-refresh retry can still fire.
          deferredNativeError = st.error;
          return;
        }
        if (
          !st.loaded &&
          youtubeVideoIdRef.current &&
          !ytForceRefreshAttemptedRef.current
        ) {
          triggerYoutubeNativeForceRefresh();
          return;
        }
        setError(st.error);
      } else if (st.loaded) {
        deferredNativeError = null;
        setError(null);
      }
      setIsTorrentStream(st.isTorrentStream);
      const nextEof = Boolean(st.eofReached);
      const nextIsPlaying = st.loaded && !st.paused && !nextEof;
      setIsPlaying(nextIsPlaying);
      setEofReached(nextEof);
      if (nextEof && !prevNativeEofRef.current && !eofFiredRef.current) {
        eofFiredRef.current = true;
        onEndedRef.current?.();
      } else if (!nextEof) {
        eofFiredRef.current = false;
      }
      prevNativeEofRef.current = nextEof;

      if (Number.isFinite(st.duration) && st.duration > 0) {
        setDuration(st.duration);
      }
      if (
        typeof st.demuxerCacheTime === "number" &&
        Number.isFinite(st.demuxerCacheTime) &&
        st.demuxerCacheTime > 0
      ) {
        setDemuxerCacheTime(st.demuxerCacheTime);
      }
      setPausedForCache(st.pausedForCache);
      setBufferingPercent(st.bufferingPercent);
      if (Number.isFinite(st.speed) && st.speed > 0) {
        setPlaybackRate(st.speed);
      }
      setTracks(st.tracks);
      if (Array.isArray(st.chapters)) {
        setChapters(st.chapters);
      }
      setSelectedAudioTrackId(st.audioTrackId);
      setSelectedSubtitleTrackId(st.subtitleTrackId);
      setLiveSubText(st.liveSubText);
      setLiveSubStart(st.liveSubStart ?? null);
      setLiveSubEnd(st.liveSubEnd ?? null);
      if (Array.isArray(st.forcedScriptKeys)) {
        const nextForced = st.forcedScriptKeys;
        setForcedScriptKeys((prev) =>
          prev.length === nextForced.length &&
          prev.every((k, i) => k === nextForced[i])
            ? prev
            : nextForced,
        );
      }

      // Apply or synchronize volume, mute, and videoEnabled
      const stateVideoEnabled = st.videoEnabled ?? true;
      if (st.loaded && !initialAudioPrefsAppliedRef.current) {
        initialAudioPrefsAppliedRef.current = true;
        lastNativeVolumeRef.current = st.volume;
        lastNativeMutedRef.current = st.muted;
        lastNativeVideoEnabledRef.current = stateVideoEnabled;
        if (Number.isFinite(st.volume) && volumeRef.current !== Math.round(st.volume)) {
          void services
            .nativeVideoCommand({ type: "setVolume", volume: volumeRef.current })
            .catch(() => {});
        }
        if (mutedRef.current !== st.muted) {
          void services
            .nativeVideoCommand({ type: "setMute", muted: mutedRef.current })
            .catch(() => {});
        }
        if (videoEnabledRef.current !== stateVideoEnabled) {
          void services
            .nativeVideoCommand({
              type: "setVideoEnabled",
              enabled: videoEnabledRef.current,
            })
            .catch(() => {});
        }
      } else if (initialAudioPrefsAppliedRef.current) {
        if (Number.isFinite(st.volume) && st.volume !== lastNativeVolumeRef.current) {
          lastNativeVolumeRef.current = st.volume;
          const nextVol = clampVolume(st.volume, 150);
          volumeRef.current = nextVol;
          setVolumeState(nextVol);
        }
        if (st.muted !== lastNativeMutedRef.current) {
          lastNativeMutedRef.current = st.muted;
          mutedRef.current = st.muted;
          setMutedState(st.muted);
        }
        if (
          st.videoEnabled !== undefined &&
          st.videoEnabled !== lastNativeVideoEnabledRef.current
        ) {
          lastNativeVideoEnabledRef.current = st.videoEnabled;
          videoEnabledRef.current = st.videoEnabled;
          setVideoEnabledState(st.videoEnabled);
        }
      }

      // Handle A-B loop inside native mode
      const loopTarget = onAbLoopTickRef.current?.(st.timePos);
      if (loopTarget != null) {
        setCurrentTime(loopTarget);
        void services
          .nativeVideoCommand({ type: "seek", seconds: loopTarget })
          .catch(() => {});
        onCueTickRef.current?.(loopTarget, nextIsPlaying);
      } else {
        setCurrentTime(st.timePos);
        onCueTickRef.current?.(st.timePos, nextIsPlaying);
      }

      // Restore position & play/pause state after a native quality switch
      if (st.loaded && qualityResumePendingRef.current) {
        qualityResumePendingRef.current = false;
        const target = qualityResumePosRef.current;
        qualityResumePosRef.current = null;
        const shouldPlay = qualityResumePlayRef.current;
        qualityResumePlayRef.current = false;
        if (target != null && target > 0.5) {
          void services
            .nativeVideoCommand({ type: "seek", seconds: target })
            .catch(() => {});
        }
        if (!shouldPlay) {
          void services
            .nativeVideoCommand({ type: "pause" })
            .catch(() => {});
        }
      }

      // Restore initial playback position, speed & audio track once loaded
      const initPlayback = initialPlaybackRef.current;
      if (st.loaded && !initialSeekDoneRef.current) {
        initialSeekDoneRef.current = true;
        if (initPlayback?.playbackRate && initPlayback.playbackRate !== 1) {
          void services
            .nativeVideoCommand({
              type: "setSpeed",
              speed: initPlayback.playbackRate,
            })
            .catch(() => {});
        }
        if (!isLiveRef.current && initPlayback && initPlayback.positionSeconds > 1) {
          void services
            .nativeVideoCommand({
              type: "seek",
              seconds: initPlayback.positionSeconds,
            })
            .catch(() => {});
        }
      }
      if (
        st.loaded &&
        !initialAudioAppliedRef.current &&
        initPlayback?.audioTrack &&
        st.tracks.length > 0
      ) {
        const wanted = initPlayback.audioTrack.toLowerCase();
        const match = st.tracks.find(
          (t) =>
            t.trackType === "audio" &&
            (String(t.id) === wanted ||
              t.title?.toLowerCase() === wanted ||
              t.lang?.toLowerCase() === wanted),
        );
        if (match) {
          initialAudioAppliedRef.current = true;
          if (match.id !== st.audioTrackId) {
            void services
              .nativeVideoCommand({ type: "setAudioTrack", trackId: match.id })
              .catch(() => {});
          }
        }
      }
    };

    const boot = async () => {
      let caps: VideoBackendCapabilities | null = null;
      try {
        caps = await services.getVideoBackendCapabilities();
      } catch {
        caps = {
          activeBackend: "html5",
          libmpvAvailable: false,
          libmpvVersion: null,
          loadedPath: null,
          surfaceBackend: "html5",
          fallbackReason: "Capabilities check unavailable",
        };
      }
      if (!active) return;
      setCapabilities(caps);

      if (!isConnectUnit && caps.activeBackend === "libmpv" && caps.libmpvAvailable) {
        try {
          await pendingNativeUnmount;
          if (!active) return;
          const rect = readStageRect(stageRef.current) ?? {
            x: 0,
            y: 0,
            width: 640,
            height: 360,
            dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
          };
          unsubNative = await services.subscribeNativeVideoState(applyNativeState);
          if (!active) {
            unsubNative?.();
            unsubNative = null;
            return;
          }
          await services.nativeVideoMount(rect);
          mountedNative = true;
          if (!active) {
            document.documentElement.removeAttribute("data-native-video-active");
            const p = Promise.resolve(services.nativeVideoUnmount()).catch(() => {});
            pendingNativeUnmount = pendingNativeUnmount.then(() => p);
            await pendingNativeUnmount;
            mountedNative = false;
            return;
          }
          document.documentElement.setAttribute("data-native-video-active", "true");
          setBackend("libmpv");
          nativeInitialLoadInFlight = true;
          deferredNativeError = null;
          const loaded = forceRefreshThisBoot
            ? await services.nativeVideoLoad(unitUid, null, true)
            : await services.nativeVideoLoad(unitUid);
          nativeInitialLoadInFlight = false;
          if (!active) return;
          setIsTorrentStream(loaded.isTorrentStream);
          const loadedIsLive = resolveEffectiveIsLive(
            loaded.isLive,
            loaded.liveStatus,
          );
          isLiveRef.current = loadedIsLive;
          setIsLive(loadedIsLive);
          setLiveStatus(loaded.liveStatus ?? null);
          youtubeVideoIdRef.current = loaded.youtubeVideoId ?? null;
          setYoutubeVideoId(loaded.youtubeVideoId ?? null);
          setAvailableQualities(loaded.availableQualities ?? []);
          setActiveQualityHeight(loaded.activeQuality ?? null);
          const pendingError = deferredNativeError;
          deferredNativeError = null;
          if (pendingError) {
            if (loaded.youtubeVideoId && !ytForceRefreshAttemptedRef.current) {
              triggerYoutubeNativeForceRefresh();
            } else {
              setError(pendingError);
            }
          } else {
            applyNativeState(loaded.state);
          }
          return;
        } catch {
          nativeInitialLoadInFlight = false;
          deferredNativeError = null;
          // Graceful runtime fallback to HTML5 <video> if native mount/load fails
          if (mountedNative) {
            const p = Promise.resolve(services.nativeVideoUnmount()).catch(() => {});
            pendingNativeUnmount = pendingNativeUnmount.then(() => p);
            await pendingNativeUnmount;
            mountedNative = false;
          }
          document.documentElement.removeAttribute("data-native-video-active");
          unsubNative?.();
          unsubNative = null;
        }
      }

      // HTML5 fallback path
      setBackend("html5");
      try {
        const resolved = forceRefreshThisBoot
          ? await services.resolveUnitVideoStream(
              unitUid,
              undefined,
              undefined,
              undefined,
              true,
            )
          : await services.resolveUnitVideoStream(unitUid);
        if (!active) return;
        setStreamUrl(resolved.streamUrl || null);
        setIsConnectHostStream(
          Boolean(resolved.isConnectHostStream ?? isConnectUnit),
        );
        const resolvedIsLive = resolveEffectiveIsLive(
          resolved.isLive,
          resolved.liveStatus,
        );
        isLiveRef.current = resolvedIsLive;
        setIsLive(resolvedIsLive);
        setLiveStatus(resolved.liveStatus ?? null);
        youtubeVideoIdRef.current = resolved.youtubeVideoId ?? null;
        setYoutubeVideoId(resolved.youtubeVideoId ?? null);
        setAvailableQualities(resolved.availableQualities ?? []);
        setActiveQualityHeight(resolved.activeQuality ?? null);
        setConnectVideoQuality(resolved.connectVideoQuality ?? "original");
        setSupportsTranscode(
          Boolean(resolved.supportsTranscode ?? resolved.isConnectHostStream),
        );
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void boot().finally(() => {
      if (active) setLoading(false);
    });

    return () => {
      active = false;
      unsubNative?.();
      if (mountedNative) {
        document.documentElement.removeAttribute("data-native-video-active");
        const p = Promise.resolve(services.nativeVideoUnmount()).catch(() => {});
        pendingNativeUnmount = pendingNativeUnmount.then(() => p);
      }
    };
  }, [isConnectUnit, reloadNonce, services, stageRef, unitUid]);

  // 2. Sync native underlay geometry on resize / fullscreen / DPI scale change
  useEffect(() => {
    if (backend !== "libmpv") return;
    let disposed = false;
    const syncRect = () => {
      const rect = readStageRect(stageRef.current);
      if (rect && rect.width > 0 && rect.height > 0) {
        void services.nativeVideoSetRect(rect).catch(() => {});
      }
    };
    syncRect();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stageRef.current) {
      ro = new ResizeObserver(syncRect);
      ro.observe(stageRef.current);
    }
    let fullscreenTimer: number | null = null;
    const onFullscreenChange = () => {
      syncRect();
      window.requestAnimationFrame(syncRect);
      if (fullscreenTimer !== null) window.clearTimeout(fullscreenTimer);
      fullscreenTimer = window.setTimeout(syncRect, 120);
    };
    let cleanupDprListener: (() => void) | null = null;
    const observeDpr = () => {
      cleanupDprListener?.();
      cleanupDprListener = null;
      if (
        disposed ||
        typeof window === "undefined" ||
        typeof window.matchMedia !== "function"
      ) {
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      if (!mq || typeof mq.addEventListener !== "function") return;
      const onDprChange = () => {
        if (disposed) return;
        syncRect();
        observeDpr();
      };
      mq.addEventListener("change", onDprChange);
      cleanupDprListener = () => {
        mq.removeEventListener("change", onDprChange);
      };
    };
    observeDpr();
    window.addEventListener("resize", syncRect);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      disposed = true;
      ro?.disconnect();
      cleanupDprListener?.();
      cleanupDprListener = null;
      if (fullscreenTimer !== null) window.clearTimeout(fullscreenTimer);
      window.removeEventListener("resize", syncRect);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [backend, services, stageRef]);

  const sendNative = useCallback(
    (cmd: NativeVideoCommand) => {
      void services.nativeVideoCommand(cmd).catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
    },
    [services],
  );

  const play = useCallback(() => {
    if (backend === "libmpv") {
      sendNative({ type: "play" });
    } else if (videoRef.current) {
      void videoRef.current.play().catch(() => {});
    }
  }, [backend, sendNative, videoRef]);

  const pause = useCallback(() => {
    if (backend === "libmpv") {
      sendNative({ type: "pause" });
    } else if (videoRef.current) {
      videoRef.current.pause();
    }
  }, [backend, sendNative, videoRef]);

  const togglePlayPause = useCallback(() => {
    if (backend === "libmpv") {
      sendNative({ type: "togglePause" });
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  }, [backend, sendNative, videoRef]);

  const seekTo = useCallback(
    (seconds: number) => {
      const clamped = Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds);
      setCurrentTime(clamped);
      if (duration <= 0 || clamped < duration - 0.5) {
        setEofReached(false);
        eofFiredRef.current = false;
        prevNativeEofRef.current = false;
      }
      if (backend === "libmpv") {
        sendNative({ type: "seek", seconds: clamped });
      } else if (videoRef.current) {
        videoRef.current.currentTime = clamped;
      }
      onPersistRef.current(
        clamped,
        duration,
        playbackRate,
        currentAudioLabel(selectedAudioTrackId),
      );
    },
    [backend, currentAudioLabel, duration, playbackRate, selectedAudioTrackId, sendNative, videoRef],
  );

  const liveEdgeSeconds = useMemo(() => {
    if (backend === "libmpv") {
      return Math.max(demuxerCacheTime, duration, currentTime);
    }
    return Math.max(html5SeekableEnd, duration, currentTime);
  }, [backend, currentTime, demuxerCacheTime, duration, html5SeekableEnd]);

  const liveLagSeconds = useMemo(() => {
    if (!isLive) return 0;
    return Math.max(0, liveEdgeSeconds - currentTime);
  }, [currentTime, isLive, liveEdgeSeconds]);

  const isAtLiveEdge = !isLive || liveLagSeconds <= 20;

  const jumpToLive = useCallback(async () => {
    setEofReached(false);
    eofFiredRef.current = false;
    prevNativeEofRef.current = false;
    if (backend === "libmpv") {
      try {
        await services.nativeVideoCommand({ type: "seekLive" });
        if (Number.isFinite(liveEdgeSeconds) && liveEdgeSeconds > 0) {
          setCurrentTime(Math.max(0, liveEdgeSeconds - 1));
        }
      } catch {
        // Fallback: reload the live stream at the current live edge if seeking fails.
        try {
          const reloaded = await services.nativeVideoLoad(unitUid);
          const reloadedIsLive = resolveEffectiveIsLive(
            reloaded.isLive ?? isLive,
            reloaded.liveStatus ?? liveStatus,
          );
          isLiveRef.current = reloadedIsLive;
          setIsLive(reloadedIsLive);
          setLiveStatus(reloaded.liveStatus ?? liveStatus);
          if (reloaded.youtubeVideoId) {
            setYoutubeVideoId(reloaded.youtubeVideoId);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    let target = liveEdgeSeconds;
    if (v.seekable && v.seekable.length > 0) {
      const end = v.seekable.end(v.seekable.length - 1);
      if (Number.isFinite(end) && end > 0) {
        target = end;
        setHtml5SeekableEnd(end);
      }
    }
    if (Number.isFinite(target) && target > 0) {
      const seekTarget = Math.max(0, target - 1);
      try {
        v.currentTime = seekTarget;
        setCurrentTime(seekTarget);
      } catch {
        // Ignore seek errors on non-seekable live streams
      }
    }
    void v.play().catch(() => {});
  }, [backend, isLive, liveEdgeSeconds, liveStatus, services, unitUid, videoRef]);

  const setSpeed = useCallback(
    (speed: number) => {
      setPlaybackRate(speed);
      if (backend === "libmpv") {
        sendNative({ type: "setSpeed", speed });
      } else if (videoRef.current) {
        videoRef.current.playbackRate = speed;
      }
    },
    [backend, sendNative, videoRef],
  );

  const setVolume = useCallback(
    (vol: number) => {
      const maxVol = backend === "libmpv" ? 150 : 100;
      const clamped = clampVolume(vol, maxVol);
      volumeRef.current = clamped;
      setVolumeState(clamped);
      if (backend === "libmpv") {
        lastNativeVolumeRef.current = clamped;
        sendNative({ type: "setVolume", volume: clamped });
      } else if (videoRef.current) {
        videoRef.current.volume = Math.max(0, Math.min(1, clamped / 100));
      }
    },
    [backend, sendNative, videoRef],
  );

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMutedState(next);
    if (backend === "libmpv") {
      lastNativeMutedRef.current = next;
      sendNative({ type: "setMute", muted: next });
    } else if (videoRef.current) {
      videoRef.current.muted = next;
    }
  }, [backend, sendNative, videoRef]);

  const setVideoEnabled = useCallback(
    (enabled: boolean) => {
      videoEnabledRef.current = enabled;
      setVideoEnabledState(enabled);
      if (backend === "libmpv") {
        lastNativeVideoEnabledRef.current = enabled;
        sendNative({ type: "setVideoEnabled", enabled });
      }
    },
    [backend, sendNative],
  );

  const setAudioTrack = useCallback(
    (trackId: number) => {
      setSelectedAudioTrackId(trackId);
      if (backend === "libmpv") {
        sendNative({ type: "setAudioTrack", trackId });
      }
      const match = tracks.find((t) => t.trackType === "audio" && t.id === trackId);
      onPersistRef.current(
        currentTime,
        duration,
        playbackRate,
        match ? match.title || match.lang || String(match.id) : String(trackId),
      );
    },
    [backend, currentTime, duration, playbackRate, sendNative, tracks],
  );

  const setNativeSubtitleTrack = useCallback(
    (trackId: number | null) => {
      setSelectedSubtitleTrackId(trackId);
      if (trackId == null) {
        setLiveSubText(null);
      }
      if (backend === "libmpv") {
        sendNative({ type: "setSubtitleTrack", trackId });
      }
    },
    [backend, sendNative],
  );

  const sendKeypress = useCallback(
    (key: string) => {
      if (backend === "libmpv") {
        void services.nativeVideoCommand({ type: "keypress", key }).catch(() => {});
      }
    },
    [backend, services],
  );

  const triggerScriptBinding = useCallback(
    (name: string) => {
      if (backend === "libmpv") {
        void services
          .nativeVideoCommand({ type: "scriptBinding", name })
          .catch(() => {});
      }
    },
    [backend, services],
  );

  const captureFrame = useCallback(async (): Promise<string | null> => {
    if (backend === "libmpv") {
      try {
        return await services.captureNativeVideoFrame(1280);
      } catch {
        return null;
      }
    }
    return captureHtml5Frame(videoRef.current);
  }, [backend, services, videoRef]);

  const audioTracks = useMemo(
    () => tracks.filter((t) => t.trackType === "audio"),
    [tracks],
  );
  const embeddedSubtitleTracks = useMemo(
    () => tracks.filter((t) => t.trackType === "sub" && !t.external),
    [tracks],
  );

  const setConnectQuality = useCallback(
    async (quality: ConnectVideoQuality): Promise<void> => {
      setChangingQuality(true);
      setError(null);
      const pos = Math.max(0, currentTime);
      const wasPlaying = isPlaying;
      try {
        const resolved = await services.resolveUnitVideoStream(
          unitUid,
          quality,
          pos > 0 ? pos : undefined,
        );
        setConnectVideoQuality(resolved.connectVideoQuality ?? quality);
        setIsConnectHostStream(
          Boolean(resolved.isConnectHostStream ?? true),
        );
        setSupportsTranscode(
          Boolean(resolved.supportsTranscode ?? true),
        );
        if (resolved.streamUrl) {
          qualityResumePosRef.current = quality === "original" ? pos : null;
          qualityResumePlayRef.current = wasPlaying;
          setStreamUrl(resolved.streamUrl);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setChangingQuality(false);
      }
    },
    [currentTime, isPlaying, services, unitUid],
  );

  const setYoutubeQuality = useCallback(
    async (maxHeight: number | null): Promise<void> => {
      setChangingQuality(true);
      setError(null);
      const pos = Math.max(0, currentTime);
      const wasPlaying = isPlaying;
      try {
        if (backend === "libmpv") {
          qualityResumePendingRef.current = true;
          qualityResumePosRef.current = isLive ? null : pos;
          qualityResumePlayRef.current = wasPlaying;
          const loaded = await services.nativeVideoLoad(unitUid, maxHeight);
          setSelectedQualityHeight(maxHeight);
          if (loaded.availableQualities && loaded.availableQualities.length > 0) {
            setAvailableQualities(loaded.availableQualities);
          }
          setActiveQualityHeight(loaded.activeQuality ?? maxHeight);
          const qIsLive = resolveEffectiveIsLive(
            loaded.isLive,
            loaded.liveStatus,
          );
          isLiveRef.current = qIsLive;
          setIsLive(qIsLive);
          setLiveStatus(loaded.liveStatus ?? null);
        } else {
          const resolved = await services.resolveUnitVideoStream(
            unitUid,
            undefined,
            undefined,
            maxHeight,
          );
          setSelectedQualityHeight(maxHeight);
          if (
            resolved.availableQualities &&
            resolved.availableQualities.length > 0
          ) {
            setAvailableQualities(resolved.availableQualities);
          }
          setActiveQualityHeight(resolved.activeQuality ?? maxHeight);
          if (resolved.streamUrl) {
            qualityResumePosRef.current = isLive ? null : pos;
            qualityResumePlayRef.current = wasPlaying;
            setStreamUrl(resolved.streamUrl);
          }
        }
      } catch (err) {
        qualityResumePendingRef.current = false;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setChangingQuality(false);
      }
    },
    [backend, currentTime, isLive, isPlaying, services, unitUid],
  );

  const html5Handlers = useMemo(
    () => ({
      onLoadedMetadata: (v: HTMLVideoElement) => {
        if (Number.isFinite(v.duration) && v.duration > 0) {
          setDuration(v.duration);
        }
        if (v.seekable && v.seekable.length > 0) {
          const end = v.seekable.end(v.seekable.length - 1);
          if (Number.isFinite(end) && end > 0) {
            setHtml5SeekableEnd(end);
          }
        }
        v.playbackRate = playbackRate;
        v.volume = Math.max(0, Math.min(1, volumeRef.current / 100));
        v.muted = mutedRef.current;
        if (qualityResumePosRef.current != null) {
          const target = qualityResumePosRef.current;
          qualityResumePosRef.current = null;
          if (target > 0) {
            v.currentTime = target;
          }
          if (qualityResumePlayRef.current) {
            qualityResumePlayRef.current = false;
            void v.play().catch(() => {});
          }
          return;
        }
        if (qualityResumePlayRef.current) {
          qualityResumePlayRef.current = false;
          void v.play().catch(() => {});
        }
        const initPlayback = initialPlaybackRef.current;
        if (
          !initialSeekDoneRef.current &&
          initPlayback &&
          initPlayback.positionSeconds > 1
        ) {
          v.currentTime = initPlayback.positionSeconds;
          initialSeekDoneRef.current = true;
        }
      },
      onPlay: () => {
        setIsPlaying(true);
        setEofReached(false);
        eofFiredRef.current = false;
      },
      onPause: (v: HTMLVideoElement) => {
        setIsPlaying(false);
        onPersistRef.current(
          v.currentTime,
          v.duration || duration,
          playbackRate,
          latestAudioTrackRef.current,
        );
      },
      onTimeUpdate: (v: HTMLVideoElement) => {
        const t = v.currentTime;
        const playing = !v.paused && !v.ended;
        if (v.seekable && v.seekable.length > 0) {
          const end = v.seekable.end(v.seekable.length - 1);
          if (Number.isFinite(end) && end > 0) {
            setHtml5SeekableEnd(end);
          }
        }
        if (duration > 0 && t < duration - 0.5 && eofFiredRef.current) {
          eofFiredRef.current = false;
          setEofReached(false);
        }
        const loopTarget = onAbLoopTickRef.current?.(t);
        if (loopTarget != null) {
          v.currentTime = loopTarget;
          setCurrentTime(loopTarget);
          onCueTickRef.current?.(loopTarget, playing);
          return;
        }
        setCurrentTime(t);
        onCueTickRef.current?.(t, playing);
      },
      onEnded: () => {
        setIsPlaying(false);
        setEofReached(true);
        if (!eofFiredRef.current) {
          eofFiredRef.current = true;
          onEndedRef.current?.();
        }
      },
      onError: () => {
        if (!youtubeVideoIdRef.current || ytForceRefreshAttemptedRef.current) {
          return false;
        }
        ytForceRefreshAttemptedRef.current = true;
        setError(null);
        setLoading(true);
        void services
          .resolveUnitVideoStream(
            unitUid,
            undefined,
            undefined,
            activeQualityHeightRef.current,
            true,
          )
          .then((resolved) => {
            setStreamUrl(resolved.streamUrl || null);
            setIsLive(Boolean(resolved.isLive));
            setLiveStatus(resolved.liveStatus ?? null);
            if (resolved.youtubeVideoId) {
              youtubeVideoIdRef.current = resolved.youtubeVideoId;
              setYoutubeVideoId(resolved.youtubeVideoId);
            }
            setAvailableQualities(resolved.availableQualities ?? []);
            setActiveQualityHeight(resolved.activeQuality ?? null);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setLoading(false);
          });
        return true;
      },
    }),
    [duration, playbackRate, services, unitUid],
  );

  const retryLoad = useCallback(() => {
    forceRefreshOnBootRef.current = true;
    setError(null);
    setLoading(true);
    setReloadNonce((n) => n + 1);
  }, []);

  return {
    backend,
    capabilities,
    loading,
    error,
    streamUrl,
    isTorrentStream,
    isConnectHostStream,
    isLive,
    liveStatus,
    youtubeVideoId,
    liveEdgeSeconds,
    liveLagSeconds,
    isAtLiveEdge,
    connectVideoQuality,
    supportsTranscode,
    changingQuality,
    availableQualities,
    selectedQualityHeight,
    activeQualityHeight,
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
    forcedScriptKeys:
      backend === "libmpv" ? forcedScriptKeys : EMPTY_FORCED_SCRIPT_KEYS,
    togglePlayPause,
    play,
    pause,
    seekTo,
    jumpToLive,
    setSpeed,
    setVolume,
    toggleMute,
    setVideoEnabled,
    setConnectQuality,
    setYoutubeQuality,
    setAudioTrack,
    setNativeSubtitleTrack,
    sendKeypress,
    triggerScriptBinding,
    captureFrame,
    retryLoad,
    html5Handlers,
  };
}
