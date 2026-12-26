import { useEffect, useRef } from "react";

export interface UseMediaSessionOptions {
  title: string;
  artist: string;
  artworkUrl?: string | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  onPlay: () => void;
  onPause: () => void;
  onSeekTo: (sec: number) => void;
  onStepBackward: () => void;
  onStepForward: () => void;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
}

function getMediaSession(): MediaSession | null {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
    return null;
  }
  return navigator.mediaSession ?? null;
}

function safeSetActionHandler(
  session: MediaSession,
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null,
): void {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Some platforms/browsers do not support every MediaSessionAction
  }
}

export function useMediaSession(opts: UseMediaSessionOptions): void {
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;

  const {
    title,
    artist,
    artworkUrl,
    isPlaying,
    currentTime,
    duration,
    playbackRate,
  } = opts;
  const hasPrevEpisode = Boolean(opts.onPrevEpisode);
  const hasNextEpisode = Boolean(opts.onNextEpisode);

  // Sync track metadata
  useEffect(() => {
    const session = getMediaSession();
    if (!session || typeof MediaMetadata === "undefined") return;
    try {
      session.metadata = new MediaMetadata({
        title: title || "Kyaru Watch",
        artist: artist || "Kyaru",
        artwork: artworkUrl ? [{ src: artworkUrl }] : [],
      });
    } catch {
      // ignore unsupported metadata payloads
    }
  }, [title, artist, artworkUrl]);

  // Sync playback state
  useEffect(() => {
    const session = getMediaSession();
    if (!session) return;
    try {
      session.playbackState = isPlaying ? "playing" : "paused";
    } catch {
      // ignore
    }
  }, [isPlaying]);

  // Sync timeline position state
  useEffect(() => {
    const session = getMediaSession();
    if (!session || typeof session.setPositionState !== "function") return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const clampedPos = Math.max(
      0,
      Math.min(duration, Number.isFinite(currentTime) ? currentTime : 0),
    );
    const safeRate =
      Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    try {
      session.setPositionState({
        duration,
        playbackRate: safeRate,
        position: clampedPos,
      });
    } catch {
      // ignore RangeError / TypeError from strict browser implementations
    }
  }, [currentTime, duration, playbackRate]);

  // Register transport action handlers
  useEffect(() => {
    const session = getMediaSession();
    if (!session) return;

    safeSetActionHandler(session, "play", () => {
      callbacksRef.current.onPlay();
    });
    safeSetActionHandler(session, "pause", () => {
      callbacksRef.current.onPause();
    });
    safeSetActionHandler(session, "seekto", (details) => {
      if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
        callbacksRef.current.onSeekTo(details.seekTime);
      }
    });
    safeSetActionHandler(session, "seekbackward", () => {
      callbacksRef.current.onStepBackward();
    });
    safeSetActionHandler(session, "seekforward", () => {
      callbacksRef.current.onStepForward();
    });
    safeSetActionHandler(
      session,
      "previoustrack",
      hasPrevEpisode
        ? () => {
            callbacksRef.current.onPrevEpisode?.();
          }
        : null,
    );
    safeSetActionHandler(
      session,
      "nexttrack",
      hasNextEpisode
        ? () => {
            callbacksRef.current.onNextEpisode?.();
          }
        : null,
    );

    return () => {
      safeSetActionHandler(session, "play", null);
      safeSetActionHandler(session, "pause", null);
      safeSetActionHandler(session, "seekto", null);
      safeSetActionHandler(session, "seekbackward", null);
      safeSetActionHandler(session, "seekforward", null);
      safeSetActionHandler(session, "previoustrack", null);
      safeSetActionHandler(session, "nexttrack", null);
      try {
        session.playbackState = "none";
      } catch {
        // ignore
      }
    };
  }, [hasPrevEpisode, hasNextEpisode]);
}
