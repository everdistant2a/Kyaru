import { useCallback, useEffect, useState } from "react";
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

function describePackageRole(id: EnginePackageId): string {
  switch (id) {
    case "luna_hook":
      return "Textractor/LunaHook DLL injector for Windows VNs under Wine, Proton, and Windows.";
    case "agent_scripts":
      return "Community Frida hook script repository (0xDC00/scripts) for PC VNs and emulators.";
    case "frida_native":
      return "Frida runtime for native Linux games and emulators (Ryujinx, Yuzu, Vita3K, RPCS3, PCSX2).";
    case "frida_wine":
      return "Frida Windows runtime for Wine/Proton titles requiring Agent scripts.";
    case "ocr_vocr6":
      return "VOCR6 local Visual Novel OCR model for reading Japanese dialogue from captured game windows.";
    case "ocr_meiki":
      return "MeikiOCR Japanese text box detector for accurate dialogue region discovery and OCR Witness checks.";
  }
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
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await services.getPlayEnginesOverview();
      setOverview(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services]);

  useEffect(() => {
    if (!open) return;
    void loadOverview();
  }, [open, loadOverview]);

  useEffect(() => {
    if (!open || busyPkgId !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busyPkgId, onClose]);

  if (!open) return null;

  const blocked = Boolean(overview?.activeSessionBlocksUpdates);

  const handleInstall = async (pkg: EnginePackageStatus) => {
    if (blocked || busyPkgId !== null) return;
    setBusyPkgId(pkg.id);
    setError(null);
    try {
      await services.installPlayEngine(pkg.id);
      await loadOverview();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPkgId(null);
    }
  };

  const handleUninstall = async (pkg: EnginePackageStatus) => {
    if (blocked || busyPkgId !== null) return;
    setBusyPkgId(pkg.id);
    setError(null);
    try {
      await services.uninstallPlayEngine(pkg.id);
      await loadOverview();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPkgId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="engine-manager-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && busyPkgId === null) {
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
                Install and update game text hooking runtimes on demand.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busyPkgId !== null}
            onClick={onClose}
            aria-label="Close hook engines modal"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-40 cursor-pointer"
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
                  kyaru-hook-helper.exe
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

          {loading && !overview ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--m3-on-surface-variant)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading hook engine status…</span>
            </div>
          ) : (
            <div className="space-y-2.5">
              {(overview?.packages ?? []).map((pkg) => {
                const isBusy = busyPkgId === pkg.id;
                const anyBusy = busyPkgId !== null;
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
                        {pkg.installed ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)]">
                            <CheckCircle2 className="h-3 w-3" />
                            <span>Installed</span>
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
                        <span>
                          {pkg.installed ? "Update" : "Install / Update"}
                        </span>
                      </button>

                      {pkg.installed && (
                        <button
                          type="button"
                          disabled={blocked || anyBusy}
                          onClick={() => void handleUninstall(pkg)}
                          className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Uninstall</span>
                        </button>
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
            disabled={busyPkgId !== null}
            onClick={onClose}
            className="h-9 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
