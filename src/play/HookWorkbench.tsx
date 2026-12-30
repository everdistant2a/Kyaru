import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Eye,
  EyeOff,
  FileCode2,
  Gamepad2,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Volume2,
  X,
} from "lucide-react";
import type {
  AgentScriptEntry,
  AppServices,
  CaptureSourceInfo,
  HookEngineKind,
  HookTargetInfo,
  LineSnapshotEntry,
  MinePlayLineResult,
  NormalizedRect,
  OcrLine,
  OverlayStateSnapshot,
  PlayLineEvent,
  PlaySessionSnapshot,
  PlayShelfGame,
  RunningGameProcess,
} from "../services/types";
import { CapturePreviewPanel } from "./CapturePreviewPanel";
import { CaptureSourcePicker } from "./CaptureSourcePicker";
import { HookControls } from "./HookControls";
import { HookProcessDialog } from "./HookProcessDialog";
import { PlayOverlayView } from "./PlayOverlayView";
import { ReplacementsModal } from "./ReplacementsModal";

export interface HookWorkbenchProps {
  services: AppServices;
  snapshot: PlaySessionSnapshot;
  shelfGames: PlayShelfGame[];
  boundGame?: PlayShelfGame | null;
  onSnapshotChange: (snapshot: PlaySessionSnapshot) => void;
  onLineIngested?: (line: PlayLineEvent) => void;
  onClose?: () => void;
}

const ENGINES: Array<{ id: HookEngineKind; label: string }> = [
  { id: "luna", label: "LunaHook" },
  { id: "agent", label: "Agent" },
  { id: "ocr", label: "OCR Mode" },
  { id: "websocket", label: "WebSocket" },
  { id: "clipboard", label: "Clipboard" },
];

const DEFAULT_OCR_REGION: NormalizedRect = {
  x: 0.05,
  y: 0.68,
  width: 0.9,
  height: 0.28,
};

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

function formatProcessLabel(proc: RunningGameProcess): string {
  const tags: string[] = [];
  if (proc.bits) tags.push(`${proc.bits}-bit`);
  if (proc.isWine) tags.push("Wine");
  if (proc.emulatorPlatform) tags.push(proc.emulatorPlatform.toUpperCase());
  const suffix = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
  return `${proc.name} (PID ${proc.pid})${suffix}`;
}

export function HookWorkbench({
  services,
  snapshot,
  shelfGames,
  boundGame = null,
  onSnapshotChange,
  onLineIngested,
  onClose,
}: HookWorkbenchProps) {
  const isSessionActive =
    snapshot.phase === "attached" || snapshot.phase === "starting";

  const [selectedWorkUid, setSelectedWorkUid] = useState<string>(
    boundGame?.workUid ?? snapshot.workUid ?? "",
  );
  const [engine, setEngine] = useState<HookEngineKind>(
    snapshot.engine ?? boundGame?.profile?.preferredEngine ?? "luna",
  );
  const [processes, setProcesses] = useState<RunningGameProcess[]>([]);
  const [loadingProcesses, setLoadingProcesses] = useState(false);
  const [selectedPid, setSelectedPid] = useState<string>(
    snapshot.pid ? String(snapshot.pid) : "",
  );

  const [captureSources, setCaptureSources] = useState<CaptureSourceInfo[]>([]);
  const [hookTargets, setHookTargets] = useState<Record<string, HookTargetInfo>>(
    {},
  );
  const [selectedCaptureSourceId, setSelectedCaptureSourceId] = useState<string>(
    snapshot.captureSourceId ?? "",
  );
  const [probeNonce, setProbeNonce] = useState(0);

  const [ocrRegionNorm, setOcrRegionNorm] = useState<NormalizedRect>(
    snapshot.ocrRegionNorm ??
      boundGame?.profile?.ocrRegionNorm ??
      DEFAULT_OCR_REGION,
  );
  const [ocrBinarize, setOcrBinarize] = useState<boolean>(
    snapshot.ocrBinarize ?? boundGame?.profile?.ocrBinarize ?? false,
  );

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showProcessDialog, setShowProcessDialog] = useState(false);
  const [showReplacementsModal, setShowReplacementsModal] = useState(false);

  const [scriptQuery, setScriptQuery] = useState("");
  const [agentScripts, setAgentScripts] = useState<AgentScriptEntry[]>([]);
  const [loadingScripts, setLoadingScripts] = useState(false);
  const [agentScriptPath, setAgentScriptPath] = useState<string>(
    boundGame?.profile?.agentScriptPath ?? "",
  );
  const [websocketUrl, setWebsocketUrl] = useState<string>(
    boundGame?.profile?.websocketUrl ?? "",
  );

  const [showLikelyNoise, setShowLikelyNoise] = useState(false);
  const [manualHcode, setManualHcode] = useState<string>(
    boundGame?.profile?.manualHcode ?? "",
  );
  const [hcodeStatus, setHcodeStatus] = useState<string | null>(null);
  const [externalText, setExternalText] = useState("");
  const [copiedLineId, setCopiedLineId] = useState<string | null>(null);

  const [busyAction, setBusyAction] = useState<
    "start" | "stop" | "thread" | "autopick" | "hcode" | "ingest" | null
  >(null);
  const [overlayBusy, setOverlayBusy] = useState(false);
  const [miningBusy, setMiningBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [overlay, setOverlay] = useState<OverlayStateSnapshot | null>(null);
  const [snapshots, setSnapshots] = useState<LineSnapshotEntry[]>([]);
  const [minedToast, setMinedToast] = useState<MinePlayLineResult | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    void services
      .getPlayOverlayState()
      .then((snap) => {
        if (active) setOverlay(snap);
      })
      .catch(() => {});

    const unsubOverlay = services.subscribePlayOverlay?.((snap) => {
      if (active) setOverlay(snap);
    });

    return () => {
      active = false;
      unsubOverlay?.();
    };
  }, [services]);

  useEffect(() => {
    let active = true;
    void services
      .listPlayLineSnapshots(20)
      .then((list) => {
        if (active) setSnapshots(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [services, snapshot.recentLines.length]);

  // Sync defaults when user picks a game via "Play / Hook" while idle
  useEffect(() => {
    if (!boundGame) return;
    if (!isSessionActive) {
      setSelectedWorkUid(boundGame.workUid);
      if (boundGame.profile) {
        setEngine(boundGame.profile.preferredEngine);
        setAgentScriptPath(boundGame.profile.agentScriptPath ?? "");
        setWebsocketUrl(boundGame.profile.websocketUrl ?? "");
        setManualHcode(boundGame.profile.manualHcode ?? "");
        setOcrBinarize(Boolean(boundGame.profile.ocrBinarize));
        setOcrRegionNorm(
          boundGame.profile.ocrRegionNorm ?? DEFAULT_OCR_REGION,
        );
      } else {
        setOcrBinarize(false);
        setOcrRegionNorm(DEFAULT_OCR_REGION);
      }
      setScriptQuery(boundGame.title);
    }
  }, [boundGame, isSessionActive]);

  // Keep engine/pid/capture aligned when active snapshot updates
  useEffect(() => {
    if (isSessionActive) {
      if (snapshot.engine) setEngine(snapshot.engine);
      if (snapshot.workUid) setSelectedWorkUid(snapshot.workUid);
      if (snapshot.pid) setSelectedPid(String(snapshot.pid));
      if (snapshot.captureSourceId !== null) {
        setSelectedCaptureSourceId(snapshot.captureSourceId);
      }
      if (snapshot.ocrRegionNorm) {
        setOcrRegionNorm(snapshot.ocrRegionNorm);
      }
      setOcrBinarize(Boolean(snapshot.ocrBinarize));
    }
  }, [
    isSessionActive,
    snapshot.captureSourceId,
    snapshot.engine,
    snapshot.ocrBinarize,
    snapshot.ocrRegionNorm,
    snapshot.pid,
    snapshot.workUid,
  ]);

  const refreshProcesses = useCallback(async () => {
    setLoadingProcesses(true);
    try {
      const list = await services.listRunningGameProcesses();
      setProcesses(list);
      setSelectedPid((prev) => {
        if (prev && list.some((p) => String(p.pid) === prev)) return prev;
        return list.length > 0 ? String(list[0].pid) : "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingProcesses(false);
    }
  }, [services]);

  useEffect(() => {
    if (!advancedOpen) return;
    void refreshProcesses();
  }, [advancedOpen, refreshProcesses]);

  const loadAgentScripts = useCallback(
    async (query: string) => {
      setLoadingScripts(true);
      try {
        const proc = processes.find((p) => String(p.pid) === selectedPid);
        const list = await services.searchPlayAgentScripts(
          query.trim() || undefined,
          proc?.name,
          30,
        );
        setAgentScripts(list);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingScripts(false);
      }
    },
    [processes, selectedPid, services],
  );

  useEffect(() => {
    if (!advancedOpen || engine !== "agent") return;
    void loadAgentScripts(scriptQuery);
    // Load when switching to Agent engine inside Advanced
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [advancedOpen, engine]);

  const selectedGame = useMemo(
    () => shelfGames.find((g) => g.workUid === selectedWorkUid) ?? boundGame ?? null,
    [boundGame, selectedWorkUid, shelfGames],
  );

  const selectedProcess = useMemo(
    () => processes.find((p) => String(p.pid) === selectedPid) ?? null,
    [processes, selectedPid],
  );

  const selectedSource = useMemo(
    () =>
      captureSources.find((s) => s.id === selectedCaptureSourceId) ?? null,
    [captureSources, selectedCaptureSourceId],
  );

  const selectedTarget = useMemo(
    () =>
      selectedCaptureSourceId
        ? (hookTargets[selectedCaptureSourceId] ?? null)
        : null,
    [hookTargets, selectedCaptureSourceId],
  );

  const handleSourcesLoaded = useCallback(
    (
      list: CaptureSourceInfo[],
      probed: Record<string, HookTargetInfo>,
    ) => {
      setCaptureSources(list);
      setHookTargets(probed);
      setSelectedCaptureSourceId((prev) => {
        if (prev && list.some((s) => s.id === prev)) return prev;
        const firstWindow = list.find((s) => s.kind === "window");
        return firstWindow?.id ?? list[0]?.id ?? "";
      });
    },
    [],
  );

  const handleSelectSource = useCallback(
    (source: CaptureSourceInfo, target: HookTargetInfo | null) => {
      setSelectedCaptureSourceId(source.id);
      if (target) {
        setHookTargets((prev) => ({ ...prev, [source.id]: target }));
      }
      setError(null);
    },
    [],
  );

  const effectiveEngine = isSessionActive ? (snapshot.engine ?? engine) : engine;

  // Primary Kimochi-style window-first Start Text Hook
  const handleStartFromSource = async (engineOverride: HookEngineKind | null = null) => {
    if (!selectedCaptureSourceId || busyAction !== null) return;
    setBusyAction("start");
    setError(null);
    setHcodeStatus(null);
    try {
      const next = await services.startPlayHookFromSource(
        selectedCaptureSourceId,
        selectedWorkUid || null,
        engineOverride,
      );
      onSnapshotChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  // Primary Start OCR Mode for selected window
  const handleStartOcrMode = async () => {
    if (!selectedCaptureSourceId || busyAction !== null) return;
    setBusyAction("start");
    setError(null);
    setHcodeStatus(null);
    try {
      const next = await services.startPlayHookSession({
        workUid: selectedWorkUid || null,
        engine: "ocr",
        captureSourceId: selectedCaptureSourceId,
        ocrRegionNorm,
        ocrBinarize,
        revisionWindowMs: selectedGame?.profile?.revisionWindowMs,
        codepage: selectedGame?.profile?.codepage,
      });
      onSnapshotChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  // Manual Advanced Attach / Start
  const handleStartManual = async () => {
    if (busyAction !== null) return;
    setBusyAction("start");
    setError(null);
    setHcodeStatus(null);
    try {
      const pidNum = Number.parseInt(selectedPid, 10);
      const next = await services.startPlayHookSession({
        workUid: selectedWorkUid || null,
        engine,
        pid: Number.isFinite(pidNum) ? pidNum : null,
        bits: selectedProcess?.bits ?? null,
        agentScriptPath:
          engine === "agent" ? agentScriptPath.trim() || null : null,
        manualHcode: manualHcode.trim() || null,
        websocketUrl:
          engine === "websocket" ? websocketUrl.trim() || null : null,
        revisionWindowMs: selectedGame?.profile?.revisionWindowMs,
        codepage: selectedGame?.profile?.codepage,
        captureSourceId: selectedCaptureSourceId || null,
        ocrRegionNorm:
          engine === "ocr"
            ? ocrRegionNorm
            : (selectedGame?.profile?.ocrRegionNorm ?? null),
        ocrBinarize,
      });
      onSnapshotChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    if (busyAction !== null) return;
    setBusyAction("stop");
    setError(null);
    try {
      const next = await services.stopPlayHookSession();
      onSnapshotChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectThreadOptional = async (threadKey: string | null) => {
    if (busyAction !== null) return;
    setBusyAction("thread");
    setError(null);
    try {
      const next = await services.selectPlayHookThreadOptional(threadKey);
      onSnapshotChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchEngine = async (nextEngine: HookEngineKind) => {
    if (busyAction !== null) return;
    if (selectedCaptureSourceId) {
      await handleStartFromSource(nextEngine);
      return;
    }
    setEngine(nextEngine);
  };

  const handleAutoPickThread = async () => {
    if (busyAction !== null) return;
    setBusyAction("autopick");
    setError(null);
    try {
      const sampleThread =
        snapshot.threads.find(
          (t) => !t.likelyNoise && t.hasJapanese && t.latestText.trim(),
        ) ??
        snapshot.threads.find((t) => !t.likelyNoise && t.latestText.trim()) ??
        snapshot.threads[0];
      const probeText =
        externalText.trim() || sampleThread?.latestText.trim() || "";
      const region =
        snapshot.ocrRegionNorm ??
        ocrRegionNorm ??
        selectedGame?.profile?.ocrRegionNorm ??
        DEFAULT_OCR_REGION;
      const probeLines: OcrLine[] = probeText
        ? [
            {
              text: probeText,
              x: region.x,
              y: region.y,
              width: region.width,
              height: region.height,
              confidence: 0.95,
            },
          ]
        : [];
      await services.autoPickPlayHookThread(probeLines);
      const latest = await services.getPlaySessionSnapshot();
      onSnapshotChange(latest);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInsertHcode = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = manualHcode.trim();
    if (!trimmed || busyAction !== null) return;
    setBusyAction("hcode");
    setError(null);
    setHcodeStatus(null);
    try {
      await services.insertPlayManualHcode(trimmed);
      setHcodeStatus(`Inserted ${trimmed}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleIngestLine = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = externalText.trim();
    if (!trimmed || busyAction !== null) return;
    setBusyAction("ingest");
    setError(null);
    try {
      const region =
        snapshot.ocrRegionNorm ??
        ocrRegionNorm ??
        selectedGame?.profile?.ocrRegionNorm ??
        DEFAULT_OCR_REGION;
      const line =
        effectiveEngine === "ocr"
          ? await services.ingestPlayOcrObservation([
              {
                text: trimmed,
                x: region.x,
                y: region.y,
                width: region.width,
                height: region.height,
                confidence: 0.96,
              },
            ])
          : await services.ingestPlayHookText(
              trimmed,
              snapshot.selectedThreadKey ?? undefined,
            );
      setExternalText("");
      if (line) {
        onLineIngested?.(line);
      }
      const latest = await services.getPlaySessionSnapshot();
      onSnapshotChange(latest);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyLine = async (line: PlayLineEvent) => {
    try {
      await navigator.clipboard?.writeText(line.text);
      setCopiedLineId(line.lineId);
      window.setTimeout(() => {
        setCopiedLineId((cur) => (cur === line.lineId ? null : cur));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const showMinedConfirmation = useCallback((result: MinePlayLineResult) => {
    setMinedToast(result);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setMinedToast((cur) => (cur?.minedAtMs === result.minedAtMs ? null : cur));
    }, 4500);
  }, []);

  const handleToggleOverlay = useCallback(
    async (visible?: boolean) => {
      if (overlayBusy) return;
      setOverlayBusy(true);
      setError(null);
      try {
        const next = await services.togglePlayOverlay(visible);
        setOverlay(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setOverlayBusy(false);
      }
    },
    [overlayBusy, services],
  );

  const handleToggleGamepadMode = useCallback(async () => {
    if (overlayBusy) return;
    setOverlayBusy(true);
    setError(null);
    try {
      const current = overlay ?? (await services.getPlayOverlayState());
      const nextMode =
        current.config.gamepadMode === "game" ? "lookup" : "game";
      const next = await services.updatePlayOverlayConfig({
        gamepadMode: nextMode,
      });
      setOverlay(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOverlayBusy(false);
    }
  }, [overlay, overlayBusy, services]);

  const handleMineLine = useCallback(
    async (lineId?: string) => {
      if (miningBusy) return;
      setMiningBusy(true);
      setError(null);
      try {
        const res = await services.minePlayLine(
          lineId ? { lineId } : {},
        );
        showMinedConfirmation(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setMiningBusy(false);
      }
    },
    [miningBusy, services, showMinedConfirmation],
  );

  const orderedLines = useMemo(
    () => [...snapshot.recentLines].reverse(),
    [snapshot.recentLines],
  );

  const snapshotsById = useMemo(
    () => new Map(snapshots.map((entry) => [entry.lineId, entry])),
    [snapshots],
  );

  const isOverlayVisible = Boolean(overlay?.visible);
  const isGamepadLookup = overlay?.config.gamepadMode === "lookup";
  const canTextHookSelected = Boolean(
    selectedCaptureSourceId &&
      (selectedTarget === null || selectedTarget.hookable),
  );

  return (
    <section
      aria-label="Hook Workbench"
      className="space-y-4 rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-5 shadow-sm"
    >
      {/* Workbench Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
            <Terminal className="h-4.5 w-4.5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                Hook Workbench
              </h2>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  snapshot.phase === "attached"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : snapshot.phase === "starting"
                      ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                      : snapshot.phase === "error"
                        ? "bg-rose-500/15 text-rose-300"
                        : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                }`}
              >
                {snapshot.phase === "attached" && (
                  <CheckCircle2 className="h-3 w-3" />
                )}
                <span className="capitalize">{snapshot.phase}</span>
                {snapshot.pid ? ` · PID ${snapshot.pid}` : ""}
              </span>
              {snapshot.signatureAutoSaved && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--m3-on-primary-container)]">
                  <Check className="h-3 w-3" />
                  Auto-saved
                </span>
              )}
            </div>
            {(snapshot.workTitle || snapshot.statusMessage) && (
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                {[snapshot.workTitle, snapshot.statusMessage]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Overlay & Mining Bar */}
          <div
            role="group"
            aria-label="Overlay and Mining Controls"
            className="flex flex-wrap items-center gap-2"
          >
            <button
              type="button"
              aria-pressed={isOverlayVisible}
              disabled={overlayBusy}
              onClick={() => void handleToggleOverlay()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition cursor-pointer disabled:opacity-50 ${
                isOverlayVisible
                  ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              {isOverlayVisible ? (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  <span>Hide Overlay</span>
                </>
              ) : (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  <span>Show Overlay</span>
                </>
              )}
            </button>

            <button
              type="button"
              aria-pressed={isGamepadLookup}
              disabled={overlayBusy}
              onClick={() => void handleToggleGamepadMode()}
              title="Toggle Game ↔ Lookup gamepad mode"
              className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition cursor-pointer disabled:opacity-50 ${
                isGamepadLookup
                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                  : "border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <Gamepad2 className="h-3.5 w-3.5" />
              <span>
                Game ↔ Lookup: {isGamepadLookup ? "Lookup" : "Game"}
              </span>
            </button>

            <button
              type="button"
              disabled={miningBusy}
              onClick={() => void handleMineLine()}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Mine Last Line (Shift+M)</span>
            </button>
          </div>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Hook Workbench"
              className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Mined Line Confirmation Toast */}
      {minedToast && (
        <div
          role="status"
          aria-label="Mined line confirmation"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="font-semibold">Mined:</span>
            <span
              lang="ja"
              className="max-w-xl truncate font-medium text-[var(--m3-on-surface)]"
            >
              {minedToast.sentence}
            </span>
            {minedToast.hasAudio && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-200">
                <Volume2 className="h-3 w-3" />
                <span>
                  Audio
                  {minedToast.audioDurationMs > 0
                    ? ` · ${(minedToast.audioDurationMs / 1000).toFixed(1)}s`
                    : ""}
                </span>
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
            aria-label="Dismiss mined confirmation"
            className="rounded-full p-1 text-emerald-200/80 hover:bg-emerald-500/20 hover:text-emerald-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Collapsible Live Overlay Frame */}
      {overlay?.visible && (
        <PlayOverlayView
          services={services}
          overlay={overlay}
          onOverlayChange={setOverlay}
          onMineLatest={() => void handleMineLine()}
          onClose={() => void handleToggleOverlay(false)}
        />
      )}

      {/* Preloaded Hook DLL Warning */}
      {snapshot.preloadedModules.length > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="space-y-1">
            <div className="font-semibold">
              Preloaded hook modules detected in target process
            </div>
            <p className="text-[11px] opacity-90">
              Existing text hookers can conflict with Kyaru injection:{" "}
              <span className="font-mono">
                {snapshot.preloadedModules.join(", ")}
              </span>
            </p>
          </div>
        </div>
      )}

      {(error || snapshot.lastError) && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300"
        >
          {error || snapshot.lastError}
        </div>
      )}

      {/* 1. Kimochi-style Visual Capture Source Picker */}
      <CaptureSourcePicker
        services={services}
        selectedSourceId={selectedCaptureSourceId}
        probeNonce={probeNonce}
        onSelectSource={handleSelectSource}
        onSourcesLoaded={handleSourcesLoaded}
      />

      {/* 2. Primary Window-First Action Bar */}
      <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-2">
              <span className="font-medium text-[var(--m3-on-surface-variant)]">
                Target Game
              </span>
              <select
                value={selectedWorkUid}
                disabled={isSessionActive}
                aria-label="Target Game"
                onChange={(e) => {
                  const nextUid = e.target.value;
                  setSelectedWorkUid(nextUid);
                  const found = shelfGames.find((g) => g.workUid === nextUid);
                  if (found?.profile) {
                    setEngine(found.profile.preferredEngine);
                    setAgentScriptPath(found.profile.agentScriptPath ?? "");
                    setWebsocketUrl(found.profile.websocketUrl ?? "");
                    setManualHcode(found.profile.manualHcode ?? "");
                    setOcrBinarize(Boolean(found.profile.ocrBinarize));
                    setOcrRegionNorm(
                      found.profile.ocrRegionNorm ?? DEFAULT_OCR_REGION,
                    );
                  } else {
                    setOcrBinarize(false);
                    setOcrRegionNorm(DEFAULT_OCR_REGION);
                  }
                }}
                className="h-9 max-w-[240px] rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
              >
                <option value="">Unbound / Ad-hoc Session</option>
                {shelfGames.map((g) => (
                  <option key={g.workUid} value={g.workUid}>
                    {g.title}
                    {g.variant ? ` (${g.variant})` : ""}
                  </option>
                ))}
              </select>
            </label>

            {selectedSource && (
              <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                Selected:{" "}
                <strong className="font-semibold text-[var(--m3-on-surface)]">
                  {selectedSource.title}
                </strong>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canTextHookSelected || busyAction !== null}
              title={
                selectedTarget && !selectedTarget.hookable
                  ? (selectedTarget.reason ??
                    "Selected source is not text-hookable")
                  : "Auto-detect Agent script or attach LunaHook to the selected window"
              }
              onClick={() => void handleStartFromSource(null)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
            >
              {busyAction === "start" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>Start Text Hook</span>
            </button>

            <button
              type="button"
              disabled={!selectedCaptureSourceId || busyAction !== null}
              onClick={() => void handleStartOcrMode()}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
            >
              <Eye className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <span>Start OCR Mode</span>
            </button>

            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 text-xs font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Advanced / Manual Attach</span>
              {advancedOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Collapsible Advanced / Manual Attach Section */}
        {advancedOpen && (
          <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="inline-flex flex-wrap items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-1"
                role="group"
                aria-label="Hook Engine Selector"
              >
                {ENGINES.map((item) => {
                  const active = engine === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      disabled={isSessionActive}
                      onClick={() => setEngine(item.id)}
                      className={`h-7 rounded-full px-3 text-xs font-medium transition cursor-pointer disabled:cursor-default ${
                        active
                          ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                          : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null || isSessionActive}
                  onClick={() => void handleStartManual()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                >
                  {busyAction === "start" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  <span>Attach / Start</span>
                </button>

                <button
                  type="button"
                  disabled={busyAction !== null || !isSessionActive}
                  onClick={() => void handleStop()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 text-xs font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                >
                  {busyAction === "stop" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Square className="h-3.5 w-3.5" />
                  )}
                  <span>Stop</span>
                </button>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="workbench-process-select"
                  className="block font-medium text-[var(--m3-on-surface)]"
                >
                  Running Game / Emulator Process
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="workbench-process-select"
                    value={selectedPid}
                    disabled={isSessionActive}
                    onChange={(e) => setSelectedPid(e.target.value)}
                    className="h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
                  >
                    {processes.length === 0 ? (
                      <option value="">
                        No running game processes detected
                      </option>
                    ) : (
                      processes.map((proc) => (
                        <option key={proc.pid} value={String(proc.pid)}>
                          {formatProcessLabel(proc)}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    disabled={loadingProcesses}
                    onClick={() => void refreshProcesses()}
                    aria-label="Refresh running processes"
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${loadingProcesses ? "animate-spin" : ""}`}
                    />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              {engine === "websocket" && (
                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    WebSocket Endpoint
                  </span>
                  <input
                    type="text"
                    value={websocketUrl}
                    disabled={isSessionActive}
                    onChange={(e) => setWebsocketUrl(e.target.value)}
                    placeholder="ws://127.0.0.1:9001"
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 font-mono text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  />
                </label>
              )}
            </div>

            {engine === "agent" && (
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                    <FileCode2 className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    Agent Script Picker
                  </span>
                  {agentScriptPath && (
                    <span className="truncate font-mono text-[11px] text-[var(--m3-primary)]">
                      {agentScriptPath}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
                    <input
                      type="search"
                      value={scriptQuery}
                      onChange={(e) => setScriptQuery(e.target.value)}
                      placeholder="Filter Agent scripts..."
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] pl-8 pr-2.5 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={loadingScripts}
                    onClick={() => void loadAgentScripts(scriptQuery)}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    {loadingScripts ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Search className="h-3 w-3" />
                    )}
                    <span>Search</span>
                  </button>
                </div>
                {agentScripts.length > 0 && (
                  <div className="max-h-32 space-y-1 overflow-y-auto">
                    {agentScripts.map((s) => {
                      const active = agentScriptPath === s.path;
                      return (
                        <button
                          key={s.path}
                          type="button"
                          onClick={() => setAgentScriptPath(s.path)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition cursor-pointer ${
                            active
                              ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                              : "hover:bg-[var(--m3-surface-high)] text-[var(--m3-on-surface)]"
                          }`}
                        >
                          <span className="truncate font-medium">
                            {s.title} ·{" "}
                            <span className="font-mono text-[11px] opacity-80">
                              {s.fileName}
                            </span>
                          </span>
                          {s.platform && (
                            <span className="shrink-0 rounded-full bg-black/20 px-2 py-0.5 text-[10px]">
                              {s.platform}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Manual H-Code & Quick Test/External Line */}
            <div className="grid gap-3 border-t border-[var(--border-subtle)] pt-3 md:grid-cols-2">
              <form
                onSubmit={(e) => void handleInsertHcode(e)}
                className="space-y-1.5"
              >
                <label
                  htmlFor="workbench-manual-hcode"
                  className="block font-medium text-[var(--m3-on-surface)]"
                >
                  Manual H-Code Injection
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="workbench-manual-hcode"
                    type="text"
                    value={manualHcode}
                    onChange={(e) => setManualHcode(e.target.value)}
                    placeholder="/HS-4@1234"
                    className="h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!manualHcode.trim() || busyAction !== null}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                  >
                    Inject H-Code
                  </button>
                </div>
                {hcodeStatus && (
                  <p className="text-[11px] text-emerald-300">{hcodeStatus}</p>
                )}
              </form>

              <form
                onSubmit={(e) => void handleIngestLine(e)}
                className="space-y-1.5"
              >
                <label
                  htmlFor="workbench-ingest-line"
                  className="block font-medium text-[var(--m3-on-surface)]"
                >
                  {effectiveEngine === "ocr"
                    ? "Test / OCR Observation Line"
                    : "Test / External Dialogue Line"}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="workbench-ingest-line"
                    type="text"
                    value={externalText}
                    onChange={(e) => setExternalText(e.target.value)}
                    placeholder={
                      effectiveEngine === "ocr"
                        ? "Paste Japanese OCR observation line to ingest..."
                        : "Paste Japanese dialogue line to ingest..."
                    }
                    className="h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!externalText.trim() || busyAction !== null}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--m3-primary)] px-3.5 font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                    <span>
                      {effectiveEngine === "ocr"
                        ? "Ingest OCR Line"
                        : "Ingest Line"}
                    </span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>

      {/* 3. Live Capture Preview & Interactive OCR Crop */}
      {selectedSource && (
        <CapturePreviewPanel
          services={services}
          source={selectedSource}
          ocrRegionNorm={ocrRegionNorm}
          ocrBinarize={ocrBinarize}
          disabled={isSessionActive && effectiveEngine === "ocr"}
          onChangeOcrRegionNorm={setOcrRegionNorm}
          onChangeOcrBinarize={setOcrBinarize}
        />
      )}

      {/* 4. Compact Kimochi-style Texthooker Controls */}
      <HookControls
        session={snapshot}
        selectedTarget={selectedTarget}
        busy={busyAction !== null}
        showAllThreads={showLikelyNoise}
        onToggleShowAllThreads={setShowLikelyNoise}
        onSelectThread={(threadKey) => void handleSelectThreadOptional(threadKey)}
        onSwitchEngine={(nextEngine) => void handleSwitchEngine(nextEngine)}
        onStopHook={() => void handleStop()}
        onOpenCustomProcess={() => setShowProcessDialog(true)}
        onOpenReplacements={() => setShowReplacementsModal(true)}
        onAutoPickThread={() => void handleAutoPickThread()}
      />

      {(snapshot.witnessVouchedAtMs !== null || snapshot.autoPickNote) && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 py-2.5 text-xs">
          {snapshot.witnessVouchedAtMs !== null && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              <span>OCR Witness Vouched</span>
            </span>
          )}
          {snapshot.autoPickNote && (
            <span className="text-[var(--m3-on-surface-variant)]">
              {snapshot.autoPickNote}
            </span>
          )}
        </div>
      )}

      {/* 5. Live Dialogue Transcript & Snapshot Ring */}
      <div className="flex flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-[var(--m3-on-surface)]">
              Live Dialogue Transcript
            </h3>
            <p className="text-[11px] text-[var(--m3-on-surface-variant)]">
              Click any line to copy text to clipboard, or mine with Audio Ring
              &amp; Screenshot capture.
            </p>
          </div>
          <span className="m3-display-num rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
            {orderedLines.length} lines
          </span>
        </div>

        {orderedLines.length === 0 ? (
          <div className="flex items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-xs text-[var(--m3-on-surface-variant)]">
            {isSessionActive && effectiveEngine === "ocr"
              ? "OCR Mode active — capturing dialogue directly from the selected window."
              : "Waiting for dialogue lines from the selected hook thread…"}
          </div>
        ) : (
          <div className="max-h-[420px] flex-1 space-y-2 overflow-y-auto pr-1">
            {orderedLines.map((line, index) => {
              const isLatest = index === 0;
              const isCopied = copiedLineId === line.lineId;
              const snapEntry = snapshotsById.get(line.lineId);
              return (
                <div
                  key={line.lineId}
                  data-play-line-id={line.lineId}
                  className={`group flex w-full flex-col gap-1.5 rounded-2xl border p-3 text-left transition ${
                    isLatest
                      ? "border-[var(--m3-primary)]/60 bg-[var(--m3-primary-container)]/25"
                      : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
                  }`}
                >
                  <div className="flex w-full items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopyLine(line)}
                      className="min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <p
                        lang="ja"
                        className={`leading-relaxed text-[var(--m3-on-surface)] ${
                          isLatest ? "text-sm font-semibold" : "text-[13px]"
                        }`}
                      >
                        {line.text}
                      </p>
                    </button>
                    <div className="mt-0.5 flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={miningBusy}
                        onClick={() => void handleMineLine(line.lineId)}
                        aria-label={`Mine line ${line.text}`}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>Mine</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyLine(line)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)] transition hover:text-[var(--m3-on-surface)] cursor-pointer"
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <ClipboardCopy className="h-3 w-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono text-[var(--m3-on-surface-variant)]">
                    <span>{formatLineTime(line.timestampMs)}</span>
                    <span>·</span>
                    <span>{line.source}</span>
                    <span>·</span>
                    <span className="truncate">{line.threadKey}</span>
                    {snapEntry?.hasAudio && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-sans text-[10px] font-medium text-emerald-300">
                        <Volume2 className="h-2.5 w-2.5" />
                        <span>Audio</span>
                      </span>
                    )}
                    {snapEntry?.hasScreenshot && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-1.5 py-0.5 font-sans text-[10px] font-medium text-sky-300">
                        <Camera className="h-2.5 w-2.5" />
                        <span>Shot</span>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Custom Hook Process Modal */}
      <HookProcessDialog
        open={showProcessDialog}
        services={services}
        source={selectedSource}
        onClose={() => setShowProcessDialog(false)}
        onUpdated={() => setProbeNonce((n) => n + 1)}
      />

      {/* Text Replacements Modal */}
      <ReplacementsModal
        open={showReplacementsModal}
        services={services}
        onClose={() => setShowReplacementsModal(false)}
      />
    </section>
  );
}
