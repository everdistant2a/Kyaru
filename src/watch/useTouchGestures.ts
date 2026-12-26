import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import type { TouchDoubleTapAction } from "./watchPreferences";

export interface TouchGestureFeedback {
  kind: "seek" | "cue" | "volume" | "brightness" | "speed";
  label: string;
}

export interface UseTouchGesturesOptions {
  enabled: boolean;
  doubleTapAction: TouchDoubleTapAction;
  longPressSpeed: number;
  currentTime: number;
  duration: number;
  volume: number;
  brightness: number;
  playbackRate: number;
  onSeekTo: (seconds: number) => void;
  onStepCue: (dir: -1 | 1) => void;
  onSetVolume: (vol: number) => void;
  onSetBrightness: (b: number) => void;
  onSetTempSpeed: (speed: number | null) => void;
  onSingleTapStage: () => void;
}

const INTERACTIVE_EXCLUSION_SELECTOR =
  '[data-subtitle-overlay], [data-player-osc], button, input, select, textarea, a, [role="button"], [role="slider"]';

const MOVE_CANCEL_LONG_PRESS_PX = 14;
const DRAG_ACTIVATION_PX = 18;
const LONG_PRESS_DELAY_MS = 450;
const DOUBLE_TAP_WINDOW_MS = 280;
const FEEDBACK_LINGER_MS = 900;
const MIN_BRIGHTNESS = 0.3;
const MAX_BRIGHTNESS = 1.5;

type DragMode = "none" | "seek" | "brightness" | "volume";

interface ActiveTouchSession {
  pointerId: number;
  startX: number;
  startY: number;
  rectLeft: number;
  rectWidth: number;
  rectHeight: number;
  startTime: number;
  startVolume: number;
  startBrightness: number;
  dragMode: DragMode;
  longPressActive: boolean;
  moved: boolean;
}

function clampSeek(seconds: number, duration: number): number {
  const floored = Math.max(0, seconds);
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(duration, floored);
  }
  return floored;
}

function formatSpeedLabel(speed: number): string {
  const fixed = Number.isFinite(speed) ? speed.toFixed(2) : "2";
  const trimmed = fixed.replace(/\.?0+$/, "");
  return `${trimmed}×`;
}

function isExcludedTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") {
    return false;
  }
  return Boolean((target as Element).closest(INTERACTIVE_EXCLUSION_SELECTOR));
}

function getStageRect(el: HTMLElement | null): {
  left: number;
  width: number;
  height: number;
} {
  const rect = el?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) {
    return { left: rect.left, width: rect.width, height: rect.height };
  }
  const fallbackW =
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 800;
  const fallbackH =
    typeof window !== "undefined" && window.innerHeight > 0
      ? window.innerHeight
      : 450;
  return { left: 0, width: fallbackW, height: fallbackH };
}

export function useTouchGestures(opts: UseTouchGesturesOptions): {
  handlers: {
    onPointerDown: (e: PointerEvent<HTMLElement>) => void;
    onPointerMove: (e: PointerEvent<HTMLElement>) => void;
    onPointerUp: (e: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: PointerEvent<HTMLElement>) => void;
  };
  feedback: TouchGestureFeedback | null;
} {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [feedback, setFeedback] = useState<TouchGestureFeedback | null>(null);

  const sessionRef = useRef<ActiveTouchSession | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapRef = useRef<{ time: number; side: -1 | 1 } | null>(null);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const clearSingleTapTimer = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  const clearFeedbackTimer = useCallback(() => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  }, []);

  const showTransientFeedback = useCallback(
    (next: TouchGestureFeedback, autoHide: boolean) => {
      clearFeedbackTimer();
      setFeedback(next);
      if (autoHide) {
        feedbackTimerRef.current = setTimeout(() => {
          feedbackTimerRef.current = null;
          setFeedback(null);
        }, FEEDBACK_LINGER_MS);
      }
    },
    [clearFeedbackTimer],
  );

  const cancelActiveSession = useCallback(() => {
    clearLongPressTimer();
    const active = sessionRef.current;
    sessionRef.current = null;
    if (active?.longPressActive) {
      optsRef.current.onSetTempSpeed(null);
      setFeedback(null);
    } else if (active && active.dragMode !== "none") {
      clearFeedbackTimer();
      feedbackTimerRef.current = setTimeout(() => {
        feedbackTimerRef.current = null;
        setFeedback(null);
      }, 300);
    }
  }, [clearFeedbackTimer, clearLongPressTimer]);

  // If gestures get disabled mid-session, abort cleanly
  useEffect(() => {
    if (!opts.enabled) {
      clearSingleTapTimer();
      lastTapRef.current = null;
      cancelActiveSession();
    }
  }, [opts.enabled, cancelActiveSession, clearSingleTapTimer]);

  // Cleanup all timers & any active temp-speed hold on unmount
  useEffect(() => {
    return () => {
      clearLongPressTimer();
      clearSingleTapTimer();
      clearFeedbackTimer();
      if (sessionRef.current?.longPressActive) {
        optsRef.current.onSetTempSpeed(null);
      }
      sessionRef.current = null;
    };
  }, [clearFeedbackTimer, clearLongPressTimer, clearSingleTapTimer]);

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const cur = optsRef.current;
      if (!cur.enabled) return;
      if (e.pointerType !== "touch") return;
      if (isExcludedTarget(e.target)) return;

      // Multi-touch guard: cancel any active single-finger gesture
      if (sessionRef.current !== null) {
        cancelActiveSession();
        clearSingleTapTimer();
        lastTapRef.current = null;
        return;
      }

      const rect = getStageRect(e.currentTarget);
      const session: ActiveTouchSession = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        rectLeft: rect.left,
        rectWidth: rect.width,
        rectHeight: rect.height,
        startTime: cur.currentTime,
        startVolume: cur.volume,
        startBrightness: cur.brightness,
        dragMode: "none",
        longPressActive: false,
        moved: false,
      };
      sessionRef.current = session;

      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // jsdom / unsupported environments
      }

      clearLongPressTimer();
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null;
        const active = sessionRef.current;
        if (
          !active ||
          active.pointerId !== session.pointerId ||
          active.moved ||
          active.dragMode !== "none"
        ) {
          return;
        }
        clearSingleTapTimer();
        lastTapRef.current = null;
        active.longPressActive = true;
        const boost = optsRef.current.longPressSpeed;
        optsRef.current.onSetTempSpeed(boost);
        showTransientFeedback(
          { kind: "speed", label: formatSpeedLabel(boost) },
          false,
        );
      }, LONG_PRESS_DELAY_MS);
    },
    [
      cancelActiveSession,
      clearLongPressTimer,
      clearSingleTapTimer,
      showTransientFeedback,
    ],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const cur = optsRef.current;
      if (!cur.enabled || e.pointerType !== "touch") return;
      const session = sessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;

      const dx = e.clientX - session.startX;
      const dy = e.clientY - session.startY;
      const dist = Math.hypot(dx, dy);

      if (dist > MOVE_CANCEL_LONG_PRESS_PX) {
        session.moved = true;
        clearLongPressTimer();
      }

      if (session.longPressActive) {
        return;
      }

      if (session.dragMode === "none") {
        if (dist < DRAG_ACTIVATION_PX) return;
        clearSingleTapTimer();
        lastTapRef.current = null;

        if (Math.abs(dx) > Math.abs(dy) * 1.15) {
          session.dragMode = "seek";
        } else if (Math.abs(dy) > Math.abs(dx) * 1.15) {
          const midX = session.rectLeft + session.rectWidth / 2;
          session.dragMode = session.startX < midX ? "brightness" : "volume";
        } else {
          return;
        }
      }

      if (session.dragMode === "seek") {
        const deltaSec = (dx / Math.max(session.rectWidth, 200)) * 90;
        const target = clampSeek(session.startTime + deltaSec, cur.duration);
        const appliedDelta = Math.round(target - session.startTime);
        cur.onSeekTo(target);
        showTransientFeedback(
          {
            kind: "seek",
            label: `${appliedDelta >= 0 ? "+" : ""}${appliedDelta}s`,
          },
          false,
        );
      } else if (session.dragMode === "brightness") {
        const delta = (-dy / Math.max(session.rectHeight, 200)) * 1.2;
        const next =
          Math.round(
            Math.max(
              MIN_BRIGHTNESS,
              Math.min(MAX_BRIGHTNESS, session.startBrightness + delta),
            ) * 100,
          ) / 100;
        cur.onSetBrightness(next);
        showTransientFeedback(
          {
            kind: "brightness",
            label: `Brightness ${Math.round(next * 100)}%`,
          },
          false,
        );
      } else if (session.dragMode === "volume") {
        const maxVol = session.startVolume > 100 ? 150 : 100;
        const delta = (-dy / Math.max(session.rectHeight, 200)) * maxVol;
        const next = Math.round(
          Math.max(0, Math.min(maxVol, session.startVolume + delta)),
        );
        cur.onSetVolume(next);
        showTransientFeedback(
          { kind: "volume", label: `Volume ${next}%` },
          false,
        );
      }
    },
    [clearLongPressTimer, clearSingleTapTimer, showTransientFeedback],
  );

  const onPointerUp = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const cur = optsRef.current;
      if (e.pointerType !== "touch") return;
      const session = sessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;

      clearLongPressTimer();
      sessionRef.current = null;

      try {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }

      if (session.longPressActive) {
        cur.onSetTempSpeed(null);
        clearFeedbackTimer();
        setFeedback(null);
        return;
      }

      if (session.dragMode !== "none") {
        clearFeedbackTimer();
        feedbackTimerRef.current = setTimeout(() => {
          feedbackTimerRef.current = null;
          setFeedback(null);
        }, 400);
        return;
      }

      if (!cur.enabled || session.moved) {
        return;
      }

      // Clean tap
      const relX =
        session.rectWidth > 0
          ? (e.clientX - session.rectLeft) / session.rectWidth
          : 0.5;
      const side: -1 | 0 | 1 = relX < 0.38 ? -1 : relX > 0.62 ? 1 : 0;

      if (cur.doubleTapAction === "off" || side === 0) {
        clearSingleTapTimer();
        lastTapRef.current = null;
        cur.onSingleTapStage();
        return;
      }

      const now = Date.now();
      const prev = lastTapRef.current;
      if (prev && prev.side === side && now - prev.time <= DOUBLE_TAP_WINDOW_MS) {
        clearSingleTapTimer();
        lastTapRef.current = null;
        if (cur.doubleTapAction === "seek_5s") {
          const target = clampSeek(cur.currentTime + side * 5, cur.duration);
          cur.onSeekTo(target);
          showTransientFeedback(
            { kind: "seek", label: side < 0 ? "-5s" : "+5s" },
            true,
          );
        } else if (cur.doubleTapAction === "seek_10s") {
          const target = clampSeek(cur.currentTime + side * 10, cur.duration);
          cur.onSeekTo(target);
          showTransientFeedback(
            { kind: "seek", label: side < 0 ? "-10s" : "+10s" },
            true,
          );
        } else if (cur.doubleTapAction === "cue_step") {
          cur.onStepCue(side);
          showTransientFeedback(
            { kind: "cue", label: side < 0 ? "Prev cue" : "Next cue" },
            true,
          );
        }
        return;
      }

      lastTapRef.current = { time: now, side };
      clearSingleTapTimer();
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        lastTapRef.current = null;
        optsRef.current.onSingleTapStage();
      }, DOUBLE_TAP_WINDOW_MS);
    },
    [
      clearFeedbackTimer,
      clearLongPressTimer,
      clearSingleTapTimer,
      showTransientFeedback,
    ],
  );

  const onPointerCancel = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== "touch") return;
      const session = sessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      cancelActiveSession();
    },
    [cancelActiveSession],
  );

  return {
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
    },
    feedback,
  };
}
