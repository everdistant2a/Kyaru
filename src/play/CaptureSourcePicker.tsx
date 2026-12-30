import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  CheckCircle2,
  Cpu,
  Eye,
  Loader2,
  Monitor,
  MousePointerClick,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import type {
  AppServices,
  CapturePermission,
  CaptureSourceInfo,
  CaptureStatusOverview,
  HookTargetInfo,
} from "../services/types";

export interface CaptureSourcePickerProps {
  services: AppServices;
  selectedSourceId: string;
  probeNonce?: number;
  embedded?: boolean;
  onSelectSource: (
    source: CaptureSourceInfo,
    target: HookTargetInfo | null,
  ) => void;
  onSourcesLoaded?: (
    sources: CaptureSourceInfo[],
    targets: Record<string, HookTargetInfo>,
  ) => void;
}

function formatPermissionLabel(permission: CapturePermission): string {
  switch (permission) {
    case "granted":
      return "Granted";
    case "promptOnSelect":
      return "System Picker";
    case "denied":
      return "Denied";
    case "unsupported":
      return "Unsupported";
  }
}

function permissionPillClass(permission: CapturePermission): string {
  switch (permission) {
    case "granted":
      return "bg-emerald-500/15 text-emerald-300";
    case "promptOnSelect":
      return "bg-sky-500/15 text-sky-300";
    case "denied":
      return "bg-rose-500/15 text-rose-300";
    case "unsupported":
      return "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]";
  }
}

function TargetBadge({ target }: { target: HookTargetInfo | undefined }) {
  if (!target) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        <span>Probing…</span>
      </span>
    );
  }

  if (target.agent) {
    return (
      <span
        title={target.agent.fileName}
        className="inline-flex max-w-full items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300"
      >
        <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
        <span className="truncate">Agent: {target.agent.title}</span>
      </span>
    );
  }

  if (target.hookable) {
    return (
      <span
        title={target.exe ?? undefined}
        className="inline-flex max-w-full items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300"
      >
        <Cpu className="h-2.5 w-2.5 shrink-0" />
        <span className="truncate">
          LunaHook ready{target.via ? ` via ${target.via.app}` : ""}
        </span>
      </span>
    );
  }

  return (
    <span
      title={target.reason ?? "Window does not support text hooking"}
      className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]"
    >
      <Eye className="h-2.5 w-2.5 shrink-0" />
      <span>OCR only</span>
    </span>
  );
}

export function CaptureSourcePicker({
  services,
  selectedSourceId,
  probeNonce = 0,
  embedded = false,
  onSelectSource,
  onSourcesLoaded,
}: CaptureSourcePickerProps) {
  const [status, setStatus] = useState<CaptureStatusOverview | null>(null);
  const [sources, setSources] = useState<CaptureSourceInfo[]>([]);
  const [targets, setTargets] = useState<Record<string, HookTargetInfo>>({});
  const [loading, setLoading] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(1);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const onSourcesLoadedRef = useRef(onSourcesLoaded);
  onSourcesLoadedRef.current = onSourcesLoaded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const probeSources = useCallback(
    async (list: CaptureSourceInfo[]) => {
      if (list.length === 0) {
        if (mountedRef.current) {
          setTargets({});
          onSourcesLoadedRef.current?.(list, {});
        }
        return;
      }
      try {
        const probed = await services.probePlayHookTargets(
          list.map((s) => s.id),
        );
        if (!mountedRef.current) return;
        setTargets(probed);
        onSourcesLoadedRef.current?.(list, probed);
      } catch {
        if (!mountedRef.current) return;
        onSourcesLoadedRef.current?.(list, {});
      }
    },
    [services],
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    setFailedThumbs({});
    try {
      const [nextStatus, nextSources] = await Promise.all([
        services.getPlayCaptureStatus(),
        services.listPlayCaptureSources(),
      ]);
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      setSources(nextSources);
      setRefreshSeq((n) => n + 1);
      await probeSources(nextSources);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [probeSources, services]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Re-probe targets when parent signals custom hook process changes
  useEffect(() => {
    if (probeNonce === 0 || sources.length === 0) return;
    void probeSources(sources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeNonce]);

  const handleRequestSystemPicker = async () => {
    if (requestingPermission) return;
    setRequestingPermission(true);
    setError(null);
    try {
      const nextStatus = await services.requestPlayCapturePermission();
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      await refreshAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setRequestingPermission(false);
      }
    }
  };

  const windows = useMemo(
    () => sources.filter((s) => s.kind === "window"),
    [sources],
  );
  const displays = useMemo(
    () => sources.filter((s) => s.kind === "display"),
    [sources],
  );

  const backendLabel =
    status?.capabilities.backend ?? sources[0]?.backend ?? "capture";
  const permission = status?.permission ?? "granted";
  const showSystemPickerCta =
    Boolean(status?.capabilities.systemPickerRequired) ||
    permission === "promptOnSelect";

  const renderSourceCard = (source: CaptureSourceInfo) => {
    const selected = source.id === selectedSourceId;
    const target = targets[source.id];
    const thumbKey = `${source.id}:${refreshSeq}`;
    const thumbFailed = Boolean(failedThumbs[thumbKey]);
    const dims =
      source.bounds && source.bounds.width > 0 && source.bounds.height > 0
        ? `${Math.round(source.bounds.width)}×${Math.round(source.bounds.height)}`
        : null;

    return (
      <button
        key={source.id}
        type="button"
        aria-pressed={selected}
        data-capture-source-id={source.id}
        onClick={() => onSelectSource(source, target ?? null)}
        className={`group flex flex-col overflow-hidden rounded-2xl border text-left transition cursor-pointer ${
          selected
            ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/20 ring-1 ring-[var(--m3-primary)]/40"
            : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:border-[var(--m3-primary)]/50 hover:bg-[var(--m3-surface-high)]"
        }`}
      >
        <div className="relative aspect-video w-full overflow-hidden bg-[var(--m3-surface-high)]">
          {!thumbFailed ? (
            <img
              src={services.getPlayCaptureThumbnailUrl(source.id, refreshSeq)}
              alt={source.title}
              loading="lazy"
              onError={() =>
                setFailedThumbs((prev) => ({ ...prev, [thumbKey]: true }))
              }
              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[var(--m3-on-surface-variant)]/60">
              {source.kind === "display" ? (
                <Monitor className="h-6 w-6" />
              ) : (
                <AppWindow className="h-6 w-6" />
              )}
              <span className="text-[10px]">No thumbnail</span>
            </div>
          )}

          {selected && (
            <span className="absolute right-2 top-2 rounded-full bg-[var(--m3-primary)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary)] shadow-xs">
              Selected
            </span>
          )}
        </div>

        <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
          <div className="min-w-0 space-y-0.5">
            <p
              title={source.title}
              className="truncate text-xs font-semibold text-[var(--m3-on-surface)]"
            >
              {source.title}
            </p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--m3-on-surface-variant)]">
              {source.appName && (
                <span className="truncate font-mono">{source.appName}</span>
              )}
              {dims && <span className="tabular-nums">{dims}</span>}
              {source.pid !== null && (
                <span className="tabular-nums">PID {source.pid}</span>
              )}
            </div>
          </div>

          <div className="flex items-center">
            <TargetBadge target={target} />
          </div>
        </div>
      </button>
    );
  };

  return (
    <div
      aria-label="Capture Source Picker"
      className={
        embedded
          ? "space-y-3"
          : "space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4"
      }
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-[var(--m3-on-surface)]">
            Game Window & Screen Capture
          </h3>
          <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--m3-on-surface-variant)]">
            {backendLabel}
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${permissionPillClass(permission)}`}
          >
            {formatPermissionLabel(permission)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showSystemPickerCta && (
            <button
              type="button"
              disabled={requestingPermission || loading}
              onClick={() => void handleRequestSystemPicker()}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary-container)] px-3 text-xs font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {requestingPermission ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <MousePointerClick className="h-3.5 w-3.5" />
              )}
              <span>Choose Window/Screen in System Picker</span>
            </button>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => void refreshAll()}
            aria-label="Refresh capture sources"
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {(error || status?.lastError) && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error || status?.lastError}</span>
        </div>
      )}

      {sources.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-xs text-[var(--m3-on-surface-variant)]">
          {loading
            ? "Scanning windows and displays…"
            : showSystemPickerCta
              ? "Click \"Choose Window/Screen in System Picker\" to select a game window or display."
              : "No windows or displays detected. Launch a game and click Refresh."}
        </div>
      ) : (
        <div className="space-y-4">
          {windows.length > 0 && (
            <div className="space-y-2" data-capture-section="windows">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                <AppWindow className="h-3.5 w-3.5" />
                <span>Windows</span>
                <span className="rounded-full bg-[var(--m3-surface-high)] px-1.5 py-0.25 text-[10px] tabular-nums">
                  {windows.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {windows.map(renderSourceCard)}
              </div>
            </div>
          )}

          {displays.length > 0 && (
            <div className="space-y-2" data-capture-section="displays">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                <Monitor className="h-3.5 w-3.5" />
                <span>Displays</span>
                <span className="rounded-full bg-[var(--m3-surface-high)] px-1.5 py-0.25 text-[10px] tabular-nums">
                  {displays.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {displays.map(renderSourceCard)}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
