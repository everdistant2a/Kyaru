import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Cpu,
  Download,
  Loader2,
  Pause,
  Play,
  ScanText,
  Trash2,
  X,
} from "lucide-react";
import type {
  AppServices,
  OcrEngineId,
  OcrEngineInfo,
  OcrModelEngineId,
  OcrModelStatus,
  OcrOverviewSnapshot,
  OcrSettings,
} from "../services/types";
import {
  capabilitiesFromOcrOverview,
  resolveWatcher,
  watcherChoiceApplies,
  type WatcherChoice,
} from "./ocr/watcher";

export interface OcrSettingsModalProps {
  open: boolean;
  services: AppServices;
  overview: OcrOverviewSnapshot | null;
  onOverviewChange: (next: OcrOverviewSnapshot) => void;
  onClose: () => void;
}

const DEFAULT_OCR_SETTINGS: OcrSettings = {
  activeEngine: "google_lens",
  autoOcrWatcher: "automatic",
  adaptivePolling: true,
  settleReadings: 2,
  maxWaitMs: 4000,
  minIntervalMs: 1200,
  basePollMs: 500,
  filterFurigana: true,
  furiganaStrength: 3,
  groupTextRegions: false,
  binarize: false,
  perSourceCrops: {},
};

const ENGINE_TO_MODEL_ID: Partial<Record<OcrEngineId, OcrModelEngineId>> = {
  paddle_ocr: "ppocr",
  meiki_ocr: "meikiocr",
  manga_ocr: "mangaocr",
  vocr6: "vocr",
  screen_ai: "screenai",
};

const FURIGANA_STRENGTH_LABELS: Record<number, string> = {
  1: "1: Gentle",
  2: "2: Light",
  3: "3: Balanced",
  4: "4: Firm",
  5: "5: Strict",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModelProgress(status: OcrModelStatus | undefined): string {
  if (!status) return "Starting download…";
  if (status.state === "verifying") {
    return status.message ?? "Verifying SHA-256…";
  }
  if (status.overallTotal > 0) {
    const pct = Math.min(
      100,
      Math.round((status.overallReceived / status.overallTotal) * 100),
    );
    return `${formatBytes(status.overallReceived)} / ${formatBytes(status.overallTotal)} (${pct}%)`;
  }
  if (
    status.receivedBytes !== null &&
    status.totalBytes !== null &&
    status.totalBytes > 0
  ) {
    const pct = Math.min(
      100,
      Math.round((status.receivedBytes / status.totalBytes) * 100),
    );
    return `${formatBytes(status.receivedBytes)} / ${formatBytes(status.totalBytes)} (${pct}%)`;
  }
  return status.message ?? "Downloading…";
}

function modelProgressPct(status: OcrModelStatus | undefined): number | null {
  if (!status) return null;
  if (status.overallTotal > 0) {
    return Math.min(
      100,
      Math.round((status.overallReceived / status.overallTotal) * 100),
    );
  }
  if (
    status.receivedBytes !== null &&
    status.totalBytes !== null &&
    status.totalBytes > 0
  ) {
    return Math.min(
      100,
      Math.round((status.receivedBytes / status.totalBytes) * 100),
    );
  }
  return null;
}

function getUnsupportedLabel(engine: OcrEngineInfo): string {
  if (engine.id === "one_ocr") return "Windows only";
  if (engine.id === "live_text") return "macOS only";
  return "Unsupported";
}

export function OcrSettingsModal({
  open,
  services,
  overview,
  onOverviewChange,
  onClose,
}: OcrSettingsModalProps) {
  const [busyModelId, setBusyModelId] = useState<OcrModelEngineId | null>(null);
  const [modelsById, setModelsById] = useState<Record<string, OcrModelStatus>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshModels = useCallback(async () => {
    try {
      const list = await services.listPlayOcrModels();
      if (!mountedRef.current) return;
      const next: Record<string, OcrModelStatus> = {};
      for (const m of list) {
        next[m.engine] = m;
      }
      setModelsById(next);
    } catch {
      // Non-fatal in minimal mock/web setups
    }
  }, [services]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    void refreshModels();
    void services
      .getPlayOcrOverview()
      .then((fresh) => {
        if (mountedRef.current) {
          onOverviewChange(fresh);
        }
      })
      .catch(() => {});
  }, [onOverviewChange, open, refreshModels, services]);

  useEffect(() => {
    if (!open) return;
    const unsub = services.subscribePlayOcrModelProgress?.((status) => {
      if (!mountedRef.current) return;
      setModelsById((prev) => ({ ...prev, [status.engine]: status }));
    });
    return () => {
      unsub?.();
    };
  }, [open, services]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  const settings = overview?.settings ?? DEFAULT_OCR_SETTINGS;
  const engines = useMemo(() => overview?.engines ?? [], [overview?.engines]);
  const onnxStatus = modelsById["onnxruntime"];

  const watcherContext = useMemo(() => {
    const caps = capabilitiesFromOcrOverview(
      engines,
      Object.values(modelsById),
    );
    const raw = settings.autoOcrWatcher;
    const choice: WatcherChoice =
      raw === "dhash" || raw === "image_diff" || raw === "image"
        ? "image"
        : raw === "paddle_ocr" || raw === "ppocr"
          ? "ppocr"
          : raw === "meiki_ocr" || raw === "meikiocr"
            ? "meikiocr"
            : raw === "one_ocr" || raw === "oneocr"
              ? "oneocr"
              : raw === "live_text" || raw === "livetext"
                ? "livetext"
                : "auto";
    return {
      resolved: resolveWatcher(settings.activeEngine, caps, choice, "ja"),
      applies: watcherChoiceApplies(settings.activeEngine, caps, "ja"),
    };
  }, [engines, modelsById, settings.activeEngine, settings.autoOcrWatcher]);

  if (!open) return null;

  const updateSettings = async (patch: Partial<OcrSettings>) => {
    const nextSettings: OcrSettings = {
      ...settings,
      ...patch,
      perSourceCrops: patch.perSourceCrops ?? settings.perSourceCrops,
    };
    if (overview) {
      onOverviewChange({
        ...overview,
        settings: nextSettings,
      });
    }
    if (patch.groupTextRegions !== undefined) {
      void services
        .updatePlayOverlayConfig({
          groupTextRegions: nextSettings.groupTextRegions,
        })
        .catch(() => {});
    }
    setError(null);
    try {
      const saved = await services.savePlayOcrSettings(nextSettings);
      if (mountedRef.current) {
        onOverviewChange(saved);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleDownloadModel = async (
    engine: OcrEngineInfo,
    modelId: OcrModelEngineId,
  ) => {
    if (busyModelId !== null) return;
    setBusyModelId(modelId);
    setError(null);
    setNotice(null);
    try {
      const updated = await services.startPlayOcrModelDownload(modelId);
      if (!mountedRef.current) return;
      setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
      await refreshModels();
      const refreshed = await services.getPlayOcrOverview();
      if (mountedRef.current) {
        onOverviewChange(refreshed);
        if (updated.state === "ready") {
          setNotice(`${engine.name} ready`);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancell?ed/i.test(msg)) {
        setNotice("Download cancelled");
      } else {
        setError(msg);
      }
    } finally {
      if (mountedRef.current) {
        setBusyModelId(null);
      }
    }
  };

  const handlePauseModel = async (modelId: OcrModelEngineId) => {
    try {
      const updated = await services.pausePlayOcrModelDownload(modelId);
      if (mountedRef.current) {
        setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
        setNotice(`Paused ${updated.name}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleCancelModel = async (modelId: OcrModelEngineId) => {
    try {
      const updated = await services.cancelPlayOcrModelDownload(modelId);
      if (mountedRef.current) {
        setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
        setNotice("Download cancelled");
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleRemoveModel = async (
    engine: OcrEngineInfo,
    modelId: OcrModelEngineId,
  ) => {
    if (busyModelId !== null) return;
    setBusyModelId(modelId);
    setError(null);
    setNotice(null);
    try {
      const updated = await services.deletePlayOcrModel(modelId);
      if (!mountedRef.current) return;
      setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
      let refreshed = await services.getPlayOcrOverview();
      if (
        mountedRef.current &&
        refreshed.settings.activeEngine === engine.id
      ) {
        refreshed = await services.savePlayOcrSettings({
          ...refreshed.settings,
          activeEngine: "google_lens",
        });
      }
      if (mountedRef.current) {
        onOverviewChange(refreshed);
        setNotice(`Removed ${engine.name}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyModelId(null);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ocr-settings-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <ScanText className="h-4.5 w-4.5" />
            </div>
            <h2
              id="ocr-settings-modal-title"
              className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
            >
              OCR Settings
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close OCR settings"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body — 2-column layout */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div
              role="alert"
              className="mb-4 rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300"
            >
              {error}
            </div>
          )}

          {notice && !error && (
            <div
              role="status"
              className="mb-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs text-[var(--m3-on-surface-variant)]"
            >
              {notice}
            </div>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            {/* Left — OCR Engines + On-Demand ONNX Runtime */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                  OCR Engines
                </h3>
                {onnxStatus && (
                  <span
                    data-onnx-runtime-status={onnxStatus.state}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                      onnxStatus.state === "ready"
                        ? "bg-emerald-500/15 text-emerald-300"
                        : onnxStatus.state === "downloading"
                          ? "bg-sky-500/15 text-sky-300"
                          : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                    }`}
                  >
                    <Cpu className="h-3 w-3" />
                    <span>
                      ONNX Runtime:{" "}
                      {onnxStatus.state === "ready"
                        ? "Ready"
                        : onnxStatus.state === "downloading"
                          ? formatModelProgress(onnxStatus)
                          : "On-demand"}
                    </span>
                  </span>
                )}
              </div>

              <div className="space-y-2.5">
                {engines.map((engine) => {
                  const modelId = ENGINE_TO_MODEL_ID[engine.id];
                  const model = modelId ? modelsById[modelId] : undefined;
                  const isActive = settings.activeEngine === engine.id;
                  const isDownloading =
                    model?.state === "downloading" ||
                    model?.state === "verifying" ||
                    (modelId !== undefined && busyModelId === modelId);
                  const isPaused = model?.state === "paused";
                  const isReady =
                    !engine.runsLocally ||
                    engine.installed ||
                    model?.state === "ready";
                  const canUse = engine.platformSupported && isReady;
                  const pct = modelProgressPct(model);

                  return (
                    <div
                      key={engine.id}
                      data-ocr-settings-engine={engine.id}
                      className={`space-y-2 rounded-2xl border p-3.5 text-xs transition ${
                        isActive
                          ? "border-[var(--m3-primary)]/60 bg-[var(--m3-primary-container)]/15"
                          : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold text-[var(--m3-on-surface)]">
                            {engine.name}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              engine.runsLocally
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-sky-500/15 text-sky-300"
                            }`}
                          >
                            {engine.runsLocally ? "Local" : "Online"}
                          </span>
                          {!engine.platformSupported && (
                            <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                              {getUnsupportedLabel(engine)}
                            </span>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {isActive ? (
                            <span className="inline-flex h-7.5 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)]">
                              <Check className="h-3 w-3" />
                              <span>Active</span>
                            </span>
                          ) : canUse ? (
                            <button
                              type="button"
                              disabled={busyModelId !== null}
                              onClick={() =>
                                void updateSettings({ activeEngine: engine.id })
                              }
                              className="inline-flex h-7.5 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                            >
                              Use
                            </button>
                          ) : null}

                          {modelId && !isReady && !isDownloading && (
                            <button
                              type="button"
                              disabled={
                                !engine.platformSupported ||
                                busyModelId !== null
                              }
                              onClick={() =>
                                void handleDownloadModel(engine, modelId)
                              }
                              className="inline-flex h-7.5 items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                            >
                              {isPaused ? (
                                <Play className="h-3 w-3" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              <span>
                                {isPaused
                                  ? "Resume"
                                  : `Download (${engine.downloadSizeLabel})`}
                              </span>
                            </button>
                          )}

                          {modelId && isReady && (
                            <button
                              type="button"
                              disabled={busyModelId !== null}
                              onClick={() =>
                                void handleRemoveModel(engine, modelId)
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-rose-300 disabled:opacity-45 cursor-pointer"
                            >
                              {busyModelId === modelId ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>Remove</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <p className="text-[11px] leading-snug text-[var(--m3-on-surface-variant)]">
                        {engine.bestFor}
                      </p>

                      {modelId && (isDownloading || isPaused) && (
                        <div className="space-y-1.5 pt-1">
                          <div
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={pct ?? undefined}
                            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-high)]"
                          >
                            <div
                              className={`h-full rounded-full bg-[var(--m3-primary)] transition-all ${
                                pct === null ? "w-2/3 animate-pulse" : ""
                              }`}
                              style={
                                pct !== null ? { width: `${pct}%` } : undefined
                              }
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-[var(--m3-on-surface-variant)]">
                            <span>
                              {isPaused ? "Paused" : formatModelProgress(model)}
                            </span>
                            <div className="flex items-center gap-1.5 font-sans">
                              {!isPaused && (
                                <button
                                  type="button"
                                  onClick={() => void handlePauseModel(modelId)}
                                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                                >
                                  <Pause className="h-2.5 w-2.5" />
                                  <span>Pause</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void handleCancelModel(modelId)}
                                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                              >
                                <X className="h-2.5 w-2.5" />
                                <span>Cancel</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Right — Auto OCR & Text Filtering */}
            <div className="space-y-5">
              {/* Auto OCR */}
              <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 text-xs">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                  Auto OCR
                </h3>

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Watch with
                  </span>
                  <select
                    aria-label="Watch the screen with"
                    value={settings.autoOcrWatcher}
                    disabled={!watcherContext.applies}
                    onChange={(e) =>
                      void updateSettings({ autoOcrWatcher: e.target.value })
                    }
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
                  >
                    <option value="automatic">Automatic</option>
                    <option value="paddle_ocr">PaddleOCR</option>
                    <option value="meiki_ocr">MeikiOCR</option>
                    <option value="one_ocr">OneOCR (Windows)</option>
                    <option value="live_text">Apple Live Text (macOS)</option>
                    <option value="dhash">Image comparison (dHash)</option>
                  </select>
                </label>

                <p className="text-[11px] text-[var(--m3-on-surface-variant)]">
                  {watcherContext.resolved.kind === "text" &&
                  watcherContext.resolved.because === "selected"
                    ? `Active local engine (${watcherContext.resolved.engine}) watches frames for itself.`
                    : watcherContext.resolved.kind === "text"
                      ? `Watching with local ${watcherContext.resolved.engine} before sending settled frames to ${settings.activeEngine}.`
                      : "No local watcher installed; falling back to perceptual image comparison."}
                </p>

                <label className="flex cursor-pointer items-center justify-between gap-2 pt-0.5">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Adaptive polling
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.adaptivePolling}
                    onChange={(e) =>
                      void updateSettings({ adaptivePolling: e.target.checked })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>

                <div className="grid grid-cols-2 gap-3 pt-1">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Settle after
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={6}
                      value={settings.settleReadings}
                      onChange={(e) =>
                        void updateSettings({
                          settleReadings: Math.max(
                            1,
                            Math.min(6, Number(e.target.value) || 2),
                          ),
                        })
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Base poll (ms)
                    </span>
                    <input
                      type="number"
                      min={100}
                      max={3000}
                      step={50}
                      value={settings.basePollMs}
                      onChange={(e) =>
                        void updateSettings({
                          basePollMs: Math.max(
                            100,
                            Math.min(3000, Number(e.target.value) || 500),
                          ),
                        })
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Max wait (ms)
                    </span>
                    <input
                      type="number"
                      min={500}
                      max={15000}
                      step={250}
                      value={settings.maxWaitMs}
                      onChange={(e) =>
                        void updateSettings({
                          maxWaitMs: Math.max(
                            500,
                            Math.min(15000, Number(e.target.value) || 4000),
                          ),
                        })
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Min spacing (ms)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={10000}
                      step={100}
                      value={settings.minIntervalMs}
                      onChange={(e) =>
                        void updateSettings({
                          minIntervalMs: Math.max(
                            0,
                            Math.min(10000, Number(e.target.value) || 1200),
                          ),
                        })
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)]"
                    />
                  </label>
                </div>
              </section>

              {/* Text & Furigana Processing */}
              <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 text-xs">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                  Text Filtering &amp; Layout
                </h3>

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Filter furigana (ruby)
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.filterFurigana}
                    onChange={(e) =>
                      void updateSettings({ filterFurigana: e.target.checked })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>

                {settings.filterFurigana && (
                  <label className="block space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Furigana filter strength
                      </span>
                      <span className="font-semibold text-[var(--m3-on-surface)]">
                        {FURIGANA_STRENGTH_LABELS[settings.furiganaStrength] ??
                          `${settings.furiganaStrength}`}
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Furigana filter strength"
                      min={1}
                      max={5}
                      step={1}
                      value={settings.furiganaStrength}
                      onChange={(e) =>
                        void updateSettings({
                          furiganaStrength: Number(e.target.value) || 3,
                        })
                      }
                      className="w-full accent-[var(--m3-primary)] cursor-pointer"
                    />
                  </label>
                )}

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Group text into regions
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.groupTextRegions}
                    onChange={(e) =>
                      void updateSettings({
                        groupTextRegions: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Binarize high-contrast capture
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.binarize}
                    onChange={(e) =>
                      void updateSettings({ binarize: e.target.checked })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>
              </section>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
