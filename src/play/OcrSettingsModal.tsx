import { useEffect, useRef, useState } from "react";
import {
  Check,
  Download,
  Loader2,
  ScanText,
  Trash2,
  X,
} from "lucide-react";
import type {
  AppServices,
  EngineDownloadProgressEvent,
  EnginePackageId,
  OcrEngineId,
  OcrEngineInfo,
  OcrOverviewSnapshot,
  OcrSettings,
} from "../services/types";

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

export function OcrSettingsModal({
  open,
  services,
  overview,
  onOverviewChange,
  onClose,
}: OcrSettingsModalProps) {
  const [busyEngineId, setBusyEngineId] = useState<OcrEngineId | null>(null);
  const [downloadingPkgId, setDownloadingPkgId] =
    useState<EnginePackageId | null>(null);
  const [progress, setProgress] =
    useState<EngineDownloadProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    void services
      .getPlayOcrOverview()
      .then((fresh) => {
        if (mountedRef.current) {
          onOverviewChange(fresh);
        }
      })
      .catch(() => {});
  }, [onOverviewChange, open, services]);

  useEffect(() => {
    if (!open || !downloadingPkgId) {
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
  }, [downloadingPkgId, open, services]);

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

  if (!open) return null;

  const settings = overview?.settings ?? DEFAULT_OCR_SETTINGS;
  const engines = overview?.engines ?? [];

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

  const handleInstallEngine = async (engine: OcrEngineInfo) => {
    if (!engine.packageId || busyEngineId !== null) return;
    setBusyEngineId(engine.id);
    setDownloadingPkgId(engine.packageId);
    setProgress(null);
    setError(null);
    setNotice(null);
    try {
      await services.installPlayEngine(engine.packageId);
      if (!mountedRef.current) return;
      const refreshed = await services.getPlayOcrOverview();
      if (mountedRef.current) {
        onOverviewChange(refreshed);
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
        setBusyEngineId(null);
        setDownloadingPkgId(null);
        setProgress(null);
      }
    }
  };

  const handleRemoveEngine = async (engine: OcrEngineInfo) => {
    if (!engine.packageId || busyEngineId !== null) return;
    setBusyEngineId(engine.id);
    setError(null);
    setNotice(null);
    try {
      await services.uninstallPlayEngine(engine.packageId);
      if (!mountedRef.current) return;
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
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyEngineId(null);
      }
    }
  };

  const handleCancelDownload = async () => {
    try {
      await services.cancelPlayEngineInstall();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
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
            {/* Left / Top — OCR Engines */}
            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                OCR Engines
              </h3>

              <div className="space-y-2.5">
                {engines.map((engine) => {
                  const isActive = settings.activeEngine === engine.id;
                  const isBusy = busyEngineId === engine.id;
                  const isDownloading =
                    isBusy && downloadingPkgId === engine.packageId;
                  const canUse =
                    engine.platformSupported &&
                    (engine.installed || !engine.runsLocally);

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
                              Windows only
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
                              disabled={busyEngineId !== null}
                              onClick={() =>
                                void updateSettings({ activeEngine: engine.id })
                              }
                              className="inline-flex h-7.5 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                            >
                              Use
                            </button>
                          ) : null}

                          {engine.packageId && !engine.installed && (
                            <button
                              type="button"
                              disabled={
                                !engine.platformSupported ||
                                busyEngineId !== null
                              }
                              onClick={() => void handleInstallEngine(engine)}
                              className="inline-flex h-7.5 items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                            >
                              {isDownloading ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              <span>Download ({engine.downloadSizeLabel})</span>
                            </button>
                          )}

                          {engine.packageId && engine.installed && (
                            <button
                              type="button"
                              disabled={busyEngineId !== null}
                              onClick={() => void handleRemoveEngine(engine)}
                              className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-rose-300 disabled:opacity-45 cursor-pointer"
                            >
                              {isBusy && !isDownloading ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>Remove</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {isDownloading && (
                        <div className="space-y-1.5 pt-1">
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
                            <span>{formatDownloadProgress(progress)}</span>
                            <button
                              type="button"
                              onClick={() => void handleCancelDownload()}
                              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-0.5 font-sans text-[10px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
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
            </section>

            {/* Right / Bottom — Auto OCR & Text Filtering */}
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
                    onChange={(e) =>
                      void updateSettings({ autoOcrWatcher: e.target.value })
                    }
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  >
                    <option value="automatic">Automatic</option>
                    <option value="paddle_ocr">PaddleOCR</option>
                    <option value="meiki_ocr">MeikiOCR</option>
                    <option value="dhash">dHash</option>
                  </select>
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 pt-0.5">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Adaptive polling
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Adaptive polling"
                    checked={settings.adaptivePolling}
                    onChange={(e) =>
                      void updateSettings({
                        adaptivePolling: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Settle after
                    </span>
                    <select
                      aria-label="Settle after"
                      value={String(settings.settleReadings)}
                      onChange={(e) =>
                        void updateSettings({
                          settleReadings: Number(e.target.value),
                        })
                      }
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    >
                      <option value="2">2 readings</option>
                      <option value="3">3 readings</option>
                      <option value="4">4 readings</option>
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Max wait
                    </span>
                    <select
                      aria-label="Give up waiting after"
                      value={String(settings.maxWaitMs)}
                      onChange={(e) =>
                        void updateSettings({
                          maxWaitMs: Number(e.target.value),
                        })
                      }
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    >
                      <option value="2000">2s</option>
                      <option value="4000">4s</option>
                      <option value="8000">8s</option>
                    </select>
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Min interval
                  </span>
                  <select
                    aria-label="Min time between requests"
                    value={String(settings.minIntervalMs)}
                    onChange={(e) =>
                      void updateSettings({
                        minIntervalMs: Number(e.target.value),
                      })
                    }
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  >
                    <option value="0">0 ms</option>
                    <option value="600">600 ms</option>
                    <option value="1200">1200 ms</option>
                    <option value="2000">2000 ms</option>
                    <option value="3000">3000 ms</option>
                  </select>
                </label>

                <label className="block space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--m3-on-surface)]">
                      Poll interval
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--m3-on-surface-variant)]">
                      {settings.basePollMs} ms
                    </span>
                  </div>
                  <input
                    type="range"
                    aria-label="Base poll interval"
                    min={250}
                    max={5000}
                    step={50}
                    value={settings.basePollMs}
                    onChange={(e) =>
                      void updateSettings({
                        basePollMs: Number(e.target.value),
                      })
                    }
                    className="w-full accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>
              </section>

              {/* Text filtering */}
              <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 text-xs">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                  Text filtering
                </h3>

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Filter furigana
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Filter out furigana and small text"
                    checked={settings.filterFurigana}
                    onChange={(e) =>
                      void updateSettings({
                        filterFurigana: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Strength
                  </span>
                  <select
                    aria-label="Furigana filter strength"
                    disabled={!settings.filterFurigana}
                    value={String(settings.furiganaStrength)}
                    onChange={(e) =>
                      void updateSettings({
                        furiganaStrength: Number(e.target.value),
                      })
                    }
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-50"
                  >
                    {[1, 2, 3, 4, 5].map((step) => (
                      <option key={step} value={String(step)}>
                        {FURIGANA_STRENGTH_LABELS[step]}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Group text regions
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Group text into regions"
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
                    Binarize
                  </span>
                  <input
                    type="checkbox"
                    aria-label="Binarize"
                    checked={settings.binarize}
                    onChange={(e) =>
                      void updateSettings({
                        binarize: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                  />
                </label>
              </section>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
