import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Gamepad2,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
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

export interface PlayRuntimeModalProps {
  open: boolean;
  services: AppServices;
  onClose: () => void;
  onMutated?: () => void;
}

type RuntimeTab = "runners" | "prefixes" | "emulators" | "paths" | "system";

const RUNNER_SOURCES: Array<{ id: RunnerSource; label: string }> = [
  { id: "proton_ge", label: "Proton-GE" },
  { id: "proton_cachyos", label: "Proton-CachyOS" },
  { id: "proton_salkim", label: "Proton-Salkim" },
  { id: "wine_kron4ek", label: "Wine (Kron4ek)" },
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

export function PlayRuntimeModal({
  open,
  services,
  onClose,
  onMutated,
}: PlayRuntimeModalProps) {
  const [tab, setTab] = useState<RuntimeTab>("prefixes");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [deps, setDeps] = useState<SystemDependencyStatus | null>(null);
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

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [
        sysDeps,
        rtSettings,
        resPaths,
        instRunners,
        pfxList,
        codecList,
        wtList,
        emuSettings,
        biosStatus,
      ] = await Promise.all([
        services.getPlaySystemDependencies?.() ??
          Promise.resolve({ dependencies: [], isLinux: false, isHyprland: false }),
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
        services.getPlayEmulatorsSettings?.().catch(() => null) ??
          Promise.resolve(null),
        services.getPlayPc98BiosStatus?.().catch(() => null) ??
          Promise.resolve(null),
      ]);
      setDeps(sysDeps);
      setSettings(rtSettings);
      setResolvedPaths(resPaths);
      setRunners(instRunners);
      setPrefixes(pfxList);
      setCodecs(codecList);
      setWinetricks(wtList);
      if (emuSettings) setEmulators(emuSettings);
      if (biosStatus) setPc98Bios(biosStatus);
      if (instRunners.length > 0) {
        setNewPrefixRunner((prev) => prev || instRunners[0].path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services]);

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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Play Runtime & Settings"
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--m3-outline-variant)] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Settings2 className="h-5 w-5 text-[var(--m3-primary)]" />
            <div>
              <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                Play Runtime &amp; Settings
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                Manage Wine/Proton runners, VN prefixes, emulators, codecs, and
                launcher paths
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-2 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
            aria-label="Close runtime settings"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 border-b border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-6 py-2">
          {(
            [
              { id: "prefixes", label: "Prefixes", icon: Layers },
              { id: "runners", label: "Runners", icon: Download },
              { id: "emulators", label: "Emulators", icon: Gamepad2 },
              { id: "paths", label: "Paths & Defaults", icon: FolderOpen },
              { id: "system", label: "System Check", icon: Cpu },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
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
          <div className="ml-auto">
            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              Refresh
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {error && (
            <div className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
              {notice}
            </div>
          )}

          {activeTask && (
            <div className="rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--m3-on-surface)]">
                  {!activeTask.finished ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--m3-primary)]" />
                  ) : activeTask.success ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : (
                    <XCircle className="h-4 w-4 text-red-400" />
                  )}
                  <span>{activeTask.title}</span>
                  <span className="font-normal text-[var(--m3-on-surface-variant)]">
                    — {activeTask.stepLabel} ({activeTask.percent}%)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {!activeTask.finished ? (
                    <button
                      type="button"
                      onClick={() =>
                        void services.cancelPlayRuntimeTask?.(activeTask.taskId)
                      }
                      className="rounded-full border border-red-500/40 px-2.5 py-0.5 text-[11px] text-red-300 hover:bg-red-500/15"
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
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-high)]">
                <div
                  className="h-full bg-[var(--m3-primary)] transition-all"
                  style={{ width: `${activeTask.percent}%` }}
                />
              </div>
              {activeTask.logs.length > 0 && (
                <pre className="mt-2 max-h-32 overflow-y-auto rounded-xl bg-black/40 p-2 font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
                  {activeTask.logs.map((l, i) => (
                    <div key={i}>{l.line}</div>
                  ))}
                </pre>
              )}
            </div>
          )}

          {tab === "prefixes" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[var(--m3-on-surface)]">
                  Managed Wine / Proton Prefixes ({prefixes.length})
                </h3>
                <button
                  type="button"
                  onClick={() => setShowCreatePrefix((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--m3-on-primary)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Prefix
                </button>
              </div>

              {showCreatePrefix && (
                <div className="space-y-3 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Prefix Name
                      </span>
                      <input
                        type="text"
                        value={newPrefixName}
                        onChange={(e) => setNewPrefixName(e.target.value)}
                        placeholder="vn-jp-main"
                        className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-3 py-1.5 text-xs"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Runner
                      </span>
                      <select
                        value={newPrefixRunner}
                        onChange={(e) => setNewPrefixRunner(e.target.value)}
                        className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-3 py-1.5 text-xs"
                      >
                        <option value="">Select installed runner...</option>
                        {runners.map((r) => (
                          <option key={r.path} value={r.path}>
                            {r.name} ({r.kind})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Architecture
                      </span>
                      <select
                        value={newPrefixArch}
                        onChange={(e) =>
                          setNewPrefixArch(e.target.value as PrefixArch)
                        }
                        className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-3 py-1.5 text-xs"
                      >
                        <option value="win64">win64 (64-bit)</option>
                        <option value="win32">win32 (32-bit)</option>
                      </select>
                    </label>
                  </div>

                  <div className="flex flex-wrap gap-4 text-xs">
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixFonts}
                        onChange={(e) => setNewPrefixFonts(e.target.checked)}
                      />
                      Link CJK Fonts
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixDpi}
                        onChange={(e) => setNewPrefixDpi(e.target.checked)}
                      />
                      HiDPI (144 DPI)
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixWayland}
                        onChange={(e) => setNewPrefixWayland(e.target.checked)}
                      />
                      Wayland Driver
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={newPrefixDxvk}
                        onChange={(e) => setNewPrefixDxvk(e.target.checked)}
                      />
                      Install DXVK (Wine)
                    </label>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-[var(--m3-on-surface-variant)]">
                      VN Codecs
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {codecs.map((c) => (
                        <label
                          key={c.id}
                          title={c.description}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1 text-xs"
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

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-[var(--m3-on-surface-variant)]">
                      Winetricks Presets
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {winetricks.map((w) => (
                        <label
                          key={w.id}
                          title={w.description}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1 text-xs"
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
                      className="rounded-full bg-[var(--m3-primary)] px-4 py-1.5 text-xs font-medium text-[var(--m3-on-primary)] disabled:opacity-50"
                    >
                      Create Prefix
                    </button>
                  </div>
                </div>
              )}

              {prefixes.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--m3-outline-variant)] p-6 text-center text-xs text-[var(--m3-on-surface-variant)]">
                  No managed prefixes yet. Install a runner in the{" "}
                  <strong>Runners</strong> tab, then click{" "}
                  <strong>New Prefix</strong>.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {prefixes.map((pfx) => (
                    <div
                      key={pfx.name}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-3.5"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-[var(--m3-on-surface)]">
                            {pfx.name}
                          </span>
                          <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium uppercase">
                            {pfx.runnerType} · {pfx.arch}
                          </span>
                          {!pfx.runnerValid && (
                            <span className="rounded-full bg-red-500/20 px-2 py-0.5 text-[10px] text-red-300">
                              Missing runner
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
                          {pfx.runnerName} · {pfx.path}
                        </div>
                        <div className="flex flex-wrap gap-1.5 text-[10px] text-[var(--m3-on-surface-variant)]">
                          {pfx.codecs.map((c) => (
                            <span
                              key={c}
                              className="rounded-full bg-[var(--m3-surface)] px-2 py-0.5"
                            >
                              codec:{c}
                            </span>
                          ))}
                          {pfx.winetricks.map((w) => (
                            <span
                              key={w}
                              className="rounded-full bg-[var(--m3-surface)] px-2 py-0.5"
                            >
                              wt:{w}
                            </span>
                          ))}
                          {pfx.waylandDriver && (
                            <span className="rounded-full bg-[var(--m3-surface)] px-2 py-0.5">
                              Wayland
                            </span>
                          )}
                          {pfx.fontsLinked && (
                            <span className="rounded-full bg-[var(--m3-surface)] px-2 py-0.5">
                              CJK Fonts
                            </span>
                          )}
                        </div>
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
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--m3-outline-variant)] px-2.5 py-1 text-[11px] hover:bg-[var(--m3-surface-high)]"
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
                          className="rounded-full border border-[var(--m3-outline-variant)] px-2.5 py-1 text-[11px] hover:bg-[var(--m3-surface-high)]"
                        >
                          regedit
                        </button>
                        <button
                          type="button"
                          title="Open prefix terminal"
                          onClick={() =>
                            void services.openPlayPrefixTerminal?.(pfx.name)
                          }
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--m3-outline-variant)] px-2.5 py-1 text-[11px] hover:bg-[var(--m3-surface-high)]"
                        >
                          <Terminal className="h-3 w-3" />
                          Shell
                        </button>
                        <button
                          type="button"
                          title="Remove prefix from Kyaru"
                          onClick={() => void handleDeletePrefix(pfx.name)}
                          className="rounded-full p-1.5 text-red-400 hover:bg-red-500/15"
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

          {tab === "runners" && (
            <div className="space-y-5">
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-[var(--m3-on-surface)]">
                  Installed Runners ({runners.length})
                </h3>
                {runners.length === 0 ? (
                  <p className="text-xs text-[var(--m3-on-surface-variant)]">
                    No managed runners installed yet. Fetch a release source
                    below to download Proton-GE, Proton-CachyOS, Proton-Salkim,
                    or Wine (Kron4ek).
                  </p>
                ) : (
                  <div className="space-y-2">
                    {runners.map((r) => (
                      <div
                        key={r.path}
                        className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3.5 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-semibold">
                            <span>{r.name}</span>
                            <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] uppercase">
                              {r.kind}
                            </span>
                            {r.isWow64 && (
                              <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px]">
                                WoW64
                              </span>
                            )}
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
                          className="rounded-full p-1.5 text-red-400 hover:bg-red-500/15 disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-3 border-t border-[var(--m3-outline-variant)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[var(--m3-on-surface)]">
                    Download Runners
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {RUNNER_SOURCES.map((src) => (
                      <button
                        key={src.id}
                        type="button"
                        onClick={() => void handleFetchReleases(src.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                          runnerSource === src.id && releases.length > 0
                            ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                            : "border border-[var(--m3-outline-variant)] hover:bg-[var(--m3-surface-high)]"
                        }`}
                      >
                        {src.label}
                      </button>
                    ))}
                  </div>
                </div>

                {loadingReleases ? (
                  <div className="flex items-center gap-2 py-6 text-xs text-[var(--m3-on-surface-variant)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Fetching releases...
                  </div>
                ) : releases.length === 0 ? (
                  <p className="text-xs text-[var(--m3-on-surface-variant)]">
                    Select a runner source above to list available GitHub
                    releases.
                  </p>
                ) : (
                  <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                    {releases.slice(0, 15).map((rel) => (
                      <div
                        key={rel.tag}
                        className="rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-3"
                      >
                        <div className="text-xs font-semibold text-[var(--m3-on-surface)]">
                          {rel.name || rel.tag}
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {rel.variants.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              onClick={() => void handleDownloadRunner(rel, v)}
                              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-3 py-1 text-[11px] hover:bg-[var(--m3-surface-high)]"
                            >
                              <Download className="h-3 w-3" />
                              {v.label}
                              {v.sizeBytes > 0 && (
                                <span className="text-[var(--m3-on-surface-variant)]">
                                  ({(v.sizeBytes / (1024 * 1024)).toFixed(0)}{" "}
                                  MB)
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

          {tab === "emulators" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {(
                  [
                    { key: "psx", label: "PSX (DuckStation)" },
                    { key: "ps2", label: "PS2 (PCSX2)" },
                    { key: "ps3", label: "PS3 (RPCS3)" },
                    { key: "psp", label: "PSP (PPSSPP)" },
                    { key: "switch", label: "Switch (Ryujinx / Eden)" },
                    { key: "threeDs", label: "3DS (Azahar / Citra)" },
                    { key: "nds", label: "NDS (melonDS)" },
                    { key: "psVita", label: "PS Vita (Vita3K)" },
                  ] as const
                ).map(({ key, label }) => (
                  <div
                    key={key}
                    className="space-y-1.5 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-3 text-xs"
                  >
                    <div className="font-semibold text-[var(--m3-on-surface)]">
                      {label}
                    </div>
                    <input
                      type="text"
                      value={emulators[key].path}
                      onChange={(e) =>
                        setEmulators({
                          ...emulators,
                          [key]: { ...emulators[key], path: e.target.value },
                        })
                      }
                      placeholder="/usr/bin/emulator or .AppImage"
                      className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-mono text-[11px]"
                    />
                    <input
                      type="text"
                      value={emulators[key].args}
                      onChange={(e) =>
                        setEmulators({
                          ...emulators,
                          [key]: { ...emulators[key], args: e.target.value },
                        })
                      }
                      placeholder="Default arguments (optional)"
                      className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1 font-mono text-[11px]"
                    />
                  </div>
                ))}
              </div>

              <div className="space-y-2.5 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    PC-98 (RetroArch + np2kai Core)
                  </div>
                  {pc98Bios && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        pc98Bios.missingFiles.length === 0
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-amber-500/15 text-amber-300"
                      }`}
                    >
                      BIOS: {pc98Bios.foundFiles.length}/4 found
                      {pc98Bios.missingFiles.length > 0
                        ? ` (missing: ${pc98Bios.missingFiles.join(", ")})`
                        : ""}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                    className="rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-mono text-[11px]"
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
                    className="rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-mono text-[11px]"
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
                      pc98Bios?.resolvedSystemDir ?? "BIOS system dir (optional)"
                    }
                    className="rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-mono text-[11px]"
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
                    placeholder="Extra RetroArch args"
                    className="rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface)] px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleSaveEmulators()}
                  className="rounded-full bg-[var(--m3-primary)] px-4 py-2 text-xs font-medium text-[var(--m3-on-primary)]"
                >
                  Save Emulator Settings
                </button>
              </div>
            </div>
          )}

          {tab === "paths" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Proton Runners Directory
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
                    className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3 py-2 font-mono text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Wine Runners Directory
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
                    className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3 py-2 font-mono text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Managed Prefixes Directory
                  </span>
                  <input
                    type="text"
                    value={settings.prefixesDir}
                    onChange={(e) =>
                      setSettings({ ...settings, prefixesDir: e.target.value })
                    }
                    placeholder={resolvedPaths?.prefixesDir ?? "Default"}
                    className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3 py-2 font-mono text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    CJK Font Folder (for prefix symlinking)
                  </span>
                  <input
                    type="text"
                    value={settings.fontFolder}
                    onChange={(e) =>
                      setSettings({ ...settings, fontFolder: e.target.value })
                    }
                    placeholder="/usr/share/fonts/noto-cjk"
                    className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3 py-2 font-mono text-xs"
                  />
                </label>
              </div>
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Default Gamescope Parameters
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
                  className="w-full rounded-xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3 py-2 font-mono text-xs"
                />
              </label>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleSavePaths()}
                  className="rounded-full bg-[var(--m3-primary)] px-4 py-2 text-xs font-medium text-[var(--m3-on-primary)]"
                >
                  Save Runtime Settings
                </button>
              </div>
            </div>
          )}

          {tab === "system" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-full bg-[var(--m3-surface-high)] px-3 py-1 font-medium">
                  Platform: {deps?.isLinux ? "Linux" : "Non-Linux"}
                </span>
                {deps?.isHyprland && (
                  <span className="rounded-full bg-emerald-500/20 px-3 py-1 font-medium text-emerald-300">
                    Hyprland Detected
                  </span>
                )}
              </div>
              <div className="space-y-2">
                {(deps?.dependencies ?? []).map((dep) => (
                  <div
                    key={dep.name}
                    className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs"
                  >
                    <div>
                      <div className="font-mono font-semibold text-[var(--m3-on-surface)]">
                        {dep.name}
                      </div>
                      <div className="text-[var(--m3-on-surface-variant)]">
                        {dep.requiredFor}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {dep.available ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Available
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] text-amber-300">
                          <XCircle className="h-3.5 w-3.5" />
                          Missing
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
