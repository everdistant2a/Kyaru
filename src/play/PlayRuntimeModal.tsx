import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Download,
  Gamepad2,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import type {
  AppServices,
  CodecInfo,
  EmulatorsSettings,
  InstalledRunner,
  Pc98BiosStatus,
  PrefixArch,
  PrefixView,
  ResolvedRuntimePaths,
  RunnerRelease,
  RunnerSource,
  RuntimeSettings,
  RuntimeTaskEvent,
  SystemDependencyStatus,
  WinetrickPreset,
} from "../services/types";

import { detectInitialIsLinux } from "./platform";

export interface PlayRuntimeModalProps {
  open: boolean;
  services: AppServices;
  onClose: () => void;
  onMutated?: () => void;
}

type RuntimeTab = "prefixes" | "emulators" | "runners" | "settings";

type StandardEmulatorKey =
  | "switch"
  | "psp"
  | "ps3"
  | "ps2"
  | "psx"
  | "threeDs"
  | "nds"
  | "psVita";

const STANDARD_EMULATORS: Array<{ key: StandardEmulatorKey; label: string }> = [
  { key: "switch", label: "Switch" },
  { key: "psp", label: "PSP" },
  { key: "ps3", label: "PS3" },
  { key: "ps2", label: "PS2" },
  { key: "psx", label: "PSX" },
  { key: "threeDs", label: "3DS" },
  { key: "nds", label: "NDS" },
  { key: "psVita", label: "PS Vita" },
];

const RUNNER_SOURCES: Array<{ id: RunnerSource; label: string }> = [
  { id: "proton_ge", label: "Proton-GE" },
  { id: "proton_cachyos", label: "CachyOS" },
  { id: "proton_salkim", label: "Salkim" },
  { id: "wine_kron4ek", label: "Wine" },
];

interface ActiveTaskState {
  taskId: string;
  title: string;
  stepLabel: string;
  percent: number;
  detail: string;
  logs: Array<{ level: string; line: string }>;
  finished: boolean;
  success: boolean;
  error: string | null;
}

function summarizePrefix(pfx: PrefixView): string {
  const parts: string[] = [pfx.runnerName];
  if (pfx.codecs.length > 0) {
    parts.push(`${pfx.codecs.length} codec${pfx.codecs.length === 1 ? "" : "s"}`);
  }
  if (pfx.winetricks.length > 0) {
    parts.push(
      `${pfx.winetricks.length} preset${pfx.winetricks.length === 1 ? "" : "s"}`,
    );
  }
  if (pfx.waylandDriver) parts.push("Wayland");
  if (pfx.fontsLinked) parts.push("CJK Fonts");
  return parts.join(" · ");
}

export function PlayRuntimeModal({
  open,
  services,
  onClose,
  onMutated,
}: PlayRuntimeModalProps) {
  const initialIsLinux = detectInitialIsLinux();
  const [tab, setTab] = useState<RuntimeTab>(
    initialIsLinux ? "prefixes" : "emulators",
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [deps, setDeps] = useState<SystemDependencyStatus | null>(null);
  const isLinux = deps ? deps.isLinux : initialIsLinux;
  const [settings, setSettings] = useState<RuntimeSettings>({
    wineRunnersDir: "",
    protonRunnersDir: "",
    prefixesDir: "",
    fontFolder: "",
    gamescopeDefaultParams: "",
  });
  const [resolvedPaths, setResolvedPaths] =
    useState<ResolvedRuntimePaths | null>(null);
  const [runners, setRunners] = useState<InstalledRunner[]>([]);
  const [prefixes, setPrefixes] = useState<PrefixView[]>([]);
  const [codecs, setCodecs] = useState<CodecInfo[]>([]);
  const [winetricks, setWinetricks] = useState<WinetrickPreset[]>([]);
  const [emulators, setEmulators] = useState<EmulatorsSettings>({
    psx: { path: "", args: "" },
    ps2: { path: "", args: "" },
    ps3: { path: "", args: "" },
    psp: { path: "", args: "" },
    switch: { path: "", args: "" },
    threeDs: { path: "", args: "" },
    nds: { path: "", args: "" },
    psVita: { path: "", args: "" },
    pc98: { retroarchPath: "", corePath: "", systemPath: "", args: "" },
  });
  const [pc98Bios, setPc98Bios] = useState<Pc98BiosStatus | null>(null);
  const [expandedEmuArgs, setExpandedEmuArgs] = useState<
    Record<string, boolean>
  >({});

  // Runner browser
  const [runnerSource, setRunnerSource] = useState<RunnerSource>("proton_ge");
  const [releases, setReleases] = useState<RunnerRelease[]>([]);
  const [loadingReleases, setLoadingReleases] = useState(false);

  // Prefix creation form
  const [showCreatePrefix, setShowCreatePrefix] = useState(false);
  const [newPrefixName, setNewPrefixName] = useState("");
  const [newPrefixRunner, setNewPrefixRunner] = useState("");
  const [newPrefixArch, setNewPrefixArch] = useState<PrefixArch>("win64");
  const [newPrefixCodecs, setNewPrefixCodecs] = useState<string[]>([
    "quartz2",
    "lavfilters",
  ]);
  const [newPrefixWinetricks, setNewPrefixWinetricks] = useState<string[]>([
    "cjkfonts",
  ]);
  const [newPrefixFonts, setNewPrefixFonts] = useState(false);
  const [newPrefixDpi, setNewPrefixDpi] = useState(false);
  const [newPrefixWayland, setNewPrefixWayland] = useState(false);
  const [newPrefixDxvk, setNewPrefixDxvk] = useState(false);

  // Active task console
  const [activeTask, setActiveTask] = useState<ActiveTaskState | null>(null);

  const activeTab: RuntimeTab = isLinux ? tab : "emulators";

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const sysDeps = await (services.getPlaySystemDependencies?.() ??
        Promise.resolve({
          dependencies: [],
          isLinux: initialIsLinux,
          isHyprland: false,
        }));
      setDeps(sysDeps);

      const [emuSettings, biosStatus] = await Promise.all([
        services.getPlayEmulatorsSettings?.().catch(() => null) ??
          Promise.resolve(null),
        services.getPlayPc98BiosStatus?.().catch(() => null) ??
          Promise.resolve(null),
      ]);
      if (emuSettings) setEmulators(emuSettings);
      if (biosStatus) setPc98Bios(biosStatus);

      if (sysDeps.isLinux) {
        const [
          rtSettings,
          resPaths,
          instRunners,
          pfxList,
          codecList,
          wtList,
        ] = await Promise.all([
          services.getPlayRuntimeSettings?.() ??
            Promise.resolve({
              wineRunnersDir: "",
              protonRunnersDir: "",
              prefixesDir: "",
              fontFolder: "",
              gamescopeDefaultParams: "",
            }),
          services.getPlayResolvedRuntimePaths?.() ?? Promise.resolve(null),
          services.listPlayInstalledRunners?.() ?? Promise.resolve([]),
          services.listPlayPrefixes?.() ?? Promise.resolve([]),
          services.getPlayCodecCatalog?.() ?? Promise.resolve([]),
          services.getPlayWinetrickPresets?.() ?? Promise.resolve([]),
        ]);
        setSettings(rtSettings);
        setResolvedPaths(resPaths);
        setRunners(instRunners);
        setPrefixes(pfxList);
        setCodecs(codecList);
        setWinetricks(wtList);
        if (instRunners.length > 0) {
          setNewPrefixRunner((prev) => prev || instRunners[0].path);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services, initialIsLinux]);

  useEffect(() => {
    if (!open) return;
    void refreshAll();
  }, [open, refreshAll]);

  useEffect(() => {
    if (!open || !services.subscribePlayRuntimeTasks) return;
    return services.subscribePlayRuntimeTasks((ev: RuntimeTaskEvent) => {
      setActiveTask((prev) => {
        if (ev.kind === "started") {
          return {
            taskId: ev.taskId,
            title: ev.title,
            stepLabel: ev.steps[0] ?? "Starting...",
            percent: 0,
            detail: "",
            logs: [],
            finished: false,
            success: false,
            error: null,
          };
        }
        if (!prev || prev.taskId !== ev.taskId) return prev;
        if (ev.kind === "progress") {
          return {
            ...prev,
            stepLabel: ev.stepLabel,
            percent: ev.percent,
            detail: ev.detail,
          };
        }
        if (ev.kind === "log") {
          return {
            ...prev,
            logs: [...prev.logs.slice(-149), { level: ev.level, line: ev.line }],
          };
        }
        if (ev.kind === "finished") {
          return {
            ...prev,
            percent: ev.success ? 100 : prev.percent,
            finished: true,
            success: ev.success,
            error: ev.error,
          };
        }
        return prev;
      });
    });
  }, [open, services]);

  const handleFetchReleases = async (source: RunnerSource) => {
    setRunnerSource(source);
    setLoadingReleases(true);
    setError(null);
    try {
      const list = (await services.fetchPlayRunnerReleases?.(source)) ?? [];
      setReleases(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingReleases(false);
    }
  };

  const handleDownloadRunner = async (
    rel: RunnerRelease,
    variant: RunnerRelease["variants"][number],
  ) => {
    setError(null);
    setNotice(null);
    try {
      await services.downloadPlayRunner?.({
        source: rel.source,
        tag: rel.tag,
        variant,
      });
      setNotice(`Installed runner ${variant.label}.`);
      await refreshAll();
      onMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRunner = async (runnerPath: string) => {
    setError(null);
    try {
      await services.deletePlayRunner?.(runnerPath);
      await refreshAll();
      onMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreatePrefix = async () => {
    if (!newPrefixName.trim() || !newPrefixRunner) return;
    setError(null);
    setNotice(null);
    try {
      await services.createPlayPrefix?.({
        name: newPrefixName.trim(),
        runnerPath: newPrefixRunner,
        arch: newPrefixArch,
        codecs: newPrefixCodecs,
        winetricks: newPrefixWinetricks,
        linkFonts: newPrefixFonts,
        dpiScaled: newPrefixDpi,
        waylandDriver: newPrefixWayland,
        installDxvk: newPrefixDxvk,
      });
      setNewPrefixName("");
      setShowCreatePrefix(false);
      setNotice("Managed prefix created.");
      await refreshAll();
      onMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeletePrefix = async (name: string) => {
    setError(null);
    try {
      await services.deletePlayPrefix?.(name, false);
      await refreshAll();
      onMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSavePaths = async () => {
    setError(null);
    setNotice(null);
    try {
      const resolved = await services.savePlayRuntimeSettings?.(settings);
      if (resolved) setResolvedPaths(resolved);
      setNotice("Play runtime settings saved.");
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveEmulators = async () => {
    setError(null);
    setNotice(null);
    try {
      await services.savePlayEmulatorsSettings?.(emulators);
      const bios = await services.getPlayPc98BiosStatus?.(
        emulators.pc98.systemPath,
      );
      if (bios) setPc98Bios(bios);
      setNotice("Emulator settings saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  const toggleItem = (
    list: string[],
    item: string,
    setter: (next: string[]) => void,
  ) => {
    if (list.includes(item)) setter(list.filter((v) => v !== item));
    else setter([...list, item]);
  };

  const selectedExtraCount =
    newPrefixCodecs.length + newPrefixWinetricks.length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={isLinux ? "Play Runtime" : "Emulators"}
    >
      <div className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header — matches EngineManagerModal */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              {isLinux ? (
                <Settings2 className="h-4 w-4" />
              ) : (
                <Gamepad2 className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-[var(--m3-on-surface)]">
                {isLinux ? "Play Runtime" : "Emulators"}
              </h2>
              <p className="truncate text-xs text-[var(--m3-on-surface-variant)]">
                {isLinux
                  ? "Wine/Proton prefixes, runners, and emulators"
                  : "Configure console emulator paths and launch arguments"}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {!isLinux && (
              <button
                type="button"
                onClick={() => void refreshAll()}
                disabled={loading}
                title="Refresh"
                aria-label="Refresh emulator settings"
                className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
              aria-label="Close runtime settings"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Compact 4-Tab Bar (Linux only; Windows shows Emulators directly) */}
        {isLinux && (
          <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-2">
            {(
              [
                { id: "prefixes", label: "Prefixes", icon: Layers },
                { id: "emulators", label: "Emulators", icon: Gamepad2 },
                { id: "runners", label: "Runners", icon: Download },
                { id: "settings", label: "Settings", icon: SlidersHorizontal },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                      : "text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              title="Refresh"
              aria-label="Refresh runtime state"
              className="ml-auto shrink-0 rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-300">
              {notice}
            </div>
          )}

          {activeTask && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-[var(--m3-on-surface)]">
                  {!activeTask.finished ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--m3-primary)]" />
                  ) : activeTask.success ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  )}
                  <span className="truncate">{activeTask.title}</span>
                  <span className="shrink-0 font-normal text-[var(--m3-on-surface-variant)]">
                    · {activeTask.stepLabel} ({activeTask.percent}%)
                  </span>
                </div>
                {!activeTask.finished ? (
                  <button
                    type="button"
                    onClick={() =>
                      void services.cancelPlayRuntimeTask?.(activeTask.taskId)
                    }
                    className="rounded-full border border-rose-500/40 px-2.5 py-0.5 text-[11px] text-rose-300 hover:bg-rose-500/15"
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setActiveTask(null)}
                    className="rounded-full px-2 py-0.5 text-[11px] text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                  >
                    Dismiss
                  </button>
                )}
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-high)]">
                <div
                  className="h-full bg-[var(--m3-primary)] transition-all"
                  style={{ width: `${activeTask.percent}%` }}
                />
              </div>
              {activeTask.logs.length > 0 && (
                <pre className="mt-2 max-h-28 overflow-y-auto rounded-xl bg-black/35 p-2 font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
                  {activeTask.logs.map((l, i) => (
                    <div key={i}>{l.line}</div>
                  ))}
                </pre>
              )}
            </div>
          )}

          {/* ==================== PREFIXES TAB (Linux only) ==================== */}
          {isLinux && activeTab === "prefixes" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                  Managed Prefixes ({prefixes.length})
                </h3>
                <button
                  type="button"
                  onClick={() => setShowCreatePrefix((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 py-1.5 text-xs font-medium text-[var(--m3-on-primary)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Prefix
                </button>
              </div>

              {showCreatePrefix && (
                <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Name
                      </span>
                      <input
                        type="text"
                        value={newPrefixName}
                        onChange={(e) => setNewPrefixName(e.target.value)}
                        placeholder="vn-jp-main"
                        className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Runner
                      </span>
                      <select
                        value={newPrefixRunner}
                        onChange={(e) => setNewPrefixRunner(e.target.value)}
                        className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs"
                      >
                        <option value="">Select runner…</option>
                        {runners.map((r) => (
                          <option key={r.path} value={r.path}>
                            {r.name} ({r.kind})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Arch
                      </span>
                      <select
                        value={newPrefixArch}
                        onChange={(e) =>
                          setNewPrefixArch(e.target.value as PrefixArch)
                        }
                        className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs"
                      >
                        <option value="win64">win64</option>
                        <option value="win32">win32</option>
                      </select>
                    </label>
                  </div>

                  <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-[var(--m3-on-surface)]">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixFonts}
                        onChange={(e) => setNewPrefixFonts(e.target.checked)}
                      />
                      CJK Fonts
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixDpi}
                        onChange={(e) => setNewPrefixDpi(e.target.checked)}
                      />
                      HiDPI (144)
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixWayland}
                        onChange={(e) => setNewPrefixWayland(e.target.checked)}
                      />
                      Wayland
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixDxvk}
                        onChange={(e) => setNewPrefixDxvk(e.target.checked)}
                      />
                      DXVK
                    </label>
                  </div>

                  <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2 text-xs">
                    <summary className="cursor-pointer select-none font-medium text-[var(--m3-on-surface-variant)]">
                      Codecs &amp; Winetricks ({selectedExtraCount} selected)
                    </summary>
                    <div className="mt-2.5 space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="space-y-1">
                        <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                          VN Codecs
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {codecs.map((c) => (
                            <label
                              key={c.id}
                              title={c.description}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-xs"
                            >
                              <input
                                type="checkbox"
                                checked={newPrefixCodecs.includes(c.id)}
                                onChange={() =>
                                  toggleItem(
                                    newPrefixCodecs,
                                    c.id,
                                    setNewPrefixCodecs,
                                  )
                                }
                              />
                              {c.name}
                            </label>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                          Winetricks
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {winetricks.map((w) => (
                            <label
                              key={w.id}
                              title={w.description}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-xs"
                            >
                              <input
                                type="checkbox"
                                checked={newPrefixWinetricks.includes(w.id)}
                                onChange={() =>
                                  toggleItem(
                                    newPrefixWinetricks,
                                    w.id,
                                    setNewPrefixWinetricks,
                                  )
                                }
                              />
                              {w.name}
                            </label>
                          ))}
                        </div>
                      </div>
                    </div>
                  </details>

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCreatePrefix(false)}
                      className="rounded-full px-3 py-1.5 text-xs text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCreatePrefix()}
                      disabled={!newPrefixName.trim() || !newPrefixRunner}
                      className="rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--m3-on-primary)] disabled:opacity-50"
                    >
                      Create Prefix
                    </button>
                  </div>
                </div>
              )}

              {prefixes.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--m3-on-surface-variant)]">
                  No managed prefixes yet. Install a runner in{" "}
                  <strong className="text-[var(--m3-on-surface)]">Runners</strong>
                  , then click{" "}
                  <strong className="text-[var(--m3-on-surface)]">
                    New Prefix
                  </strong>
                  .
                </div>
              ) : (
                <div className="space-y-2">
                  {prefixes.map((pfx) => (
                    <div
                      key={pfx.name}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-[var(--m3-on-surface)]">
                            {pfx.name}
                          </span>
                          <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                            {pfx.runnerType} · {pfx.arch}
                          </span>
                          {!pfx.runnerValid && (
                            <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-300">
                              Missing runner
                            </span>
                          )}
                        </div>
                        <p
                          title={pfx.path}
                          className="truncate text-xs text-[var(--m3-on-surface-variant)]"
                        >
                          {summarizePrefix(pfx)}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          title="Open winecfg"
                          onClick={() =>
                            void services.runPlayPrefixUtility?.(pfx.name, {
                              type: "winecfg",
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--m3-surface-high)]"
                        >
                          <Wrench className="h-3 w-3" />
                          winecfg
                        </button>
                        <button
                          type="button"
                          title="Open regedit"
                          onClick={() =>
                            void services.runPlayPrefixUtility?.(pfx.name, {
                              type: "regedit",
                            })
                          }
                          className="rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--m3-surface-high)]"
                        >
                          regedit
                        </button>
                        <button
                          type="button"
                          title="Open prefix terminal"
                          onClick={() =>
                            void services.openPlayPrefixTerminal?.(pfx.name)
                          }
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--m3-surface-high)]"
                        >
                          <Terminal className="h-3 w-3" />
                          Shell
                        </button>
                        <button
                          type="button"
                          title="Remove prefix from Kyaru"
                          onClick={() => void handleDeletePrefix(pfx.name)}
                          className="rounded-full p-1.5 text-rose-400 hover:bg-rose-500/15"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ==================== EMULATORS TAB ==================== */}
          {activeTab === "emulators" && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                {STANDARD_EMULATORS.map(({ key, label }) => {
                  const cfg = emulators[key];
                  const expanded = Boolean(expandedEmuArgs[key]);
                  const hasArgs = cfg.args.trim().length > 0;
                  return (
                    <div
                      key={key}
                      className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="w-16 shrink-0 text-xs font-medium text-[var(--m3-on-surface)]">
                          {label}
                        </span>
                        <input
                          type="text"
                          value={cfg.path}
                          onChange={(e) =>
                            setEmulators({
                              ...emulators,
                              [key]: { ...cfg, path: e.target.value },
                            })
                          }
                          placeholder="/usr/bin/emulator or .AppImage"
                          className="h-8 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedEmuArgs((prev) => ({
                              ...prev,
                              [key]: !prev[key],
                            }))
                          }
                          className={`rounded-full border px-2.5 py-1 text-xs transition ${
                            expanded || hasArgs
                              ? "border-[var(--m3-primary)]/40 bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                              : "border-[var(--border-subtle)] text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                          }`}
                        >
                          Args{hasArgs ? " •" : ""}
                        </button>
                      </div>
                      {expanded && (
                        <div className="sm:pl-[4.5rem]">
                          <input
                            type="text"
                            value={cfg.args}
                            onChange={(e) =>
                              setEmulators({
                                ...emulators,
                                [key]: { ...cfg, args: e.target.value },
                              })
                            }
                            placeholder="Default launch arguments (optional)"
                            className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--m3-on-surface)]">
                    PC-98 (RetroArch + np2kai)
                  </span>
                  {pc98Bios && (
                    <span
                      title={
                        pc98Bios.missingFiles.length > 0
                          ? `Missing: ${pc98Bios.missingFiles.join(", ")}`
                          : "All required PC-98 BIOS files found"
                      }
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        pc98Bios.missingFiles.length === 0
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-amber-500/15 text-amber-300"
                      }`}
                    >
                      BIOS {pc98Bios.foundFiles.length}/4
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={emulators.pc98.retroarchPath}
                    onChange={(e) =>
                      setEmulators({
                        ...emulators,
                        pc98: {
                          ...emulators.pc98,
                          retroarchPath: e.target.value,
                        },
                      })
                    }
                    placeholder="RetroArch path (/usr/bin/retroarch)"
                    className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                  />
                  <input
                    type="text"
                    value={emulators.pc98.corePath}
                    onChange={(e) =>
                      setEmulators({
                        ...emulators,
                        pc98: { ...emulators.pc98, corePath: e.target.value },
                      })
                    }
                    placeholder="np2kai_libretro.so path"
                    className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                  />
                  <input
                    type="text"
                    value={emulators.pc98.systemPath}
                    onChange={(e) =>
                      setEmulators({
                        ...emulators,
                        pc98: { ...emulators.pc98, systemPath: e.target.value },
                      })
                    }
                    placeholder={
                      pc98Bios?.resolvedSystemDir ?? "BIOS dir (optional)"
                    }
                    className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                  />
                  <input
                    type="text"
                    value={emulators.pc98.args}
                    onChange={(e) =>
                      setEmulators({
                        ...emulators,
                        pc98: { ...emulators.pc98, args: e.target.value },
                      })
                    }
                    placeholder="Extra RetroArch args (optional)"
                    className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleSaveEmulators()}
                  className="rounded-full bg-[var(--m3-primary)] px-4 py-1.5 text-xs font-medium text-[var(--m3-on-primary)]"
                >
                  Save
                </button>
              </div>
            </div>
          )}

          {/* ==================== RUNNERS TAB (Linux only) ==================== */}
          {isLinux && activeTab === "runners" && (
            <div className="space-y-4">
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                  Installed ({runners.length})
                </h3>
                {runners.length === 0 ? (
                  <p className="text-xs text-[var(--m3-on-surface-variant)]">
                    No managed runners installed yet. Select a source below to
                    download Proton or Wine.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {runners.map((r) => (
                      <div
                        key={r.path}
                        className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-medium text-[var(--m3-on-surface)]">
                            <span className="truncate">{r.name}</span>
                            <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                              {r.kind}
                              {r.isWow64 ? " · WoW64" : ""}
                            </span>
                          </div>
                          <div className="truncate font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
                            {r.path}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteRunner(r.path)}
                          disabled={r.usedByPrefixes.length > 0}
                          title={
                            r.usedByPrefixes.length > 0
                              ? `Used by: ${r.usedByPrefixes.join(", ")}`
                              : "Delete runner"
                          }
                          className="rounded-full p-1.5 text-rose-400 hover:bg-rose-500/15 disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                    Download
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {RUNNER_SOURCES.map((src) => (
                      <button
                        key={src.id}
                        type="button"
                        onClick={() => void handleFetchReleases(src.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                          runnerSource === src.id && releases.length > 0
                            ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                            : "border border-[var(--border-subtle)] text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
                        }`}
                      >
                        {src.label}
                      </button>
                    ))}
                  </div>
                </div>

                {loadingReleases ? (
                  <div className="flex items-center gap-2 py-4 text-xs text-[var(--m3-on-surface-variant)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Fetching releases…
                  </div>
                ) : releases.length === 0 ? (
                  <p className="text-xs text-[var(--m3-on-surface-variant)]">
                    Pick a source above to list available releases.
                  </p>
                ) : (
                  <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                    {releases.slice(0, 15).map((rel) => (
                      <div
                        key={rel.tag}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5"
                      >
                        <span className="text-xs font-medium text-[var(--m3-on-surface)]">
                          {rel.name || rel.tag}
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {rel.variants.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              onClick={() => void handleDownloadRunner(rel, v)}
                              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 text-xs hover:bg-[var(--m3-surface-high)]"
                            >
                              <Download className="h-3 w-3" />
                              {v.label}
                              {v.sizeBytes > 0 && (
                                <span className="text-[var(--m3-on-surface-variant)]">
                                  ({(v.sizeBytes / (1024 * 1024)).toFixed(0)} MB)
                                </span>
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ==================== SETTINGS TAB (Linux only) ==================== */}
          {isLinux && activeTab === "settings" && (
            <div className="space-y-4">
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Proton Runners Dir
                    </span>
                    <input
                      type="text"
                      value={settings.protonRunnersDir}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          protonRunnersDir: e.target.value,
                        })
                      }
                      placeholder={resolvedPaths?.protonRunnersDir ?? "Default"}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Wine Runners Dir
                    </span>
                    <input
                      type="text"
                      value={settings.wineRunnersDir}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          wineRunnersDir: e.target.value,
                        })
                      }
                      placeholder={resolvedPaths?.wineRunnersDir ?? "Default"}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Prefixes Dir
                    </span>
                    <input
                      type="text"
                      value={settings.prefixesDir}
                      onChange={(e) =>
                        setSettings({ ...settings, prefixesDir: e.target.value })
                      }
                      placeholder={resolvedPaths?.prefixesDir ?? "Default"}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      CJK Font Folder
                    </span>
                    <input
                      type="text"
                      value={settings.fontFolder}
                      onChange={(e) =>
                        setSettings({ ...settings, fontFolder: e.target.value })
                      }
                      placeholder="/usr/share/fonts/noto-cjk"
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                </div>
                <label className="block space-y-1 text-xs">
                  <span className="text-[var(--m3-on-surface-variant)]">
                    Default Gamescope Params
                  </span>
                  <input
                    type="text"
                    value={settings.gamescopeDefaultParams}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gamescopeDefaultParams: e.target.value,
                      })
                    }
                    placeholder="-W 1920 -H 1080 -f"
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                  />
                </label>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleSavePaths()}
                    className="rounded-full bg-[var(--m3-primary)] px-4 py-1.5 text-xs font-medium text-[var(--m3-on-primary)]"
                  >
                    Save
                  </button>
                </div>
              </div>

              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)]">
                    System Check
                  </h3>
                  <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                    {deps?.isLinux ? "Linux" : "Non-Linux"}
                    {deps?.isHyprland ? " · Hyprland" : ""}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {(deps?.dependencies ?? []).map((dep) => (
                    <div
                      key={dep.name}
                      title={dep.requiredFor}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2 text-xs"
                    >
                      <span className="truncate font-mono text-[var(--m3-on-surface)]">
                        {dep.name}
                      </span>
                      {dep.available ? (
                        <span className="shrink-0 text-[11px] font-medium text-emerald-300">
                          Available
                        </span>
                      ) : (
                        <span className="shrink-0 text-[11px] font-medium text-amber-300">
                          Missing
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
