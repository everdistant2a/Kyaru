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
  AppWindow,
  BookOpen,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Cpu,
  Crop,
  Eye,
  EyeOff,
  FileCode2,
  Gamepad2,
  Loader2,
  Monitor,
  Play,
  Plug,
  RefreshCw,
  ScanText,
  Search,
  Send,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Volume2,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentScriptEntry,
  AppServices,
  CapturePreviewSnapshot,
  CaptureSourceInfo,
  CaptureStatusOverview,
  CardLook,
  HookEngineKind,
  HookTargetInfo,
  LineSnapshotEntry,
  LookupKey,
  MinePlayLineResult,
  NormalizedRect,
  OcrOverviewSnapshot,
  OverlayStateSnapshot,
  PerGameTexthookerSettings,
  PlayLineEvent,
  PlaySessionSnapshot,
  PlayShelfGame,
  RunningGameProcess,
  ShowCardMode,
  TextSourceMode,
  TexthookerDefaults,
  TexthookerSettingsSnapshot,
} from "../services/types";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import {
  DEFAULT_RADIAL_MENU_CONFIG,
  matchRadialShortcut,
  normalizeRadialMenuConfig,
} from "../overlay/radialConfig";
import { HookControls } from "./HookControls";
import { HookProcessDialog } from "./HookProcessDialog";
import { OcrCropModal } from "./OcrCropModal";
import { OcrModelMenu } from "./OcrModelMenu";
import { OcrSettingsModal } from "./OcrSettingsModal";
import { OverlayAppearanceSettings } from "./OverlayAppearanceSettings";
import { SourcePickerModal } from "./SourcePickerModal";
import { TexthookerSettingsModal } from "./TexthookerSettingsModal";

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

const TEXT_SOURCE_MODES: Array<{ id: TextSourceMode; label: string }> = [
  { id: "ocr", label: "OCR" },
  { id: "hook", label: "Hook" },
  { id: "clipboard", label: "Clipboard" },
  { id: "websocket", label: "WebSocket" },
];

const DEFAULT_OCR_REGION: NormalizedRect = {
  x: 0.05,
  y: 0.68,
  width: 0.9,
  height: 0.28,
};

const DEFAULT_TEXTHOOKER_DEFAULTS: TexthookerDefaults = {
  showCard: "always",
  cardLook: "theme",
  autoAlign: true,
  textSize: "medium",
  backgroundOpacity: 1.0,
  hookAutomatically: true,
  agentScripts: true,
  customScripts: false,
  lineDelayMs: 100,
  separateSpeakerNames: true,
  repeatedCharacters: "auto",
  joinSplitLines: true,
  removeScriptCodes: true,
  ocrOtherText: true,
  autoOcrOtherText: true,
  showOcrInLog: false,
};

const TEXT_SIZE_PX_MAP: Record<TexthookerDefaults["textSize"], number> = {
  small: 18,
  medium: 26,
  large: 32,
  larger: 40,
};

function fontSizePxToTextSize(px: number): TexthookerDefaults["textSize"] {
  if (px <= 20) return "small";
  if (px <= 28) return "medium";
  if (px <= 36) return "large";
  return "larger";
}

function getSourceAppKey(source: CaptureSourceInfo): string {
  if (source.kind === "window" && source.appName?.trim()) {
    const base = source.appName.trim().split(/[\\/]/).pop()?.trim().toLowerCase();
    if (base) return base;
  }
  return source.id.toLowerCase();
}

function engineToTextMode(engine: HookEngineKind | null): TextSourceMode {
  switch (engine) {
    case "ocr":
      return "ocr";
    case "clipboard":
      return "clipboard";
    case "websocket":
      return "websocket";
    case "luna":
    case "agent":
    default:
      return "hook";
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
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
  const [textMode, setTextMode] = useState<TextSourceMode>(
    snapshot.engine ? engineToTextMode(snapshot.engine) : "ocr",
  );

  const [processes, setProcesses] = useState<RunningGameProcess[]>([]);
  const [loadingProcesses, setLoadingProcesses] = useState(false);
  const [selectedPid, setSelectedPid] = useState<string>(
    snapshot.pid ? String(snapshot.pid) : "",
  );

  const [captureStatus, setCaptureStatus] =
    useState<CaptureStatusOverview | null>(null);
  const [captureSources, setCaptureSources] = useState<CaptureSourceInfo[]>([]);
  const [hookTargets, setHookTargets] = useState<Record<string, HookTargetInfo>>(
    {},
  );
  const [selectedCaptureSourceId, setSelectedCaptureSourceId] = useState<string>(
    snapshot.captureSourceId ?? "",
  );
  const [probeNonce, setProbeNonce] = useState(0);
  const [thumbSeq, setThumbSeq] = useState(1);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [capturePreviewMeta, setCapturePreviewMeta] =
    useState<CapturePreviewSnapshot | null>(null);

  const [ocrRegionNorm, setOcrRegionNorm] = useState<NormalizedRect>(
    snapshot.ocrRegionNorm ??
      boundGame?.profile?.ocrRegionNorm ??
      DEFAULT_OCR_REGION,
  );
  const [ocrBinarize, setOcrBinarize] = useState<boolean>(
    snapshot.ocrBinarize ?? boundGame?.profile?.ocrBinarize ?? false,
  );

  const [ocrOverview, setOcrOverview] = useState<OcrOverviewSnapshot | null>(
    null,
  );
  const [showOcrCropModal, setShowOcrCropModal] = useState(false);
  const [showOcrSettingsModal, setShowOcrSettingsModal] = useState(false);
  const [scanningOcr, setScanningOcr] = useState(false);
  const [togglingAutoOcr, setTogglingAutoOcr] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [showSourcePickerModal, setShowSourcePickerModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [settingsModalInitialKey, setSettingsModalInitialKey] = useState<
    string | null
  >(null);
  const [settingsModalOpenNonce, setSettingsModalOpenNonce] = useState(0);
  const [showProcessDialog, setShowProcessDialog] = useState(false);
  const [logLookup, setLogLookup] = useState<{
    query: string;
    sentence: string;
  } | null>(null);

  const [texthookerSettings, setTexthookerSettings] =
    useState<TexthookerSettingsSnapshot>({
      defaults: { ...DEFAULT_TEXTHOOKER_DEFAULTS },
      perGame: {},
    });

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
  const [overlayOptionsOpen, setOverlayOptionsOpen] = useState<boolean>(
    () =>
      (snapshot.engine ? engineToTextMode(snapshot.engine) : "ocr") === "hook",
  );
  useEffect(() => {
    setOverlayOptionsOpen(textMode === "hook");
  }, [textMode]);
  const [miningBusy, setMiningBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [overlay, setOverlay] = useState<OverlayStateSnapshot | null>(null);
  const [snapshots, setSnapshots] = useState<LineSnapshotEntry[]>([]);
  const [minedToast, setMinedToast] = useState<MinePlayLineResult | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Load overlay state, texthooker settings, and capture status on mount
  useEffect(() => {
    let active = true;
    void services
      .getPlayOverlayState()
      .then((snap) => {
        if (active) setOverlay(snap);
      })
      .catch(() => {});

    void services
      .getPlayTexthookerSettings()
      .then((settings) => {
        if (active) setTexthookerSettings(settings);
      })
      .catch(() => {});

    void services
      .getPlayCaptureStatus()
      .then((status) => {
        if (active) setCaptureStatus(status);
      })
      .catch(() => {});

    void services
      .getPlayCapturePreviewMeta()
      .then((meta) => {
        if (active) setCapturePreviewMeta(meta);
      })
      .catch(() => {});

    void services
      .getPlayOcrOverview()
      .then((overview) => {
        if (active) {
          setOcrOverview(overview);
          setOcrBinarize(overview.settings.binarize);
        }
      })
      .catch(() => {});

    const unsubOverlay = services.subscribePlayOverlay?.((snap) => {
      if (active) setOverlay(snap);
    });

    const unsubOpenSettings = services.subscribePlayOpenTexthookerSettings?.(
      (appKey) => {
        if (!active) return;
        const normalizedKey = appKey?.trim() || null;
        setSettingsModalInitialKey(normalizedKey);
        setSettingsModalOpenNonce((prev) => prev + 1);
        setShowSettingsModal(true);
      },
    );

    return () => {
      active = false;
      unsubOverlay?.();
      unsubOpenSettings?.();
    };
  }, [services]);

  useEffect(() => {
    if (!ocrOverview?.autoStatus.enabled) return;
    let active = true;
    const id = window.setInterval(() => {
      void services
        .getPlayOcrOverview()
        .then((fresh) => {
          if (active) setOcrOverview(fresh);
        })
        .catch(() => {});
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [ocrOverview?.autoStatus.enabled, services]);

  // If session already has a captureSourceId on mount, fetch capture sources so selectedSource resolves immediately
  useEffect(() => {
    if (!snapshot.captureSourceId) return;
    let active = true;
    void services
      .listPlayCaptureSources()
      .then(async (list) => {
        if (!active) return;
        setCaptureSources(list);
        if (list.length > 0) {
          try {
            const probed = await services.probePlayHookTargets(
              list.map((s) => s.id),
            );
            if (active) setHookTargets(probed);
          } catch {
            // Keep source list even if probe fails
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [services, snapshot.captureSourceId]);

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
      if (snapshot.engine) {
        setEngine(snapshot.engine);
        setTextMode(engineToTextMode(snapshot.engine));
      }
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
    if (!toolsOpen) return;
    void refreshProcesses();
  }, [toolsOpen, refreshProcesses]);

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
    if (!toolsOpen || engine !== "agent") return;
    void loadAgentScripts(scriptQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolsOpen, engine]);

  const selectedGame = useMemo(
    () =>
      shelfGames.find((g) => g.workUid === selectedWorkUid) ??
      boundGame ??
      null,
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

  const selectedAppKey = useMemo(
    () => (selectedSource ? getSourceAppKey(selectedSource) : null),
    [selectedSource],
  );

  const sourceKey = useMemo(
    () => (selectedSource ? selectedSource.appName || selectedSource.id : null),
    [selectedSource],
  );

  const activeCrop = useMemo(
    () =>
      sourceKey ? (ocrOverview?.settings.perSourceCrops[sourceKey] ?? null) : null,
    [ocrOverview, sourceKey],
  );

  const autoStatus = ocrOverview?.autoStatus ?? null;

  const saveTexthookerSnapshot = useCallback(
    async (next: TexthookerSettingsSnapshot) => {
      setTexthookerSettings(next);
      try {
        const saved = await services.savePlayTexthookerSettings(next);
        if (mountedRef.current) {
          setTexthookerSettings(saved);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [services],
  );

  const upsertPerGameSettings = useCallback(
    (
      source: CaptureSourceInfo,
      patch: Partial<PerGameTexthookerSettings>,
    ): TexthookerSettingsSnapshot => {
      const appKey = getSourceAppKey(source);
      const existing = texthookerSettings.perGame[appKey];
      const nextEntry: PerGameTexthookerSettings = existing
        ? {
            ...existing,
            displayName: source.title || existing.displayName,
            ...patch,
          }
        : {
            appKey,
            displayName: source.title || appKey,
            textMode: "ocr",
            customHookProcess: null,
            rememberedThreadKey: null,
            hookCodes: [],
            replacements: [],
            overrides: {},
            ...patch,
          };
      return {
        ...texthookerSettings,
        perGame: {
          ...texthookerSettings.perGame,
          [appKey]: nextEntry,
        },
      };
    },
    [texthookerSettings],
  );

  const startFromSourceId = useCallback(
    async (
      sourceId: string,
      engineOverride: HookEngineKind | null = null,
    ) => {
      if (!sourceId) return;
      setBusyAction("start");
      setError(null);
      setHcodeStatus(null);
      try {
        const next = await services.startPlayHookFromSource(
          sourceId,
          selectedWorkUid || null,
          engineOverride,
        );
        onSnapshotChange(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [onSnapshotChange, selectedWorkUid, services],
  );

  const startOcrForSource = useCallback(
    async (sourceId: string) => {
      if (!sourceId) return;
      setBusyAction("start");
      setError(null);
      setHcodeStatus(null);
      try {
        const next = await services.startPlayHookSession({
          workUid: selectedWorkUid || null,
          engine: "ocr",
          captureSourceId: sourceId,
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
    },
    [
      ocrBinarize,
      ocrRegionNorm,
      onSnapshotChange,
      selectedGame?.profile?.codepage,
      selectedGame?.profile?.revisionWindowMs,
      selectedWorkUid,
      services,
    ],
  );

  const startEngineForSource = useCallback(
    async (sourceId: string, nextEngine: "clipboard" | "websocket") => {
      if (!sourceId) return;
      setBusyAction("start");
      setError(null);
      setHcodeStatus(null);
      try {
        const next = await services.startPlayHookSession({
          workUid: selectedWorkUid || null,
          engine: nextEngine,
          websocketUrl:
            nextEngine === "websocket" ? websocketUrl.trim() || null : null,
          revisionWindowMs: selectedGame?.profile?.revisionWindowMs,
          codepage: selectedGame?.profile?.codepage,
          captureSourceId: sourceId,
        });
        onSnapshotChange(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [
      onSnapshotChange,
      selectedGame?.profile?.codepage,
      selectedGame?.profile?.revisionWindowMs,
      selectedWorkUid,
      services,
      websocketUrl,
    ],
  );

  const handleSourcesLoaded = useCallback(
    (
      list: CaptureSourceInfo[],
      probed: Record<string, HookTargetInfo>,
    ) => {
      setCaptureSources(list);
      setHookTargets(probed);
    },
    [],
  );

  const handleSelectSource = useCallback(
    (source: CaptureSourceInfo, target: HookTargetInfo | null) => {
      setSelectedCaptureSourceId(source.id);
      setThumbFailed(false);
      setThumbSeq((n) => n + 1);
      setOcrError(null);
      if (target) {
        setHookTargets((prev) => ({ ...prev, [source.id]: target }));
      }
      setError(null);

      const appKey = getSourceAppKey(source);
      const remembered = texthookerSettings.perGame[appKey];
      const nextMode: TextSourceMode = remembered?.textMode ?? "ocr";
      setTextMode(nextMode);

      if (
        remembered?.textMode === "hook" &&
        texthookerSettings.defaults.hookAutomatically &&
        (target === null || target.hookable)
      ) {
        void startFromSourceId(source.id, null);
      }
    },
    [
      startFromSourceId,
      texthookerSettings.defaults.hookAutomatically,
      texthookerSettings.perGame,
    ],
  );

  const handleSelectTextMode = async (mode: TextSourceMode) => {
    if (!selectedSource || busyAction !== null) return;
    setTextMode(mode);
    setError(null);

    const nextSettings = upsertPerGameSettings(selectedSource, {
      textMode: mode,
    });
    void saveTexthookerSnapshot(nextSettings);

    if (mode === "hook") {
      if (selectedTarget && !selectedTarget.hookable) {
        if (isSessionActive) {
          setBusyAction("stop");
          try {
            const stopped = await services.stopPlayHookSession();
            onSnapshotChange(stopped);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusyAction(null);
          }
        }
        return;
      }
      await startFromSourceId(selectedSource.id, null);
    } else if (mode === "ocr") {
      await startOcrForSource(selectedSource.id);
    } else if (mode === "clipboard") {
      await startEngineForSource(selectedSource.id, "clipboard");
    } else if (mode === "websocket") {
      if (websocketUrl.trim()) {
        await startEngineForSource(selectedSource.id, "websocket");
      }
    }
  };

  const handleClearSource = async () => {
    setSelectedCaptureSourceId("");
    setShowOcrCropModal(false);
    setOcrError(null);
    setError(null);
    if (isSessionActive && busyAction === null) {
      setBusyAction("stop");
      try {
        const stopped = await services.stopPlayHookSession();
        onSnapshotChange(stopped);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    }
  };

  const reProbeCurrentSource = useCallback(
    async (autoHookIfHookable = false) => {
      setProbeNonce((n) => n + 1);
      if (!selectedCaptureSourceId) return;
      try {
        const probed = await services.probePlayHookTargets([
          selectedCaptureSourceId,
        ]);
        if (!mountedRef.current) return;
        setHookTargets((prev) => ({ ...prev, ...probed }));
        const nextTarget = probed[selectedCaptureSourceId];
        if (
          autoHookIfHookable &&
          textMode === "hook" &&
          nextTarget?.hookable
        ) {
          await startFromSourceId(selectedCaptureSourceId, null);
        }
      } catch {
        // Ignore probe errors
      }
    },
    [selectedCaptureSourceId, services, startFromSourceId, textMode],
  );

  const handleResetCustomProcess = async () => {
    if (!selectedSource || !selectedAppKey) return;
    setError(null);
    try {
      await services.setPlayCustomHookProcess(selectedAppKey, null);
      if (texthookerSettings.perGame[selectedAppKey]) {
        const nextSettings = upsertPerGameSettings(selectedSource, {
          customHookProcess: null,
        });
        void saveTexthookerSnapshot(nextSettings);
      }
      await reProbeCurrentSource(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      if (selectedSource) {
        const nextSettings = upsertPerGameSettings(selectedSource, {
          rememberedThreadKey: threadKey,
        });
        void saveTexthookerSnapshot(nextSettings);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchEngine = async (nextEngine: HookEngineKind) => {
    if (busyAction !== null) return;
    if (selectedCaptureSourceId) {
      await startFromSourceId(selectedCaptureSourceId, nextEngine);
      return;
    }
    setEngine(nextEngine);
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

  const effectiveEngine = isSessionActive ? (snapshot.engine ?? engine) : engine;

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
      setMinedToast((cur) =>
        cur?.minedAtMs === result.minedAtMs ? null : cur,
      );
    }, 4500);
  }, []);

  const handleToggleOverlay = useCallback(
    async (visible?: boolean) => {
      if (overlayBusy) return;
      if (overlay?.platform.overlaySupported === false) return;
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
    [overlay?.platform.overlaySupported, overlayBusy, services],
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
        const res = await services.minePlayLine(lineId ? { lineId } : {});
        showMinedConfirmation(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setMiningBusy(false);
      }
    },
    [miningBusy, services, showMinedConfirmation],
  );

  // Shift+M shortcut owned by HookWorkbench when focused
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(document.activeElement)
      ) {
        return;
      }
      if (
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "m"
      ) {
        event.preventDefault();
        void handleMineLine();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleMineLine]);

  const handleScanOcr = useCallback(async () => {
    if (!selectedSource || scanningOcr) return;
    setScanningOcr(true);
    setOcrError(null);
    try {
      const force = Boolean(ocrOverview?.autoStatus.enabled);
      const result = await services.scanPlayOcr(selectedSource.id, force);
      if (!mountedRef.current) return;
      if (result.emittedLine) {
        onLineIngested?.(result.emittedLine);
      }
      const [freshOverview, freshSession] = await Promise.all([
        services.getPlayOcrOverview().catch(() => null),
        services.getPlaySessionSnapshot().catch(() => null),
      ]);
      if (!mountedRef.current) return;
      if (freshOverview) setOcrOverview(freshOverview);
      if (freshSession) onSnapshotChange(freshSession);
    } catch (err) {
      if (mountedRef.current) {
        setOcrError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setScanningOcr(false);
      }
    }
  }, [
    ocrOverview?.autoStatus.enabled,
    onLineIngested,
    onSnapshotChange,
    scanningOcr,
    selectedSource,
    services,
  ]);

  const handleToggleAutoOcr = useCallback(async () => {
    if (!selectedSource || togglingAutoOcr) return;
    setTogglingAutoOcr(true);
    setOcrError(null);
    try {
      const nextEnabled = !ocrOverview?.autoStatus.enabled;
      const nextStatus = await services.setPlayAutoOcr(
        nextEnabled,
        selectedSource.id,
      );
      if (!mountedRef.current) return;
      setOcrOverview((prev) =>
        prev ? { ...prev, autoStatus: nextStatus } : prev,
      );
      const fresh = await services.getPlayOcrOverview().catch(() => null);
      if (mountedRef.current && fresh) {
        setOcrOverview(fresh);
      }
    } catch (err) {
      if (mountedRef.current) {
        setOcrError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setTogglingAutoOcr(false);
      }
    }
  }, [
    ocrOverview?.autoStatus.enabled,
    selectedSource,
    services,
    togglingAutoOcr,
  ]);

  const handleApplyCrop = useCallback(
    async (crop: NormalizedRect | null, nextBinarize: boolean) => {
      if (!sourceKey) return;
      setOcrError(null);
      let nextOverview = await services.setPlaySourceCrop(sourceKey, crop);
      if (nextOverview.settings.binarize !== nextBinarize) {
        nextOverview = await services.savePlayOcrSettings({
          ...nextOverview.settings,
          binarize: nextBinarize,
        });
      }
      if (!mountedRef.current) return;
      setOcrOverview(nextOverview);
      setOcrRegionNorm(crop ?? DEFAULT_OCR_REGION);
      setOcrBinarize(nextBinarize);
      setThumbSeq((n) => n + 1);
      const meta = await services
        .getPlayCapturePreviewMeta()
        .catch(() => null);
      if (mountedRef.current && meta) {
        setCapturePreviewMeta(meta);
      }
    },
    [services, sourceKey],
  );

  const handleClearCrop = useCallback(async () => {
    if (!sourceKey) return;
    setOcrError(null);
    try {
      const nextOverview = await services.setPlaySourceCrop(sourceKey, null);
      if (!mountedRef.current) return;
      setOcrOverview(nextOverview);
      setOcrRegionNorm(DEFAULT_OCR_REGION);
    } catch (err) {
      if (mountedRef.current) {
        setOcrError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [services, sourceKey]);

  // Global Shift+F8 OCR scan + pause_game / pause_and_scan shortcuts
  useEffect(() => {
    if (showOcrCropModal || showOcrSettingsModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(document.activeElement)
      ) {
        return;
      }
      if (
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key === "F8"
      ) {
        if (!selectedSource) return;
        event.preventDefault();
        void handleScanOcr();
        return;
      }

      const radialCfg = normalizeRadialMenuConfig(
        overlay?.config.radialMenu ?? DEFAULT_RADIAL_MENU_CONFIG,
      );
      const matchedSlot = matchRadialShortcut(
        {
          key: event.key,
          code: event.code,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          metaKey: event.metaKey,
        },
        radialCfg,
        { useDefaults: true },
      );
      if (matchedSlot === "pause_game") {
        event.preventDefault();
        void services
          .togglePlayPause("manual")
          .then((snap) => {
            if (mountedRef.current) setOverlay(snap);
          })
          .catch(() => {});
      } else if (matchedSlot === "pause_and_scan") {
        event.preventDefault();
        void (async () => {
          try {
            const snap = await services.setPlayPauseReason("manual", true);
            if (mountedRef.current) setOverlay(snap);
          } catch {
            // Non-fatal: continue OCR scan even if process pause is refused
          }
          if (selectedSource) {
            await handleScanOcr();
          }
        })();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleScanOcr,
    overlay?.config.radialMenu,
    selectedSource,
    services,
    showOcrCropModal,
    showOcrSettingsModal,
  ]);

  const updateDefaultsAndOverlay = useCallback(
    async (patch: Partial<TexthookerDefaults>) => {
      const nextDefaults: TexthookerDefaults = {
        ...texthookerSettings.defaults,
        ...patch,
      };
      if (nextDefaults.cardLook === "transparent") {
        nextDefaults.autoAlign = true;
      }
      const nextSnapshot: TexthookerSettingsSnapshot = {
        ...texthookerSettings,
        defaults: nextDefaults,
      };
      setTexthookerSettings(nextSnapshot);

      try {
        await services.updatePlayOverlayConfig({
          ...(patch.showCard !== undefined ? { showCard: patch.showCard } : {}),
          ...(patch.cardLook !== undefined ? { cardLook: patch.cardLook } : {}),
          ...(patch.autoAlign !== undefined ||
          nextDefaults.cardLook === "transparent"
            ? { autoAlign: nextDefaults.autoAlign }
            : {}),
          ...(patch.backgroundOpacity !== undefined
            ? { opacity: patch.backgroundOpacity }
            : {}),
          ...(patch.textSize !== undefined
            ? { fontSizePx: TEXT_SIZE_PX_MAP[patch.textSize] }
            : {}),
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }

      void saveTexthookerSnapshot(nextSnapshot);
    },
    [saveTexthookerSnapshot, services, texthookerSettings],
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

  const overlayCardLook: CardLook =
    overlay?.config.cardLook ?? texthookerSettings.defaults.cardLook;
  const isTransparentCard = overlayCardLook === "transparent";
  const overlayAutoAlign = isTransparentCard
    ? true
    : (overlay?.config.autoAlign ?? texthookerSettings.defaults.autoAlign);
  const overlayShowCard: ShowCardMode =
    overlay?.config.showCard ?? texthookerSettings.defaults.showCard;
  const overlayTextSize: TexthookerDefaults["textSize"] = overlay?.config
    .fontSizePx
    ? fontSizePxToTextSize(overlay.config.fontSizePx)
    : texthookerSettings.defaults.textSize;
  const overlayOpacityPct = Math.round(
    (overlay?.config.opacity ?? texthookerSettings.defaults.backgroundOpacity) *
      100,
  );

  const showNotHookableCallout =
    Boolean(selectedSource) &&
    textMode === "hook" &&
    Boolean(selectedTarget && !selectedTarget.hookable);

  const backendPill = captureStatus?.capabilities.backend ?? "capture";
  const sourceThumbnailUrl = selectedSource
    ? capturePreviewMeta?.sourceId === selectedSource.id
      ? services.getPlayCapturePreviewUrl(capturePreviewMeta.frameId)
      : services.getPlayCaptureThumbnailUrl(selectedSource.id, thumbSeq)
    : null;

  return (
    <section
      aria-label="Hook Workbench"
      className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]"
    >
      {/* Left Sidebar (Kimochi-style 320px column) */}
      <aside className="space-y-3">
        {/* 1. Source Card */}
        <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)]">
          {!selectedSource ? (
            <div className="flex flex-col items-center justify-center gap-3 px-4 py-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]">
                <AppWindow className="h-5 w-5" />
              </div>
              <p className="text-xs font-semibold text-[var(--m3-on-surface)]">
                No capture source selected
              </p>
              <button
                type="button"
                onClick={() => setShowSourcePickerModal(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
              >
                <Monitor className="h-3.5 w-3.5" />
                <span>Choose a source</span>
              </button>
              <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                {backendPill}
              </span>
            </div>
          ) : (
            <div className="space-y-3 p-3">
              {/* 16:9 Window Thumbnail + Active Crop Highlight Overlay */}
              <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-high)]">
                {sourceThumbnailUrl && !thumbFailed ? (
                  <img
                    src={sourceThumbnailUrl}
                    alt={selectedSource.title}
                    onError={() => setThumbFailed(true)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[var(--m3-on-surface-variant)]/60">
                    {selectedSource.kind === "display" ? (
                      <Monitor className="h-6 w-6" />
                    ) : (
                      <AppWindow className="h-6 w-6" />
                    )}
                    <span className="text-[10px]">No preview</span>
                  </div>
                )}

                {activeCrop && (
                  <div
                    data-source-crop-highlight="true"
                    className="pointer-events-none absolute inset-0"
                  >
                    <div
                      style={{
                        top: 0,
                        left: 0,
                        right: 0,
                        height: `${activeCrop.y * 100}%`,
                        backgroundColor: "rgba(0, 0, 0, 0.55)",
                      }}
                      className="absolute"
                    />
                    <div
                      style={{
                        top: `${(activeCrop.y + activeCrop.height) * 100}%`,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: "rgba(0, 0, 0, 0.55)",
                      }}
                      className="absolute"
                    />
                    <div
                      style={{
                        top: `${activeCrop.y * 100}%`,
                        left: 0,
                        width: `${activeCrop.x * 100}%`,
                        height: `${activeCrop.height * 100}%`,
                        backgroundColor: "rgba(0, 0, 0, 0.55)",
                      }}
                      className="absolute"
                    />
                    <div
                      style={{
                        top: `${activeCrop.y * 100}%`,
                        left: `${(activeCrop.x + activeCrop.width) * 100}%`,
                        right: 0,
                        height: `${activeCrop.height * 100}%`,
                        backgroundColor: "rgba(0, 0, 0, 0.55)",
                      }}
                      className="absolute"
                    />
                    <div
                      style={{
                        left: `${activeCrop.x * 100}%`,
                        top: `${activeCrop.y * 100}%`,
                        width: `${activeCrop.width * 100}%`,
                        height: `${activeCrop.height * 100}%`,
                      }}
                      className="absolute border-2 border-[var(--m3-primary)]"
                    />
                  </div>
                )}
              </div>

              {/* Window Title, App & Change/Clear Actions */}
              <div className="space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p
                      title={selectedSource.title}
                      className="truncate text-xs font-semibold text-[var(--m3-on-surface)]"
                    >
                      {selectedSource.title}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--m3-on-surface-variant)]">
                      {selectedSource.appName && (
                        <span className="truncate font-mono">
                          {selectedSource.appName}
                        </span>
                      )}
                      {selectedTarget?.via && (
                        <span className="rounded-full bg-sky-500/15 px-1.5 py-0.25 font-medium text-sky-300">
                          via {selectedTarget.via.app}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowSourcePickerModal(true)}
                    className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    <Monitor className="h-3 w-3" />
                    <span>Change source</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Clear source"
                    onClick={() => void handleClearSource()}
                    className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                    <span>Clear</span>
                  </button>
                </div>
              </div>

              {/* Text Selector Row */}
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[var(--m3-on-surface-variant)]">
                    Text
                  </span>
                  <div
                    role="group"
                    aria-label="Text source mode"
                    className="inline-flex flex-1 items-center justify-end gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-0.5"
                  >
                    {TEXT_SOURCE_MODES.map((m) => {
                      const active = textMode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          aria-pressed={active}
                          disabled={busyAction !== null}
                          onClick={() => void handleSelectTextMode(m.id)}
                          className={`h-6.5 flex-1 rounded-full px-2 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 ${
                            active
                              ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                              : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                          }`}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* WebSocket compact URL input */}
                {textMode === "websocket" && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (selectedSource) {
                        void startEngineForSource(
                          selectedSource.id,
                          "websocket",
                        );
                      }
                    }}
                    className="flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      aria-label="WebSocket URL"
                      value={websocketUrl}
                      onChange={(e) => setWebsocketUrl(e.target.value)}
                      placeholder="ws://127.0.0.1:9001"
                      className="h-7.5 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 font-mono text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={busyAction !== null}
                      className="inline-flex h-7.5 shrink-0 items-center rounded-lg bg-[var(--m3-primary-container)] px-2.5 text-[11px] font-semibold text-[var(--m3-on-primary-container)] cursor-pointer"
                    >
                      Connect
                    </button>
                  </form>
                )}

                {/* Inline Kimochi Callout if window isn't hookable */}
                {showNotHookableCallout && (
                  <div
                    role="status"
                    className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px]"
                  >
                    <div className="font-semibold text-amber-200">
                      This window can&apos;t be hooked
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowProcessDialog(true)}
                      className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 cursor-pointer"
                    >
                      <Cpu className="h-3 w-3" />
                      <span>Choose the game…</span>
                    </button>
                  </div>
                )}

                {/* Single-line Hooked Text Menu when Hook is active */}
                {textMode === "hook" && (
                  <HookControls
                    session={snapshot}
                    selectedTarget={selectedTarget}
                    busy={busyAction !== null}
                    showAllThreads={showLikelyNoise}
                    onToggleShowAllThreads={setShowLikelyNoise}
                    onSelectThread={(threadKey) =>
                      void handleSelectThreadOptional(threadKey)
                    }
                    onSwitchEngine={(nextEngine) =>
                      void handleSwitchEngine(nextEngine)
                    }
                    hasCustomProcess={Boolean(
                      selectedTarget?.via && !selectedTarget.via.auto,
                    )}
                    onChooseProcess={() => setShowProcessDialog(true)}
                    onResetProcess={() => void handleResetCustomProcess()}
                    onOpenHookSettings={() => {
                      setSettingsModalInitialKey(selectedAppKey);
                      setShowSettingsModal(true);
                    }}
                  />
                )}
              </div>
            </div>
          )}
        </div>

        {/* 1b. OCR Controls (OCR mode only) */}
        {textMode === "ocr" && (
          <div
            aria-label="OCR Controls"
            className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5 text-xs"
          >
            {/* Dedicated Crop area row */}
            <div data-crop-area-row="true" className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[var(--m3-on-surface-variant)]">
                  Crop area
                </span>
                <span
                  data-crop-area-summary="true"
                  className="font-mono text-[11px] text-[var(--m3-on-surface)]"
                >
                  {activeCrop
                    ? `Custom crop · ${Math.round(activeCrop.width * 100)}% × ${Math.round(activeCrop.height * 100)}%`
                    : "Full window"}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={!selectedSource}
                  onClick={() => setShowOcrCropModal(true)}
                  className="inline-flex h-7.5 flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  <Crop className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                  <span>Set OCR crop area…</span>
                </button>

                {activeCrop && (
                  <button
                    type="button"
                    onClick={() => void handleClearCrop()}
                    className="inline-flex h-7.5 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                    <span>Clear</span>
                  </button>
                )}
              </div>
            </div>

            {/* OCR Action & Model Section */}
            <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!selectedSource || scanningOcr}
                  onClick={() => void handleScanOcr()}
                  className="inline-flex h-9 flex-1 items-center justify-between gap-2 rounded-full bg-[var(--m3-primary)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary)] shadow-xs transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {scanningOcr ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ScanText className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {autoStatus?.enabled ? "Force rescan" : "Scan"}
                    </span>
                  </span>
                  <kbd className="rounded bg-black/20 px-1.5 py-0.5 font-mono text-[10px] font-medium">
                    Shift+F8
                  </kbd>
                </button>

                <button
                  type="button"
                  aria-pressed={Boolean(autoStatus?.enabled)}
                  disabled={!selectedSource || togglingAutoOcr}
                  onClick={() => void handleToggleAutoOcr()}
                  className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                    autoStatus?.enabled
                      ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                      : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                  }`}
                >
                  <span>Auto OCR</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                      autoStatus?.enabled
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                    }`}
                  >
                    {autoStatus?.enabled ? "On" : "Off"}
                  </span>
                </button>
              </div>

              {(autoStatus?.enabled || autoStatus?.state === "paused_error") && (
                <div
                  data-auto-ocr-status={autoStatus.state}
                  className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--m3-on-surface)]">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        autoStatus.state === "paused_error"
                          ? "bg-rose-400"
                          : autoStatus.state === "scanning"
                            ? "animate-pulse bg-[var(--m3-primary)]"
                            : autoStatus.state === "settling"
                              ? "animate-pulse bg-amber-400"
                              : "bg-emerald-400"
                      }`}
                    />
                    <span>
                      {autoStatus.state === "watching"
                        ? "Watching"
                        : autoStatus.state === "settling"
                          ? "Settling"
                          : autoStatus.state === "scanning"
                            ? "Scanning"
                            : autoStatus.state === "paused_error"
                              ? "Paused (error)"
                              : "Off"}
                    </span>
                  </span>
                  {autoStatus.watcherName && (
                    <span className="truncate text-[10px] text-[var(--m3-on-surface-variant)]">
                      {autoStatus.watcherName}
                    </span>
                  )}
                </div>
              )}

              {autoStatus?.state === "paused_error" && autoStatus.lastError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300"
                >
                  {autoStatus.lastError}
                </div>
              )}

              {ocrError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300"
                >
                  {ocrError}
                </div>
              )}

              <OcrModelMenu
                services={services}
                overview={ocrOverview}
                onOverviewChange={setOcrOverview}
                onOpenSettings={() => setShowOcrSettingsModal(true)}
                onError={setOcrError}
              />
            </div>
          </div>
        )}

        {/* 2. Overlay Card */}
        <div
          aria-label="Overlay Card"
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-pressed={isOverlayVisible}
              disabled={
                overlayBusy || overlay?.platform.overlaySupported === false
              }
              onClick={() => void handleToggleOverlay()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${
                isOverlayVisible
                  ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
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
              className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 ${
                isGamepadLookup
                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                  : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <Gamepad2 className="h-3.5 w-3.5" />
              <span>
                Game ↔ Lookup: {isGamepadLookup ? "Lookup" : "Game"}
              </span>
            </button>
          </div>

          {overlay?.platform.overlaySupported === false && (
            <p
              role="status"
              className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-200"
            >
              Overlay unavailable
            </p>
          )}

          <div className="border-t border-[var(--border-subtle)] pt-2.5">
            <button
              type="button"
              aria-expanded={overlayOptionsOpen}
              onClick={() => setOverlayOptionsOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-1 py-0.5 text-[11px] font-semibold text-[var(--m3-on-surface-variant)] transition hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <span>Overlay options</span>
              {overlayOptionsOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>

            {overlayOptionsOpen && (
              <div className="mt-2.5 space-y-2">
                <label className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                    <span>Auto align</span>
                    {isTransparentCard && (
                      <Eye
                        aria-label="Locked on for transparent card"
                        className="h-3.5 w-3.5 text-[var(--m3-primary)]"
                      />
                    )}
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Overlay auto align"
                    checked={overlayAutoAlign}
                    disabled={isTransparentCard || overlayBusy}
                    onChange={(e) =>
                      void updateDefaultsAndOverlay({
                        autoAlign: e.target.checked,
                      })
                    }
                    className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Card look
                  </span>
                  <select
                    aria-label="Overlay card look"
                    value={overlayCardLook}
                    disabled={overlayBusy}
                    onChange={(e) =>
                      void updateDefaultsAndOverlay({
                        cardLook: e.target.value as CardLook,
                      })
                    }
                    className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  >
                    <option value="theme">Same as Kyaru</option>
                    <option value="light">Light</option>
                    <option value="dark">Dark</option>
                    <option value="blend">Blend</option>
                    <option value="transparent">Transparent</option>
                  </select>
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Show card
                  </span>
                  <select
                    aria-label="Overlay show card"
                    value={overlayShowCard}
                    disabled={overlayBusy}
                    onChange={(e) =>
                      void updateDefaultsAndOverlay({
                        showCard: e.target.value as ShowCardMode,
                      })
                    }
                    className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  >
                    <option value="always">Always</option>
                    <option value="while_holding_lookup">
                      While holding Shift
                    </option>
                    <option value="never">Never</option>
                  </select>
                </label>

                {!overlayAutoAlign && !isTransparentCard && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Text size
                    </span>
                    <select
                      aria-label="Overlay text size"
                      value={overlayTextSize}
                      disabled={overlayBusy}
                      onChange={(e) =>
                        void updateDefaultsAndOverlay({
                          textSize: e.target
                            .value as TexthookerDefaults["textSize"],
                        })
                      }
                      className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    >
                      <option value="small">Small</option>
                      <option value="medium">Medium</option>
                      <option value="large">Large</option>
                      <option value="larger">Larger</option>
                    </select>
                  </label>
                )}

                {!isTransparentCard && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Opacity
                    </span>
                    <div className="flex w-36 items-center gap-2">
                      <input
                        type="range"
                        aria-label="Overlay opacity"
                        min={40}
                        max={100}
                        step={5}
                        value={overlayOpacityPct}
                        disabled={overlayBusy}
                        onChange={(e) =>
                          void updateDefaultsAndOverlay({
                            backgroundOpacity: Number(e.target.value) / 100,
                          })
                        }
                        className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
                      />
                      <span className="w-8 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]">
                        {overlayOpacityPct}%
                      </span>
                    </div>
                  </label>
                )}

                <label className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Lookup key
                  </span>
                  <select
                    aria-label="Overlay lookup key"
                    value={overlay?.config.lookupKey ?? "shift"}
                    disabled={overlayBusy}
                    onChange={(e) => {
                      const nextKey = e.target.value as LookupKey;
                      void services
                        .updatePlayOverlayConfig({ lookupKey: nextKey })
                        .then(setOverlay)
                        .catch(() => {});
                    }}
                    className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  >
                    <option value="shift">Shift</option>
                    <option value="ctrl">Ctrl</option>
                    <option value="alt">Alt</option>
                    <option value="meta">Super / Meta</option>
                    <option
                      value="mouse_middle"
                      disabled={overlay?.platform.mouseButtonGateSupported === false}
                    >
                      Middle Click
                    </option>
                    <option
                      value="mouse_back"
                      disabled={overlay?.platform.mouseButtonGateSupported === false}
                    >
                      Mouse Back
                    </option>
                    <option
                      value="mouse_forward"
                      disabled={overlay?.platform.mouseButtonGateSupported === false}
                    >
                      Mouse Forward
                    </option>
                  </select>
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                    <span>Look up on hover</span>
                    {overlay?.platform.shiftGateSupported === false && (
                      <Eye
                        aria-label="Locked on because Wayland compositor cannot relay Shift"
                        className="h-3.5 w-3.5 text-[var(--m3-primary)]"
                      />
                    )}
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Overlay look up on hover"
                    checked={
                      overlay?.platform.shiftGateSupported === false
                        ? true
                        : Boolean(overlay?.config.hoverLookup)
                    }
                    disabled={
                      overlayBusy ||
                      overlay?.platform.shiftGateSupported === false
                    }
                    onChange={(e) => {
                      const next = e.target.checked;
                      void services
                        .updatePlayOverlayConfig({ hoverLookup: next })
                        .then(setOverlay)
                        .catch(() => {});
                    }}
                    className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
                  />
                </label>

                {(overlay?.config.hoverLookup ||
                  overlay?.platform.shiftGateSupported === false) && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Hover delay
                    </span>
                    <div className="flex w-36 items-center gap-2">
                      <input
                        type="range"
                        aria-label="Overlay hover delay"
                        min={50}
                        max={1000}
                        step={10}
                        value={overlay?.config.hoverDelayMs ?? 220}
                        disabled={overlayBusy}
                        onChange={(e) => {
                          const ms = Number(e.target.value);
                          void services
                            .updatePlayOverlayConfig({ hoverDelayMs: ms })
                            .then(setOverlay)
                            .catch(() => {});
                        }}
                        className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
                      />
                      <span className="w-10 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]">
                        {overlay?.config.hoverDelayMs ?? 220}ms
                      </span>
                    </div>
                  </label>
                )}

                {overlay?.platform.shiftGateSupported !== false && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Show hint bar
                    </span>
                    <input
                      type="checkbox"
                      aria-label="Overlay show hint bar"
                      checked={overlay?.config.showHintBar !== false}
                      disabled={overlayBusy}
                      onChange={(e) => {
                        const showHintBar = e.target.checked;
                        void services
                          .updatePlayOverlayConfig({ showHintBar })
                          .then(setOverlay)
                          .catch(() => {});
                      }}
                      className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                    />
                  </label>
                )}

                {overlay?.platform.os === "windows" && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Keep cursor visible
                    </span>
                    <input
                      type="checkbox"
                      aria-label="Overlay keep cursor visible"
                      checked={Boolean(overlay?.config.keepCursorVisible)}
                      disabled={overlayBusy}
                      onChange={(e) => {
                        const keepCursorVisible = e.target.checked;
                        void services
                          .updatePlayOverlayConfig({ keepCursorVisible })
                          .then(setOverlay)
                          .catch(() => {});
                      }}
                      className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                    />
                  </label>
                )}

                <OverlayAppearanceSettings
                  services={services}
                  config={overlay?.config ?? null}
                  pauseStatus={overlay?.pauseStatus ?? null}
                  disabled={overlayBusy}
                  onOverlayUpdated={setOverlay}
                  onGroupTextRegionsChange={(groupTextRegions) => {
                    if (!ocrOverview) return;
                    const nextSettings = {
                      ...ocrOverview.settings,
                      groupTextRegions,
                    };
                    setOcrOverview({
                      ...ocrOverview,
                      settings: nextSettings,
                    });
                    void services
                      .savePlayOcrSettings(nextSettings)
                      .then((saved) => {
                        if (mountedRef.current) {
                          setOcrOverview(saved);
                        }
                      })
                      .catch(() => {});
                  }}
                />
              </div>
            )}
          </div>
        </div>

        {/* 3. Kimochi Options Card (Hook / Clipboard / WebSocket only) */}
        {textMode !== "ocr" && (
          <div
            aria-label="Options Card"
            className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5 text-xs"
          >
            <div className="space-y-2">
              <label className="flex cursor-pointer items-center justify-between gap-2">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  OCR other text
                </span>
                <input
                  type="checkbox"
                  aria-label="OCR other text"
                  checked={texthookerSettings.defaults.ocrOtherText}
                  onChange={(e) =>
                    void saveTexthookerSnapshot({
                      ...texthookerSettings,
                      defaults: {
                        ...texthookerSettings.defaults,
                        ocrOtherText: e.target.checked,
                      },
                    })
                  }
                  className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                />
              </label>

              {texthookerSettings.defaults.ocrOtherText && (
                <div className="space-y-1.5 pl-4 text-[11px] text-[var(--m3-on-surface-variant)]">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label="Auto OCR"
                      checked={texthookerSettings.defaults.autoOcrOtherText}
                      onChange={(e) =>
                        void saveTexthookerSnapshot({
                          ...texthookerSettings,
                          defaults: {
                            ...texthookerSettings.defaults,
                            autoOcrOtherText: e.target.checked,
                          },
                        })
                      }
                      className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                    />
                    <span>Auto OCR</span>
                  </label>

                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label="Show in log"
                      checked={texthookerSettings.defaults.showOcrInLog}
                      onChange={(e) =>
                        void saveTexthookerSnapshot({
                          ...texthookerSettings,
                          defaults: {
                            ...texthookerSettings.defaults,
                            showOcrInLog: e.target.checked,
                          },
                        })
                      }
                      className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                    />
                    <span>Show in log</span>
                  </label>
                </div>
              )}
            </div>

            <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
              <button
                type="button"
                disabled={!selectedSource || scanningOcr}
                onClick={() => void handleScanOcr()}
                className="inline-flex h-8 w-full items-center justify-between gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  {scanningOcr ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ScanText className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                  )}
                  <span>Scan</span>
                </span>
                <kbd className="rounded bg-[var(--m3-surface-high)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                  Shift+F8
                </kbd>
              </button>

              {ocrError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300"
                >
                  {ocrError}
                </div>
              )}

              <OcrModelMenu
                services={services}
                overview={ocrOverview}
                onOverviewChange={setOcrOverview}
                onOpenSettings={() => setShowOcrSettingsModal(true)}
                onError={setOcrError}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
              <button
                type="button"
                onClick={() => {
                  setSettingsModalInitialKey(selectedAppKey);
                  setShowSettingsModal(true);
                }}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <Settings className="h-3.5 w-3.5" />
                <span>Text Hooker settings…</span>
              </button>
            </div>
          </div>
        )}
      </aside>

      {/* Right Main Pane — Reading Log */}
      <div className="flex min-w-0 flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)]">
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2">
              <span
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  snapshot.phase === "attached"
                    ? "bg-emerald-400"
                    : snapshot.phase === "starting"
                      ? "bg-sky-400"
                      : snapshot.phase === "error"
                        ? "bg-rose-400"
                        : "bg-[var(--m3-on-surface-variant)]/50"
                }`}
              />
              <h2 className="truncate text-sm font-semibold text-[var(--m3-on-surface)]">
                {selectedGame?.title ??
                  selectedSource?.title ??
                  "Reading Log"}
              </h2>
            </div>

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
              className="h-8 max-w-[210px] rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
            >
              <option value="">Unbound / Ad-hoc</option>
              {shelfGames.map((g) => (
                <option key={g.workUid} value={g.workUid}>
                  {g.title}
                  {g.variant ? ` (${g.variant})` : ""}
                </option>
              ))}
            </select>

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
                <span>Auto-saved</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={miningBusy}
              onClick={() => void handleMineLine()}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Mine Last Line (Shift+M)</span>
            </button>

            <button
              type="button"
              aria-label="Text Hooker Settings"
              onClick={() => {
                setSettingsModalInitialKey(selectedAppKey);
                setShowSettingsModal(true);
              }}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <Settings className="h-4 w-4" />
            </button>

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Hook Workbench"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Status / Warning / Overlay Stack */}
        <div className="space-y-3 p-4">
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

          {(snapshot.witnessVouchedAtMs !== null || snapshot.autoPickNote) && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2 text-xs">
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

          {logLookup && (
            <div
              role="region"
              aria-label="Texthooker Dictionary Lookup"
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3"
            >
              <DictionaryPopup
                services={services}
                inline
                recordTelemetry
                context={{
                  query: logLookup.query,
                  sentence: logLookup.sentence,
                  workUid: snapshot.workUid ?? boundGame?.workUid ?? undefined,
                }}
                onClose={() => setLogLookup(null)}
              />
            </div>
          )}

          {/* Spacious Reading Log Stream */}
          <div className="flex flex-col">
            {orderedLines.length === 0 ? (
              <div className="flex min-h-[260px] flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] px-6 py-12 text-center">
                <p className="text-sm font-medium text-[var(--m3-on-surface)]">
                  Play your game — each new line will appear here.
                </p>
                {snapshot.statusMessage && (
                  <p className="mt-1 text-xs text-[var(--m3-on-surface-variant)]">
                    {snapshot.statusMessage}
                  </p>
                )}
              </div>
            ) : (
              <div className="max-h-[520px] space-y-2 overflow-y-auto pr-1">
                {orderedLines.map((line, index) => {
                  const isLatest = index === 0;
                  const isCopied = copiedLineId === line.lineId;
                  const snapEntry = snapshotsById.get(line.lineId);
                  const isOcrLine = line.source.includes("ocr");
                  return (
                    <div
                      key={line.lineId}
                      data-play-line-id={line.lineId}
                      className={`group flex w-full flex-col gap-1.5 rounded-2xl border px-4 py-3 text-left transition ${
                        isLatest
                          ? "border-[var(--m3-primary)]/55 bg-[var(--m3-primary-container)]/20"
                          : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
                      }`}
                    >
                      <div className="flex w-full items-start gap-2.5">
                        <span
                          title={line.source}
                          className="mt-1.5 shrink-0 text-[var(--m3-on-surface-variant)]"
                        >
                          {isOcrLine ? (
                            <ScanText className="h-3.5 w-3.5 text-sky-400" />
                          ) : (
                            <Plug className="h-3.5 w-3.5 text-emerald-400" />
                          )}
                        </span>

                        <button
                          type="button"
                          onClick={() => void handleCopyLine(line)}
                          className="min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <p
                            lang="ja"
                            className={`text-base sm:text-lg leading-relaxed text-[var(--m3-on-surface)] ${
                              isLatest ? "font-semibold" : "font-normal"
                            }`}
                          >
                            {line.text}
                          </p>
                        </button>

                        <div className="mt-1 flex shrink-0 items-center gap-1.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                          <button
                            type="button"
                            onClick={() =>
                              setLogLookup({
                                query: line.text.trim(),
                                sentence: line.text,
                              })
                            }
                            aria-label={`Lookup line ${line.text}`}
                            className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                          >
                            <BookOpen className="h-3 w-3 text-[var(--m3-primary)]" />
                            <span>Lookup</span>
                          </button>
                          <button
                            type="button"
                            disabled={miningBusy}
                            onClick={() => void handleMineLine(line.lineId)}
                            aria-label={`Mine line ${line.text}`}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-1 text-[11px] font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                          >
                            <Sparkles className="h-3 w-3" />
                            <span>Mine</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCopyLine(line)}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2.5 py-1 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:text-[var(--m3-on-surface)] cursor-pointer"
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

                      <div className="flex flex-wrap items-center gap-2 pl-6 text-[10px] font-mono text-[var(--m3-on-surface-variant)]">
                        <span>{formatLineTime(line.timestampMs)}</span>
                        <span>·</span>
                        <span>{line.source}</span>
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
        </div>

        {/* Compact Collapsible Footer (Tools / Manual H-Code & Test Line) */}
        <div className="mt-auto border-t border-[var(--border-subtle)] px-4 py-2.5 text-xs">
          <button
            type="button"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <Wrench className="h-3.5 w-3.5" />
            <span>Tools / Manual H-Code &amp; Test Line</span>
            {toolsOpen ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>

          {toolsOpen && (
            <div className="mt-3 space-y-3 border-t border-[var(--border-subtle)] pt-3">
              {/* Manual H-Code & Test/External Line */}
              <div className="grid gap-3 md:grid-cols-2">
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
                    <p className="text-[11px] text-emerald-300">
                      {hcodeStatus}
                    </p>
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

              {/* Manual PID Attach */}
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
                          <SlidersHorizontal className="h-3 w-3" />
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
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modals */}
      <SourcePickerModal
        open={showSourcePickerModal}
        services={services}
        selectedSourceId={selectedCaptureSourceId}
        probeNonce={probeNonce}
        onSourcesLoaded={handleSourcesLoaded}
        onSelectSource={handleSelectSource}
        onClose={() => setShowSourcePickerModal(false)}
      />

      <TexthookerSettingsModal
        open={showSettingsModal}
        services={services}
        initialSelectedAppKey={settingsModalInitialKey}
        openRequestNonce={settingsModalOpenNonce}
        sessionActive={isSessionActive}
        currentSource={selectedSource}
        onClose={() => setShowSettingsModal(false)}
        onSaved={(saved) => {
          setTexthookerSettings(saved);
          void services
            .getPlayOverlayState()
            .then(setOverlay)
            .catch(() => {});
        }}
        onHookProcessChanged={() => void reProbeCurrentSource(false)}
        onForgetThread={() => handleSelectThreadOptional(null)}
      />

      <HookProcessDialog
        open={showProcessDialog}
        services={services}
        source={selectedSource}
        onClose={() => setShowProcessDialog(false)}
        onProcessSelected={(targetProgram) => {
          if (selectedSource) {
            const nextSettings = upsertPerGameSettings(selectedSource, {
              customHookProcess: targetProgram,
            });
            void saveTexthookerSnapshot(nextSettings);
          }
        }}
        onUpdated={() => {
          void reProbeCurrentSource(true);
        }}
      />

      {selectedSource && (
        <OcrCropModal
          open={showOcrCropModal}
          services={services}
          source={selectedSource}
          initialCrop={activeCrop}
          initialBinarize={ocrOverview?.settings.binarize ?? ocrBinarize}
          onApply={handleApplyCrop}
          onClose={() => setShowOcrCropModal(false)}
        />
      )}

      <OcrSettingsModal
        open={showOcrSettingsModal}
        services={services}
        overview={ocrOverview}
        onOverviewChange={(next) => {
          setOcrOverview(next);
          setOcrBinarize(next.settings.binarize);
        }}
        onClose={() => setShowOcrSettingsModal(false)}
      />
    </section>
  );
}
