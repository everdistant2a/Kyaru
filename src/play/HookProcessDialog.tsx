import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, Loader2, RefreshCw, Search, Trash2, X } from "lucide-react";
import type {
  AppServices,
  CaptureSourceInfo,
  HookProcessChoice,
  HookProcessesResponse,
} from "../services/types";

export interface HookProcessDialogProps {
  open: boolean;
  services: AppServices;
  source: CaptureSourceInfo | null;
  windowAppOverride?: string | null;
  onClose: () => void;
  onUpdated: () => void;
  onProcessSelected?: (targetProgram: string | null) => void;
}

export function HookProcessDialog({
  open,
  services,
  source,
  windowAppOverride = null,
  onClose,
  onUpdated,
  onProcessSelected,
}: HookProcessDialogProps) {
  const [data, setData] = useState<HookProcessesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadProcesses = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await services.listPlayHookProcesses(source?.id ?? null);
      if (mountedRef.current) {
        setData(resp);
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
  }, [services, source?.id]);

  useEffect(() => {
    if (!open) return;
    setFilterQuery("");
    void loadProcesses();
  }, [open, loadProcesses]);

  useEffect(() => {
    if (!open || saving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, onClose]);

  const filteredProcesses = useMemo(() => {
    const list = data?.processes ?? [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((p) => {
      const hay = `${p.name} ${p.exe} ${p.pid} ${p.emulatorPlatform ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [data?.processes, filterQuery]);

  if (!open) return null;

  const windowApp = windowAppOverride || data?.window || source?.appName || "";

  const handleUseProcess = async (proc: HookProcessChoice) => {
    if (!windowApp || saving) return;
    setSaving(true);
    setError(null);
    try {
      await services.setPlayCustomHookProcess(windowApp, proc.name);
      if (!mountedRef.current) return;
      onProcessSelected?.(proc.name);
      onUpdated();
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleClearOverride = async () => {
    if (!windowApp || saving) return;
    setSaving(true);
    setError(null);
    try {
      await services.setPlayCustomHookProcess(windowApp, null);
      if (!mountedRef.current) return;
      onProcessSelected?.(null);
      onUpdated();
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="hook-process-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Cpu className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="hook-process-dialog-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                Custom Hook Process
              </h2>
              <p className="truncate text-xs text-[var(--m3-on-surface-variant)]">
                Map wrapper windows (Gamescope, ShaderGlass, Wine desktop) to the
                underlying game process
                {windowApp ? ` for ${windowApp}` : ""}.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close custom hook process dialog"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Filter & Window Info */}
        <div className="space-y-3 border-b border-[var(--border-subtle)] px-5 py-3 text-xs">
          {(windowApp || data?.windowExe) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2">
              <div className="min-w-0">
                <span className="text-[var(--m3-on-surface-variant)]">
                  Window app:{" "}
                </span>
                <span className="font-mono font-semibold text-[var(--m3-on-surface)]">
                  {windowApp || "Unknown"}
                </span>
                {data?.windowExe && (
                  <span className="ml-2 text-[11px] text-[var(--m3-on-surface-variant)]">
                    ({data.windowExe})
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={!windowApp || saving}
                onClick={() => void handleClearOverride()}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                <span>Clear Override</span>
              </button>
            </div>
          )}

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
              <input
                type="search"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter processes by name, executable, or PID..."
                aria-label="Filter processes"
                className="h-8.5 w-full rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] pl-8.5 pr-3 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
              />
            </div>

            <button
              type="button"
              disabled={loading || saving}
              onClick={() => void loadProcesses()}
              aria-label="Refresh process list"
              className="inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              <span>Refresh</span>
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
            >
              {error}
            </div>
          )}
        </div>

        {/* Process List */}
        <div className="flex-1 space-y-2 overflow-y-auto p-5 text-xs">
          {loading && !data ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[var(--m3-on-surface-variant)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Listing hookable processes…</span>
            </div>
          ) : filteredProcesses.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-[var(--m3-on-surface-variant)]">
              No matching hookable processes found.
            </div>
          ) : (
            filteredProcesses.map((proc) => (
              <div
                key={`${proc.pid}-${proc.name}`}
                data-hook-process-pid={proc.pid}
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-xs font-semibold text-[var(--m3-on-surface)]">
                      {proc.name}
                    </span>
                    <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 font-mono text-[10px] text-[var(--m3-on-surface-variant)]">
                      PID {proc.pid}
                    </span>
                    {proc.bits > 0 && (
                      <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                        {proc.bits}-bit
                      </span>
                    )}
                    {proc.wine && (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                        Wine
                      </span>
                    )}
                    {proc.emulatorPlatform && (
                      <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                        Emulator · {proc.emulatorPlatform.toUpperCase()}
                      </span>
                    )}
                  </div>
                  {proc.exe && proc.exe !== proc.name && (
                    <p
                      title={proc.exe}
                      className="truncate font-mono text-[11px] text-[var(--m3-on-surface-variant)]"
                    >
                      {proc.exe}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  disabled={!windowApp || saving}
                  onClick={() => void handleUseProcess(proc)}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                >
                  <span>Use Process</span>
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-end border-t border-[var(--border-subtle)] px-5 py-3">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
