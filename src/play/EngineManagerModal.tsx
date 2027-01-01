import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Loader2,
  RotateCcw,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type {
  AppServices,
  EngineDownloadProgressEvent,
  EnginePackageId,
  EnginePackageStatus,
  HookEnginesOverview,
} from "../services/types";

export interface EngineManagerModalProps {
  open: boolean;
  services: AppServices;
  onClose: () => void;
  onChanged?: () => void;
}

const OCR_PACKAGE_IDS = new Set<EnginePackageId>([
  "ocr_vocr6",
  "ocr_meiki",
  "ocr_paddle",
]);

function describePackageRole(id: EnginePackageId): string {
  switch (id) {
    case "luna_hook":
      return "LunaHook DLL injector for Windows VNs under Wine, Proton, and Windows.";
    case "textractor":
      return "Textractor DLL injector fallback for Windows VNs under Wine, Proton, and Windows.";
    case "agent_scripts":
      return "Community Frida hook script repository (0xDC00/scripts) for PC VNs and emulators.";
    case "frida_native":
      return "Frida runtime for native Linux games and emulators (Ryujinx, Yuzu, Vita3K, RPCS3, PCSX2).";
    case "frida_wine":
      return "Frida Windows runtime for Wine/Proton titles requiring Agent scripts.";
    case "ocr_paddle":
    case "ocr_vocr6":
    case "ocr_meiki":
      return "";
  }
}

function getInstallButtonLabel(pkg: EnginePackageStatus): string {
  if (!pkg.installed) return "Download";
  if (pkg.id === "agent_scripts") return "Update Scripts";
  if (pkg.source === "builtin") return "Check Update";
  return "Reinstall Update";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatProgressStatus(ev: EngineDownloadProgressEvent | null): string {
  if (!ev) return "Starting download…";
  if (ev.phase === "extracting") {
    return ev.message ?? "Extracting…";
  }
  if (ev.phase === "completed") {
    return ev.message ?? "Finalizing…";
  }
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

export function EngineManagerModal({
  open,
  services,
  onClose,
  onChanged,
}: EngineManagerModalProps) {
  const [overview, setOverview] = useState<HookEnginesOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyPkgId, setBusyPkgId] = useState<EnginePackageId | null>(null);
  const [progress, setProgress] = useState<EngineDownloadProgressEvent | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!mountedRef.current) return;
    setLoading(true);
    setError(null);
    try {
      const next = await services.getPlayEnginesOverview();
      if (mountedRef.current) {
        setOverview(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [services]);

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    void loadOverview();
  }, [open, loadOverview]);

  useEffect(() => {
    if (!open) {
      setProgress(null);
      return;
    }
    const unsub = services.subscribePlayEngineProgress?.((ev) => {
      if (mountedRef.current) {
        setProgress(ev);
      }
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
  }, [open, onClose]);

  if (!open) return null;

  const blocked = Boolean(overview?.activeSessionBlocksUpdates);

  const handleInstall = async (pkg: EnginePackageStatus) => {
    if (blocked || busyPkgId !== null) return;
    setBusyPkgId(pkg.id);
    setProgress(null);
    setError(null);
    setNotice(null);
    try {
      await services.installPlayEngine(pkg.id);
      if (!mountedRef.current) return;
      await loadOverview();
      if (!mountedRef.current) return;
      onChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancell?ed/i.test(msg)) {
        setError(null);
        setNotice("Download cancelled");
      } else {
        setError(msg);
      }
    } finally {
      if (mountedRef.current) {
        setBusyPkgId(null);
        setProgress(null);
      }
    }
  };

  const handleCancel = async () => {
    try {
      await services.cancelPlayEngineInstall();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleUninstall = async (pkg: EnginePackageStatus) => {
    if (blocked || busyPkgId !== null) return;
    setBusyPkgId(pkg.id);
    setError(null);
    setNotice(null);
    try {
      await services.uninstallPlayEngine(pkg.id);
      if (!mountedRef.current) return;
      await loadOverview();
      if (!mountedRef.current) return;
      onChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setBusyPkgId(null);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="engine-manager-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Cpu className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="engine-manager-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                Hook Engine Manager
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                LunaHook and Frida Agent ship built-in; refresh community scripts
                or manage texthook runtimes.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close hook engines modal"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {blocked && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <div className="font-semibold">
                  Active hook session blocks engine updates
                </div>
                <p className="mt-0.5 text-[11px] opacity-90">
                  Stop the running hook session in Hook Workbench before
                  installing, updating, or uninstalling engine packages.
                </p>
              </div>
            </div>
          )}

          {overview && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
                <span className="font-mono font-medium text-[var(--m3-on-surface)]">
                  kimochi-hookd-x64.exe
                </span>
                {overview.helperPath && (
                  <span
                    title={overview.helperPath}
                    className="truncate text-[11px] text-[var(--m3-on-surface-variant)]"
                  >
                    {overview.helperPath}
                  </span>
                )}
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  overview.helperAvailable
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                }`}
              >
                {overview.helperAvailable ? (
                  <>
                    <CheckCircle2 className="h-3 w-3" />
                    <span>Available</span>
                  </>
                ) : (
                  <span>Missing / Unavailable</span>
                )}
              </span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300"
            >
              {error}
            </div>
          )}

          {notice && !error && (
            <div
              role="status"
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs text-[var(--m3-on-surface-variant)]"
            >
              {notice}
            </div>
          )}

          {loading && !overview ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--m3-on-surface-variant)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading hook engine status…</span>
            </div>
          ) : (
            <div className="space-y-2.5">
              {(overview?.packages ?? [])
                .filter((pkg) => !OCR_PACKAGE_IDS.has(pkg.id))
                .map((pkg) => {
                const isBusy = busyPkgId === pkg.id;
                const anyBusy = busyPkgId !== null;
                const canResetOrUninstall =
                  pkg.source === "user_override" ||
                  (pkg.installed && !pkg.bundledAvailable);
                const isResetToBuiltin =
                  pkg.source === "user_override" && pkg.bundledAvailable;
                const pkgProgress =
                  isBusy && progress && progress.packageId === pkg.id
                    ? progress
                    : null;
                const progressPct =
                  pkgProgress &&
                  pkgProgress.totalBytes !== null &&
                  pkgProgress.totalBytes > 0
                    ? Math.min(
                        100,
                        Math.round(
                          (pkgProgress.downloadedBytes /
                            pkgProgress.totalBytes) *
                            100,
                        ),
                      )
                    : null;

                return (
                  <div
                    key={pkg.id}
                    data-engine-package={pkg.id}
                    className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 sm:flex-row sm:items-center"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--m3-on-surface)]">
                          {pkg.name}
                        </span>
                        <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--m3-on-surface-variant)]">
                          {pkg.license}
                        </span>
                        {pkg.source === "builtin" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />
                            <span>Built-in</span>
                          </span>
                        ) : pkg.source === "user_override" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)]">
                            <CheckCircle2 className="h-3 w-3" />
                            <span>Updated override</span>
                          </span>
                        ) : (
                          <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                            Not installed
                          </span>
                        )}
                        {pkg.hasRollback && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface)]">
                            <RotateCcw className="h-2.5 w-2.5" />
                            <span>Rollback ready</span>
                          </span>
                        )}
                      </div>

                      <p className="text-xs text-[var(--m3-on-surface-variant)]">
                        {describePackageRole(pkg.id)}
                      </p>

                      <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums text-[var(--m3-on-surface-variant)]">
                        <span>
                          Pinned:{" "}
                          <strong className="text-[var(--m3-on-surface)]">
                            {pkg.pinnedVersion}
                          </strong>
                        </span>
                        {pkg.installed && (
                          <>
                            <span>
                              Installed:{" "}
                              <strong className="text-[var(--m3-on-surface)]">
                                {pkg.version ?? pkg.pinnedVersion}
                              </strong>
                            </span>
                            <span>{pkg.fileCount} files</span>
                          </>
                        )}
                      </div>

                      {isBusy && (
                        <div className="mt-2 space-y-1">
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
                          <div className="text-[11px] font-mono tabular-nums text-[var(--m3-on-surface-variant)]">
                            {formatProgressStatus(pkgProgress)}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={blocked || anyBusy}
                        onClick={() => void handleInstall(pkg)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        <span>{getInstallButtonLabel(pkg)}</span>
                      </button>

                      {isBusy ? (
                        <button
                          type="button"
                          onClick={() => void handleCancel()}
                          className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>Cancel</span>
                        </button>
                      ) : (
                        canResetOrUninstall && (
                          <button
                            type="button"
                            disabled={blocked || anyBusy}
                            onClick={() => void handleUninstall(pkg)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                          >
                            {isResetToBuiltin ? (
                              <RotateCcw className="h-3.5 w-3.5" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {isResetToBuiltin
                                ? "Reset to Built-in"
                                : "Uninstall"}
                            </span>
                          </button>
                        )
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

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
