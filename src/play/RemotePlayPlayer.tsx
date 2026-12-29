import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Camera,
  CheckCircle2,
  Cpu,
  Gamepad2,
  Loader2,
  MonitorSmartphone,
  MousePointerClick,
  Power,
  Radio,
  ShieldAlert,
  Sparkles,
  Touchpad,
  Volume2,
  Wifi,
  X,
} from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import type {
  AppServices,
  LineSnapshotEntry,
  MinePlayLineResult,
  PlayLineEvent,
  RemotePlayCatalogItem,
  RemotePlayInputEvent,
  RemotePlayInputPolicy,
  RemotePlayQuality,
  RemotePlaySessionState,
} from "../services/types";
import { segmentJapaneseForOverlay, sliceOverlayLookupText } from "./hookAlign";
import { VirtualGamepad } from "./VirtualGamepad";

export interface RemotePlayPlayerProps {
  services: AppServices;
  workUid?: string | null;
  workTitle?: string | null;
  recentLines: PlayLineEvent[];
  onClose: () => void;
}

type TouchMode = "direct_touch" | "trackpad";
type GamepadMode = "game" | "lookup";

interface LookupSelection {
  query: string;
  sentence: string;
}

const QUALITY_OPTIONS: Array<{ value: RemotePlayQuality; label: string }> = [
  { value: "low_720p30", label: "720p30" },
  { value: "balanced_720p60", label: "720p60" },
  { value: "high_1080p60", label: "1080p60" },
];

const POLICY_OPTIONS: Array<{ value: RemotePlayInputPolicy; label: string }> = [
  { value: "window_only", label: "Window Only" },
  { value: "bring_to_front", label: "Bring to Front" },
];

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0.5;
  return Math.max(0, Math.min(1, val));
}

function formatLineTime(tsMs: number): string {
  try {
    return new Date(tsMs).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function RemotePlayPlayer({
  services,
  workUid = null,
  workTitle = null,
  recentLines,
  onClose,
}: RemotePlayPlayerProps) {
  const [session, setSession] = useState<RemotePlaySessionState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [quality, setQuality] = useState<RemotePlayQuality>("balanced_720p60");
  const [inputPolicy, setInputPolicy] =
    useState<RemotePlayInputPolicy>("window_only");
  const [touchMode, setTouchMode] = useState<TouchMode>("direct_touch");
  const [gamepadMode, setGamepadMode] = useState<GamepadMode>("game");
  const [showGamepad, setShowGamepad] = useState(true);

  const [trackpadCursor, setTrackpadCursor] = useState({
    xNorm: 0.5,
    yNorm: 0.5,
  });
  const [catalog, setCatalog] = useState<RemotePlayCatalogItem[]>([]);
  const [snapshotLines, setSnapshotLines] = useState<LineSnapshotEntry[]>([]);

  const [lookupSelection, setLookupSelection] =
    useState<LookupSelection | null>(null);
  const [miningLineId, setMiningLineId] = useState<string | null>(null);
  const [minedToast, setMinedToast] = useState<MinePlayLineResult | null>(null);

  const mountedRef = useRef(true);
  const toastTimerRef = useRef<number | null>(null);
  const trackpadDraggingRef = useRef(false);
  const skipNextViewportClickRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      setLoading(true);
      setError(null);
      try {
        const [current, catalogList, snapshots] = await Promise.all([
          services.getRemotePlayStatus(),
          services.listRemotePlayCatalog().catch(() => [] as RemotePlayCatalogItem[]),
          services.listPlayLineSnapshots(20).catch(() => [] as LineSnapshotEntry[]),
        ]);
        if (cancelled) return;
        setCatalog(catalogList);
        setSnapshotLines(snapshots);

        if (current.active) {
          setSession(current);
          setQuality(current.quality);
          setInputPolicy(current.inputPolicy);
        } else {
          const started = await services.startRemotePlaySession({
            workUid: workUid ?? null,
            workTitle: workTitle ?? null,
            quality: "balanced_720p60",
            preferredTransport: "webrtc",
            inputPolicy: "window_only",
          });
          if (cancelled) return;
          setSession(started);
          setQuality(started.quality);
          setInputPolicy(started.inputPolicy);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, [services, workUid, workTitle]);

  const showMinedConfirmation = useCallback((res: MinePlayLineResult) => {
    setMinedToast(res);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setMinedToast(null);
      toastTimerRef.current = null;
    }, 5000);
  }, []);

  const dispatchInput = useCallback(
    async (event: RemotePlayInputEvent) => {
      setError(null);
      try {
        const next = await services.sendRemotePlayInput(event);
        if (mountedRef.current) {
          setSession(next);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [services],
  );

  const handleRestartWithSettings = useCallback(
    async (opts: {
      nextWorkUid?: string | null;
      nextWorkTitle?: string | null;
      nextQuality?: RemotePlayQuality;
      nextPolicy?: RemotePlayInputPolicy;
    }) => {
      const targetQuality = opts.nextQuality ?? quality;
      const targetPolicy = opts.nextPolicy ?? inputPolicy;
      const targetUid =
        opts.nextWorkUid !== undefined
          ? opts.nextWorkUid
          : (session?.workUid ?? workUid ?? null);
      const targetTitle =
        opts.nextWorkTitle !== undefined
          ? opts.nextWorkTitle
          : (session?.workTitle ?? workTitle ?? null);

      setBusy(true);
      setError(null);
      try {
        const next = await services.startRemotePlaySession({
          workUid: targetUid,
          workTitle: targetTitle,
          quality: targetQuality,
          preferredTransport: session?.transport ?? "webrtc",
          inputPolicy: targetPolicy,
        });
        if (mountedRef.current) {
          setSession(next);
          setQuality(next.quality);
          setInputPolicy(next.inputPolicy);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [inputPolicy, quality, services, session, workTitle, workUid],
  );

  const handleQualityChange = (nextQuality: RemotePlayQuality) => {
    setQuality(nextQuality);
    if (session?.active) {
      void handleRestartWithSettings({ nextQuality });
    }
  };

  const handlePolicyChange = (nextPolicy: RemotePlayInputPolicy) => {
    setInputPolicy(nextPolicy);
    if (session?.active) {
      void handleRestartWithSettings({ nextPolicy });
    }
  };

  const handleTargetWorkChange = (nextUid: string) => {
    const chosen = catalog.find((c) => c.workUid === nextUid) ?? null;
    void handleRestartWithSettings({
      nextWorkUid: chosen ? chosen.workUid : null,
      nextWorkTitle: chosen ? chosen.title : null,
    });
  };

  const handleFallbackToTlsWs = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await services.fallbackRemotePlayToTlsWs("Manual fallback");
      if (mountedRef.current) {
        setSession(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleStopAndClose = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await services.stopRemotePlaySession();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
      onClose();
    }
  };

  const handleMineLine = useCallback(
    async (lineId?: string) => {
      if (miningLineId) return;
      setMiningLineId(lineId ?? "__latest__");
      setError(null);
      try {
        const res = await services.minePlayLine(lineId ? { lineId } : {});
        if (mountedRef.current) {
          showMinedConfirmation(res);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setMiningLineId(null);
        }
      }
    },
    [miningLineId, services, showMinedConfirmation],
  );

  const computeViewportCoords = (
    clientX: number,
    clientY: number,
    el: HTMLElement,
  ): { xNorm: number; yNorm: number } => {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        xNorm: clamp01((clientX - rect.left) / rect.width),
        yNorm: clamp01((clientY - rect.top) / rect.height),
      };
    }
    return touchMode === "trackpad" ? trackpadCursor : { xNorm: 0.5, yNorm: 0.5 };
  };

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (touchMode === "trackpad" && gamepadMode === "game") {
      trackpadDraggingRef.current = true;
      const coords = computeViewportCoords(e.clientX, e.clientY, e.currentTarget);
      setTrackpadCursor(coords);
    }
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      touchMode === "trackpad" &&
      gamepadMode === "game" &&
      trackpadDraggingRef.current
    ) {
      const coords = computeViewportCoords(e.clientX, e.clientY, e.currentTarget);
      setTrackpadCursor(coords);
      skipNextViewportClickRef.current = true;
      void dispatchInput({
        kind: "move",
        xNorm: coords.xNorm,
        yNorm: coords.yNorm,
      });
    }
  };

  const handleViewportPointerUp = () => {
    trackpadDraggingRef.current = false;
  };

  const handleViewportClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (skipNextViewportClickRef.current) {
      skipNextViewportClickRef.current = false;
      return;
    }
    if (gamepadMode !== "game") {
      return;
    }
    const coords =
      touchMode === "trackpad"
        ? (() => {
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              const next = computeViewportCoords(
                e.clientX,
                e.clientY,
                e.currentTarget,
              );
              setTrackpadCursor(next);
              return next;
            }
            return trackpadCursor;
          })()
        : computeViewportCoords(e.clientX, e.clientY, e.currentTarget);

    void dispatchInput({
      kind: "tap",
      xNorm: coords.xNorm,
      yNorm: coords.yNorm,
      button: "left",
    });
  };

  const mergedLines = useMemo<PlayLineEvent[]>(() => {
    const byId = new Map<string, PlayLineEvent>();
    for (const snap of snapshotLines) {
      byId.set(snap.lineId, {
        lineId: snap.lineId,
        workUid: snap.workUid,
        threadKey: snap.threadKey,
        text: snap.text,
        source: snap.source,
        timestampMs: snap.timestampMs,
      });
    }
    for (const line of recentLines) {
      byId.set(line.lineId, line);
    }
    return Array.from(byId.values()).sort(
      (a, b) => b.timestampMs - a.timestampMs,
    );
  }, [recentLines, snapshotLines]);

  const activeTitle =
    session?.workTitle ?? workTitle ?? "Host Desktop Stream";
  const isTlsFallback = session?.transport === "tls_ws_h264";
  const isConnected = Boolean(session?.active);

  return (
    <section
      role="region"
      aria-label="Remote Play"
      className="space-y-4 rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4 shadow-md sm:p-5"
    >
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
            <MonitorSmartphone className="h-4 w-4" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-[var(--m3-on-surface)]">
                Remote Play
              </h2>
              <span className="text-xs font-medium text-[var(--m3-on-surface-variant)]">
                {activeTitle}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {/* Connection Status Badge */}
              <span
                data-testid="remote-connection-status"
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                  loading
                    ? "bg-amber-500/15 text-amber-300"
                    : isConnected
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-rose-500/15 text-rose-300"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    loading
                      ? "bg-amber-400"
                      : isConnected
                        ? "bg-emerald-400"
                        : "bg-rose-400"
                  }`}
                />
                <span>
                  {loading
                    ? "Connecting…"
                    : isConnected
                      ? "Connected"
                      : "Stopped"}
                </span>
              </span>

              {/* Transport Badge */}
              {session && (
                <span
                  data-testid="remote-transport-badge"
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                    isTlsFallback
                      ? "bg-amber-500/15 text-amber-300"
                      : "bg-sky-500/15 text-sky-300"
                  }`}
                >
                  {isTlsFallback ? (
                    <ShieldAlert className="h-3 w-3" />
                  ) : (
                    <Wifi className="h-3 w-3" />
                  )}
                  <span>
                    {isTlsFallback ? "TLS-WS H.264 Fallback" : "WebRTC"}
                  </span>
                </span>
              )}

              {/* Encoder Badge */}
              {session && (
                <span
                  data-testid="remote-encoder-badge"
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[var(--m3-on-surface)]"
                >
                  <Cpu className="h-3 w-3 text-[var(--m3-primary)]" />
                  <span>{session.encoder.codec}</span>
                  <span>
                    {session.encoder.hardwareAccelerated ? "(HW)" : "(SW)"}
                  </span>
                  <span className="text-[var(--m3-on-surface-variant)]">·</span>
                  <span>
                    {session.width}×{session.height}@{session.fps}
                  </span>
                </span>
              )}

              {/* Live Input Counter */}
              <span
                data-testid="remote-input-counter"
                className="m3-display-num inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--m3-on-surface)]"
              >
                <Radio className="h-3 w-3 text-[var(--m3-primary)]" />
                <span>
                  Inputs received: {session?.inputEventsReceived ?? 0}
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isConnected && !loading && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRestartWithSettings({})}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <span>Start Stream</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStopAndClose()}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-3.5 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
          >
            <Power className="h-3.5 w-3.5" />
            <span>Stop &amp; Close</span>
          </button>
        </div>
      </div>

      {/* Stream Control Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {catalog.length > 0 && (
            <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
              <span>Target</span>
              <select
                aria-label="Stream Target"
                value={session?.workUid ?? workUid ?? ""}
                disabled={busy}
                onChange={(e) => handleTargetWorkChange(e.target.value)}
                className="h-7 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
              >
                <option value="">Host Desktop</option>
                {catalog.map((item) => (
                  <option key={item.workUid} value={item.workUid}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
            <span>Quality</span>
            <select
              aria-label="Stream Quality"
              value={quality}
              disabled={busy}
              onChange={(e) =>
                handleQualityChange(e.target.value as RemotePlayQuality)
              }
              className="h-7 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
            >
              {QUALITY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
            <span>Input Policy</span>
            <select
              aria-label="Input Policy"
              value={inputPolicy}
              disabled={busy}
              onChange={(e) =>
                handlePolicyChange(e.target.value as RemotePlayInputPolicy)
              }
              className="h-7 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
            >
              {POLICY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {/* Touch Mode Toggle */}
          <div
            role="group"
            aria-label="Touch Input Mode"
            className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={touchMode === "direct_touch"}
              onClick={() => setTouchMode("direct_touch")}
              className={`inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer ${
                touchMode === "direct_touch"
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
              }`}
            >
              <MousePointerClick className="h-3 w-3" />
              <span>Direct Touch</span>
            </button>
            <button
              type="button"
              aria-pressed={touchMode === "trackpad"}
              onClick={() => setTouchMode("trackpad")}
              className={`inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer ${
                touchMode === "trackpad"
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
              }`}
            >
              <Touchpad className="h-3 w-3" />
              <span>Trackpad</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || isTlsFallback}
            onClick={() => void handleFallbackToTlsWs()}
            className="inline-flex h-7 items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-3 text-[11px] font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-45 cursor-pointer"
          >
            <ShieldAlert className="h-3 w-3" />
            <span>Switch to TLS-WS Fallback</span>
          </button>

          <button
            type="button"
            aria-pressed={showGamepad}
            onClick={() => setShowGamepad((v) => !v)}
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-[11px] font-semibold transition cursor-pointer ${
              showGamepad
                ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <Gamepad2 className="h-3.5 w-3.5" />
            <span>{showGamepad ? "Hide Gamepad" : "Show Gamepad"}</span>
          </button>
        </div>
      </div>

      {session?.fallbackReason && (
        <div className="flex items-center gap-2 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            Transport fallback active: <strong>{session.fallbackReason}</strong>
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-300"
        >
          {error}
        </div>
      )}

      {minedToast && (
        <div
          role="status"
          aria-label="Mined line confirmation"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="font-semibold">Mined to Host:</span>
            <span
              lang="ja"
              className="max-w-xl truncate font-medium text-[var(--m3-on-surface)]"
            >
              {minedToast.sentence}
            </span>
            {minedToast.hasAudio && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-200">
                <Volume2 className="h-3 w-3" />
                <span>Audio</span>
              </span>
            )}
            {minedToast.hasScreenshot && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold text-sky-200">
                <Camera className="h-3 w-3" />
                <span>Screenshot</span>
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setMinedToast(null)}
            aria-label="Dismiss mined notification"
            className="rounded-full p-1 text-emerald-300 hover:bg-emerald-500/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main Responsive Split: Video Viewport (left/top) + Interactive Dialogue Rail (side/bottom) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-3">
          {/* Video Stream Viewport */}
          <div
            role="button"
            tabIndex={0}
            aria-label="Remote Play Video Viewport"
            data-testid="remote-video-viewport"
            data-touch-mode={touchMode}
            data-gamepad-mode={gamepadMode}
            onPointerDown={handleViewportPointerDown}
            onPointerMove={handleViewportPointerMove}
            onPointerUp={handleViewportPointerUp}
            onPointerCancel={handleViewportPointerUp}
            onClick={handleViewportClick}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                if (gamepadMode === "game") {
                  void dispatchInput({
                    kind: "tap",
                    xNorm: trackpadCursor.xNorm,
                    yNorm: trackpadCursor.yNorm,
                    button: "left",
                  });
                }
              }
            }}
            className={`relative aspect-video w-full overflow-hidden rounded-2xl border bg-zinc-950 text-left shadow-inner select-none focus:outline-none focus:ring-2 focus:ring-[var(--m3-primary)] ${
              gamepadMode === "lookup"
                ? "border-amber-500/50 cursor-not-allowed"
                : "border-[var(--border-subtle)] cursor-crosshair"
            }`}
          >
            <video
              aria-hidden="true"
              muted
              playsInline
              className="pointer-events-none absolute inset-0 h-full w-full object-contain opacity-0"
            />

            {/* Stream Overlay Telemetry-Free Stage */}
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-semibold text-white backdrop-blur-sm">
                  {touchMode === "direct_touch"
                    ? "Direct Touch Active"
                    : "Trackpad Mode Active"}
                </span>
                <span className="rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-medium text-white/85 backdrop-blur-sm">
                  {gamepadMode === "lookup"
                    ? "Lookup Mode — viewport taps paused"
                    : "Tap viewport to interact with host"}
                </span>
              </div>

              <div className="flex flex-col items-center justify-center gap-2 text-center">
                {loading ? (
                  <>
                    <Loader2 className="h-7 w-7 animate-spin text-[var(--m3-primary)]" />
                    <p className="text-xs font-medium text-zinc-300">
                      Negotiating {isTlsFallback ? "TLS-WS H.264" : "WebRTC"} stream…
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-semibold text-white/90">
                      {activeTitle}
                    </p>
                    <p className="font-mono text-[11px] text-zinc-400">
                      {isTlsFallback ? "TLS-WS H.264 Fallback" : "WebRTC"} ·{" "}
                      {session?.encoder.codec ?? "h264"} ·{" "}
                      {session?.width ?? 1280}×{session?.height ?? 720} @{" "}
                      {session?.fps ?? 60}fps
                    </p>
                  </>
                )}
              </div>

              <div className="flex items-center justify-between text-[10px] text-zinc-400">
                <span>
                  Policy:{" "}
                  {inputPolicy === "window_only"
                    ? "Window Only"
                    : "Bring to Front"}
                </span>
                <span className="font-mono">
                  {session?.bitrateKbps ?? 5000} kbps
                </span>
              </div>
            </div>

            {/* Virtual Trackpad Cursor Indicator */}
            {touchMode === "trackpad" && (
              <div
                aria-hidden="true"
                data-testid="remote-trackpad-cursor"
                style={{
                  left: `${trackpadCursor.xNorm * 100}%`,
                  top: `${trackpadCursor.yNorm * 100}%`,
                }}
                className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--m3-primary)] bg-white/30 shadow"
              />
            )}
          </div>

          {/* Collapsible Virtual Gamepad */}
          {showGamepad && (
            <VirtualGamepad
              mode={gamepadMode}
              onToggleMode={() =>
                setGamepadMode((m) => (m === "game" ? "lookup" : "game"))
              }
              onInput={(ev) => void dispatchInput(ev)}
              onMine={() => void handleMineLine()}
            />
          )}
        </div>

        {/* Interactive Dialogue Rail (Side panel in landscape / Bottom panel in portrait) */}
        <aside
          aria-label="Interactive Dialogue Rail"
          className="flex flex-col gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div className="flex items-center gap-1.5">
              <BookOpen className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <h3 className="text-xs font-bold text-[var(--m3-on-surface)]">
                Dialogue Rail
              </h3>
            </div>
            <span className="m3-display-num rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-surface-variant)]">
              {mergedLines.length}
            </span>
          </div>

          {lookupSelection && (
            <div className="space-y-2 rounded-xl border border-[var(--m3-primary)]/40 bg-[var(--m3-surface)] p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="truncate font-semibold text-[var(--m3-on-surface)]">
                  Lookup:{" "}
                  <span lang="ja" className="text-[var(--m3-primary)]">
                    {lookupSelection.query}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setLookupSelection(null)}
                  aria-label="Close dictionary lookup"
                  className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <DictionaryPopup
                services={services}
                inline
                recordTelemetry={false}
                context={{
                  query: lookupSelection.query,
                  sentence: lookupSelection.sentence,
                  workUid: session?.workUid ?? workUid ?? undefined,
                  sourceTitle: session?.workTitle ?? workTitle ?? undefined,
                }}
                onClose={() => setLookupSelection(null)}
              />
            </div>
          )}

          <div className="max-h-[380px] space-y-2.5 overflow-y-auto pr-1">
            {mergedLines.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-8 text-center text-xs text-[var(--m3-on-surface-variant)]">
                Waiting for hooked dialogue lines from the host…
              </div>
            ) : (
              mergedLines.map((line) => {
                const segments = segmentJapaneseForOverlay(line.text);
                const isMiningThis = miningLineId === line.lineId;
                return (
                  <article
                    key={line.lineId}
                    data-remote-line-id={line.lineId}
                    className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--m3-on-surface-variant)]">
                      <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 font-mono">
                        {line.source}
                      </span>
                      <span>{formatLineTime(line.timestampMs)}</span>
                    </div>

                    <p
                      lang="ja"
                      className="flex flex-wrap items-baseline text-sm leading-relaxed text-[var(--m3-on-surface)]"
                    >
                      {segments.map((seg) => {
                        if (seg.text.trim().length === 0) {
                          return (
                            <span key={`sp-${line.lineId}-${seg.charOffset}`}>
                              {seg.text}
                            </span>
                          );
                        }
                        const querySlice = sliceOverlayLookupText(
                          line.text,
                          seg.charOffset,
                        );
                        return (
                          <button
                            key={`seg-${line.lineId}-${seg.charOffset}`}
                            type="button"
                            onClick={() =>
                              setLookupSelection({
                                query: querySlice || seg.text,
                                sentence: line.text,
                              })
                            }
                            className="rounded px-0.5 text-left transition hover:bg-[var(--m3-primary-container)] hover:text-[var(--m3-on-primary-container)] focus:bg-[var(--m3-primary-container)] focus:outline-none cursor-pointer"
                          >
                            {seg.text}
                          </button>
                        );
                      })}
                    </p>

                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={Boolean(miningLineId)}
                        onClick={() => void handleMineLine(line.lineId)}
                        className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        {isMiningThis ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Sparkles className="h-3 w-3" />
                        )}
                        <span>Mine to Host</span>
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
