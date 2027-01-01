import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  Loader2,
  Pause,
  Play,
  Settings,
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
} from "../services/types";
import {
  capabilitiesFromOcrOverview,
  resolveWatcher,
  type WatcherChoice,
} from "./ocr/watcher";

export interface OcrModelMenuProps {
  services: AppServices;
  overview: OcrOverviewSnapshot | null;
  onOverviewChange: (next: OcrOverviewSnapshot) => void;
  onOpenSettings: () => void;
  onError?: (message: string | null) => void;
}

const ENGINE_TO_MODEL_ID: Partial<Record<OcrEngineId, OcrModelEngineId>> = {
  paddle_ocr: "ppocr",
  meiki_ocr: "meikiocr",
  manga_ocr: "mangaocr",
  vocr6: "vocr",
  screen_ai: "screenai",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModelProgress(status: OcrModelStatus): string {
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
  if (status.receivedBytes !== null && status.totalBytes !== null && status.totalBytes > 0) {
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
  if (status.receivedBytes !== null && status.totalBytes !== null && status.totalBytes > 0) {
    return Math.min(
      100,
      Math.round((status.receivedBytes / status.totalBytes) * 100),
    );
  }
  return null;
}

function getPlatformUnsupportedLabel(engine: OcrEngineInfo): string {
  if (engine.id === "one_ocr") return "Windows only";
  if (engine.id === "live_text") return "macOS only";
  return "Unsupported";
}

function getEngineStatusBadge(
  engine: OcrEngineInfo,
  model: OcrModelStatus | undefined,
): {
  label: string;
  tone: "online" | "installed" | "download" | "downloading" | "paused" | "failed" | "unsupported";
} {
  if (!engine.platformSupported) {
    return { label: getPlatformUnsupportedLabel(engine), tone: "unsupported" };
  }
  if (!engine.runsLocally) {
    return { label: "Online", tone: "online" };
  }
  if (model) {
    if (model.state === "downloading" || model.state === "verifying") {
      const pct = modelProgressPct(model);
      return {
        label: pct !== null ? `${pct}%` : "Downloading…",
        tone: "downloading",
      };
    }
    if (model.state === "paused") {
      return { label: "Paused", tone: "paused" };
    }
    if (model.state === "failed") {
      return { label: "Retry", tone: "failed" };
    }
    if (model.state === "ready") {
      return { label: "Downloaded", tone: "installed" };
    }
  }
  if (engine.installed) {
    return { label: "Downloaded", tone: "installed" };
  }
  return {
    label: `Download (${engine.downloadSizeLabel})`,
    tone: "download",
  };
}

export function OcrModelMenu({
  services,
  overview,
  onOverviewChange,
  onOpenSettings,
  onError,
}: OcrModelMenuProps) {
  const [open, setOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<OcrEngineId | null>(null);
  const [busyModelId, setBusyModelId] = useState<OcrModelEngineId | null>(null);
  const [modelsById, setModelsById] = useState<Record<string, OcrModelStatus>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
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
    void refreshModels();
  }, [open, refreshModels]);

  useEffect(() => {
    const unsub = services.subscribePlayOcrModelProgress?.((status) => {
      if (!mountedRef.current) return;
      setModelsById((prev) => ({
        ...prev,
        [status.engine]: status,
      }));
    });
    return () => {
      unsub?.();
    };
  }, [services]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const activeEngineId: OcrEngineId =
    overview?.settings.activeEngine ?? "google_lens";
  const activeEngineInfo =
    overview?.engines.find((e) => e.id === activeEngineId) ?? null;
  const activeLabel = activeEngineInfo?.name ?? "Google Lens";
  const activeModeBadge =
    activeEngineInfo === null
      ? "Online"
      : activeEngineInfo.runsLocally
        ? "Local"
        : "Online";

  const onnxRuntimeStatus = modelsById["onnxruntime"];

  const resolvedWatcher = useMemo(() => {
    if (!overview) return null;
    const caps = capabilitiesFromOcrOverview(
      overview.engines,
      Object.values(modelsById),
    );
    const rawChoice = overview.settings.autoOcrWatcher;
    const choice: WatcherChoice =
      rawChoice === "image_diff" || rawChoice === "image"
        ? "image"
        : rawChoice === "ppocr" ||
            rawChoice === "meikiocr" ||
            rawChoice === "oneocr" ||
            rawChoice === "livetext"
          ? rawChoice
          : "auto";
    return resolveWatcher(overview.settings.activeEngine, caps, choice, "ja");
  }, [modelsById, overview]);

  const handleSelectEngine = async (engine: OcrEngineInfo) => {
    if (!engine.platformSupported || switchingId || busyModelId) {
      return;
    }
    if (!overview) return;

    onError?.(null);
    setNotice(null);

    const modelId = ENGINE_TO_MODEL_ID[engine.id];
    const modelStatus = modelId ? modelsById[modelId] : undefined;
    const isReady =
      !engine.runsLocally ||
      engine.installed ||
      modelStatus?.state === "ready";

    if (isReady) {
      if (engine.id === overview.settings.activeEngine) {
        setOpen(false);
        return;
      }
      setSwitchingId(engine.id);
      try {
        const next = await services.savePlayOcrSettings({
          ...overview.settings,
          activeEngine: engine.id,
        });
        if (mountedRef.current) {
          onOverviewChange(next);
          setOpen(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          onError?.(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setSwitchingId(null);
        }
      }
      return;
    }

    if (!modelId) return;

    setBusyModelId(modelId);
    try {
      const updated = await services.startPlayOcrModelDownload(modelId);
      if (!mountedRef.current) return;
      setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
      await refreshModels();
      if (!mountedRef.current) return;
      const refreshed = await services.getPlayOcrOverview();
      if (!mountedRef.current) return;
      if (updated.state === "ready") {
        const selected = await services.savePlayOcrSettings({
          ...refreshed.settings,
          activeEngine: engine.id,
        });
        if (mountedRef.current) {
          onOverviewChange(selected);
          setOpen(false);
        }
      } else {
        onOverviewChange(refreshed);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancell?ed/i.test(msg)) {
        setNotice("Download cancelled");
      } else {
        onError?.(msg);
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
        onError?.(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleCancelModel = async (modelId: OcrModelEngineId) => {
    try {
      const updated = await services.cancelPlayOcrModelDownload(modelId);
      if (mountedRef.current) {
        setModelsById((prev) => ({ ...prev, [updated.engine]: updated }));
        setNotice(`Cancelled ${updated.name}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        onError?.(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleDeleteModel = async (
    engine: OcrEngineInfo,
    modelId: OcrModelEngineId,
  ) => {
    if (busyModelId) return;
    setBusyModelId(modelId);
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
        onError?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyModelId(null);
      }
    }
  };

  const engines = overview?.engines ?? [];

  return (
    <div ref={containerRef} className="relative text-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label="OCR model"
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 w-full items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-left transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
      >
        <span className="truncate font-semibold text-[var(--m3-on-surface)]">
          {activeLabel}
        </span>
        <span className="shrink-0 rounded-full bg-[var(--m3-surface-high)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
          {activeModeBadge}
        </span>
        <span className="flex-1" />
        {open ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
        )}
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="OCR models"
          className="absolute left-0 right-0 z-40 mt-1.5 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-xl"
        >
          {/* On-demand ONNX Runtime status strip */}
          {onnxRuntimeStatus && (
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)]/70 px-3 py-1.5 text-[10px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface-variant)]">
                <Cpu className="h-3 w-3 text-[var(--m3-primary)]" />
                <span>ONNX Runtime</span>
              </span>
              <span
                data-onnx-state={onnxRuntimeStatus.state}
                className={`rounded-full px-2 py-0.5 font-medium ${
                  onnxRuntimeStatus.state === "ready"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : onnxRuntimeStatus.state === "downloading"
                      ? "bg-sky-500/15 text-sky-300"
                      : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                }`}
              >
                {onnxRuntimeStatus.state === "ready"
                  ? "Ready"
                  : onnxRuntimeStatus.state === "downloading"
                    ? formatModelProgress(onnxRuntimeStatus)
                    : "Auto-downloaded on demand"}
              </span>
            </div>
          )}

          {notice && (
            <div className="border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-1.5 text-[11px] text-[var(--m3-on-surface-variant)]">
              {notice}
            </div>
          )}

          <div className="max-h-80 divide-y divide-[var(--border-subtle)]/60 overflow-y-auto py-1">
            {engines.map((engine) => {
              const modelId = ENGINE_TO_MODEL_ID[engine.id];
              const model = modelId ? modelsById[modelId] : undefined;
              const isSelected = engine.id === activeEngineId;
              const isDownloading =
                model?.state === "downloading" ||
                model?.state === "verifying" ||
                (modelId !== undefined && busyModelId === modelId);
              const isPaused = model?.state === "paused";
              const isSwitching = switchingId === engine.id;
              const badge = getEngineStatusBadge(engine, model);
              const pct = modelProgressPct(model);
              const isDeletable =
                modelId !== undefined &&
                (model?.state === "ready" || engine.installed) &&
                !isDownloading;

              return (
                <div key={engine.id} className="px-2 py-1">
                  <div className="flex items-start gap-1">
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={
                        !engine.platformSupported ||
                        isDownloading ||
                        Boolean(switchingId)
                      }
                      onClick={() => void handleSelectEngine(engine)}
                      className={`flex min-w-0 flex-1 items-start gap-2 rounded-xl px-2 py-1.5 text-left transition ${
                        !engine.platformSupported
                          ? "cursor-not-allowed opacity-55"
                          : isSelected
                            ? "bg-[var(--m3-primary-container)]/35 cursor-pointer"
                            : "hover:bg-[var(--m3-surface-low)] cursor-pointer"
                      }`}
                    >
                      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                        {isDownloading || isSwitching ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--m3-primary)]" />
                        ) : isSelected ? (
                          <Check className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                        ) : badge.tone === "download" || badge.tone === "failed" ? (
                          <Download className="h-3 w-3 text-[var(--m3-on-surface-variant)]" />
                        ) : isPaused ? (
                          <Play className="h-3 w-3 text-amber-300" />
                        ) : null}
                      </span>

                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate font-semibold text-[var(--m3-on-surface)]">
                            {engine.name}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                              badge.tone === "installed"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : badge.tone === "online"
                                  ? "bg-sky-500/15 text-sky-300"
                                  : badge.tone === "downloading"
                                    ? "bg-sky-500/20 text-sky-300"
                                    : badge.tone === "paused"
                                      ? "bg-amber-500/15 text-amber-300"
                                      : badge.tone === "failed"
                                        ? "bg-rose-500/15 text-rose-300"
                                        : badge.tone === "unsupported"
                                          ? "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                                          : "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                            }`}
                          >
                            {badge.label}
                          </span>
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-[var(--m3-on-surface-variant)]">
                          {engine.bestFor}
                        </span>
                      </span>
                    </button>

                    {isDeletable && modelId && (
                      <button
                        type="button"
                        aria-label={`Delete ${engine.name} model`}
                        title={`Delete ${engine.name} model`}
                        onClick={() => void handleDeleteModel(engine, modelId)}
                        className="mt-1.5 rounded-lg p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-rose-500/15 hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Active or paused download progress bar + Pause/Resume/Cancel */}
                  {modelId && model && (isDownloading || isPaused) && (
                    <div className="mt-1.5 space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 py-2">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate font-medium text-[var(--m3-on-surface)]">
                          {isPaused ? "Paused" : formatModelProgress(model)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {isPaused ? (
                            <button
                              type="button"
                              onClick={() => void handleSelectEngine(engine)}
                              className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary)] hover:opacity-90 cursor-pointer"
                            >
                              <Play className="h-2.5 w-2.5" />
                              <span>Resume</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handlePauseModel(modelId)}
                              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                            >
                              <Pause className="h-2.5 w-2.5" />
                              <span>Pause</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCancelModel(modelId)}
                            className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                          >
                            <X className="h-2.5 w-2.5" />
                            <span>Cancel</span>
                          </button>
                        </div>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-high)]">
                        <div
                          className="h-full rounded-full bg-[var(--m3-primary)] transition-all"
                          style={{ width: `${pct ?? 20}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)]/50 px-3 py-1.5">
            {resolvedWatcher && (
              <span className="truncate text-[10px] text-[var(--m3-on-surface-variant)]">
                Watcher:{" "}
                <span className="font-medium text-[var(--m3-on-surface)]">
                  {resolvedWatcher.kind === "image"
                    ? "Image diff"
                    : resolvedWatcher.engine}
                </span>
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenSettings();
              }}
              className="ml-auto flex items-center gap-1.5 rounded-xl px-2 py-1 text-left text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
              <span>OCR settings…</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
