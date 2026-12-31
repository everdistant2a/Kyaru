import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  Settings,
  X,
} from "lucide-react";
import type {
  AppServices,
  EngineDownloadProgressEvent,
  EnginePackageId,
  OcrEngineId,
  OcrEngineInfo,
  OcrOverviewSnapshot,
} from "../services/types";

export interface OcrModelMenuProps {
  services: AppServices;
  overview: OcrOverviewSnapshot | null;
  onOverviewChange: (next: OcrOverviewSnapshot) => void;
  onOpenSettings: () => void;
  onError?: (message: string | null) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDownloadProgress(
  ev: EngineDownloadProgressEvent | null,
): string {
  if (!ev) return "Starting download…";
  if (ev.phase === "extracting") return ev.message ?? "Extracting…";
  if (ev.phase === "completed") return ev.message ?? "Finalizing…";
  if (ev.totalBytes !== null && ev.totalBytes > 0) {
    const pct = Math.min(
      100,
      Math.round((ev.downloadedBytes / ev.totalBytes) * 100),
    );
    return `${formatBytes(ev.downloadedBytes)} / ${formatBytes(ev.totalBytes)} (${pct}%)`;
  }
  if (ev.downloadedBytes > 0) {
    return `${formatBytes(ev.downloadedBytes)} downloaded…`;
  }
  return ev.message ?? "Downloading…";
}

function getEngineStatusBadge(engine: OcrEngineInfo): {
  label: string;
  tone: "online" | "installed" | "download" | "unsupported";
} {
  if (!engine.platformSupported) {
    return { label: "Windows only", tone: "unsupported" };
  }
  if (!engine.runsLocally) {
    return { label: "Online", tone: "online" };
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
  const [downloadingEngineId, setDownloadingEngineId] =
    useState<OcrEngineId | null>(null);
  const [downloadingPkgId, setDownloadingPkgId] =
    useState<EnginePackageId | null>(null);
  const [progress, setProgress] =
    useState<EngineDownloadProgressEvent | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  useEffect(() => {
    if (!downloadingPkgId) {
      setProgress(null);
      return;
    }
    const unsub = services.subscribePlayEngineProgress?.((ev) => {
      if (mountedRef.current && ev.packageId === downloadingPkgId) {
        setProgress(ev);
      }
    });
    return () => {
      unsub?.();
    };
  }, [downloadingPkgId, services]);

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

  const handleSelectEngine = async (engine: OcrEngineInfo) => {
    if (!engine.platformSupported || switchingId || downloadingEngineId) {
      return;
    }
    if (!overview) return;

    onError?.(null);
    setNotice(null);

    if (engine.installed || !engine.runsLocally) {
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

    if (!engine.packageId) return;

    setDownloadingEngineId(engine.id);
    setDownloadingPkgId(engine.packageId);
    setProgress(null);
    try {
      await services.installPlayEngine(engine.packageId);
      if (!mountedRef.current) return;
      const refreshed = await services.getPlayOcrOverview();
      if (!mountedRef.current) return;
      const selected = await services.savePlayOcrSettings({
        ...refreshed.settings,
        activeEngine: engine.id,
      });
      if (!mountedRef.current) return;
      onOverviewChange(selected);
      setOpen(false);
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
        setDownloadingEngineId(null);
        setDownloadingPkgId(null);
        setProgress(null);
      }
    }
  };

  const handleCancelDownload = async () => {
    try {
      await services.cancelPlayEngineInstall();
    } catch (err) {
      if (mountedRef.current) {
        onError?.(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const progressPct =
    progress && progress.totalBytes !== null && progress.totalBytes > 0
      ? Math.min(
          100,
          Math.round((progress.downloadedBytes / progress.totalBytes) * 100),
        )
      : null;

  return (
    <div ref={containerRef} className="relative space-y-1 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-[var(--m3-on-surface-variant)]">
          OCR model
        </span>
      </div>

      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="OCR model"
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 w-full items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-left transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-[var(--m3-on-surface)]">
            {activeLabel}
          </span>
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              activeModeBadge === "Online"
                ? "bg-sky-500/15 text-sky-300"
                : "bg-emerald-500/15 text-emerald-300"
            }`}
          >
            {activeModeBadge}
          </span>
        </div>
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
          className="absolute left-0 right-0 z-30 mt-1 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-xl"
        >
          <div className="max-h-80 space-y-1 overflow-y-auto p-1.5">
            {notice && (
              <div className="rounded-xl bg-[var(--m3-surface-low)] px-2.5 py-1.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                {notice}
              </div>
            )}

            {(overview?.engines ?? []).map((engine) => {
              const isSelected = activeEngineId === engine.id;
              const isDownloading = downloadingEngineId === engine.id;
              const isSwitching = switchingId === engine.id;
              const badge = getEngineStatusBadge(engine);
              const disabled =
                !engine.platformSupported ||
                (downloadingEngineId !== null && !isDownloading) ||
                switchingId !== null;

              return (
                <div
                  key={engine.id}
                  data-ocr-engine-option={engine.id}
                  className={`rounded-xl transition ${
                    isSelected
                      ? "bg-[var(--m3-primary-container)]/35"
                      : "hover:bg-[var(--m3-surface-high)]/60"
                  }`}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={disabled || isDownloading}
                    onClick={() => void handleSelectEngine(engine)}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--m3-on-surface)]">
                          {engine.name}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            badge.tone === "online"
                              ? "bg-sky-500/15 text-sky-300"
                              : badge.tone === "installed"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : badge.tone === "download"
                                  ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                                  : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                          }`}
                        >
                          {badge.tone === "download" && (
                            <Download className="h-2.5 w-2.5" />
                          )}
                          <span>{badge.label}</span>
                        </span>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {isSwitching || isDownloading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--m3-primary)]" />
                      ) : isSelected ? (
                        <Check className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                      ) : null}
                    </div>
                  </button>

                  {isDownloading && (
                    <div className="space-y-1.5 px-2.5 pb-2.5">
                      <div
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={progressPct ?? undefined}
                        className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-high)]"
                      >
                        <div
                          className={`h-full rounded-full bg-[var(--m3-primary)] transition-all ${
                            progressPct === null ? "w-2/3 animate-pulse" : ""
                          }`}
                          style={
                            progressPct !== null
                              ? { width: `${progressPct}%` }
                              : undefined
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-[var(--m3-on-surface-variant)]">
                        <span className="truncate">
                          {formatDownloadProgress(progress)}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCancelDownload();
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 py-0.5 font-sans text-[10px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                        >
                          <X className="h-2.5 w-2.5" />
                          <span>Cancel</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenSettings();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>OCR settings…</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
