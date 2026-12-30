import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  Eye,
  FileCode2,
  FolderOpen,
  Gamepad2,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AgentScriptEntry,
  AppServices,
  EmulatorPlatform,
  EnvPreset,
  GameLauncherKind,
  HookEngineKind,
  LaunchCommandPreview,
  LaunchLogEntry,
  NormalizedRect,
  PlayShelfGame,
  PrefixView,
} from "../services/types";
import { GameAdvancedPanel } from "./GameAdvancedPanel";
import { detectInitialIsLinux } from "./platform";

export interface GameBindModalProps {
  open: boolean;
  services: AppServices;
  initialGame?: PlayShelfGame | null;
  onClose: () => void;
  onSaved: (workUid: string) => void;
}

const LAUNCHER_OPTIONS_LINUX: Array<{
  value: GameLauncherKind;
  label: string;
}> = [
  { value: "native", label: "Native" },
  { value: "wine", label: "Wine" },
  { value: "proton", label: "Proton" },
  { value: "steam", label: "Steam" },
  { value: "emulator", label: "Emulator" },
];

const LAUNCHER_OPTIONS_NON_LINUX: Array<{
  value: GameLauncherKind;
  label: string;
}> = [
  { value: "native", label: "Native" },
  { value: "steam", label: "Steam" },
  { value: "emulator", label: "Emulator" },
];

const ENGINE_OPTIONS: Array<{ value: HookEngineKind; label: string }> = [
  { value: "luna", label: "LunaHook" },
  { value: "agent", label: "Agent (Frida)" },
  { value: "ocr", label: "OCR Mode (Window Capture)" },
  { value: "websocket", label: "WebSocket" },
  { value: "clipboard", label: "Clipboard" },
];

const DEFAULT_OCR_REGION: NormalizedRect = {
  x: 0.05,
  y: 0.68,
  width: 0.9,
  height: 0.28,
};

const CODEPAGE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 932, label: "932 (Shift-JIS)" },
  { value: 65001, label: "65001 (UTF-8)" },
  { value: 1200, label: "1200 (UTF-16 LE)" },
  { value: 936, label: "936 (GBK)" },
];

function extractExeHint(exePath: string): string | undefined {
  const cleaned = exePath.trim().replace(/\\/g, "/");
  if (!cleaned) return undefined;
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1];
}

function recordToLines(rec?: Record<string, string>): string {
  if (!rec) return "";
  return Object.entries(rec)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function linesToRecord(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function GameBindModal({
  open,
  services,
  initialGame = null,
  onClose,
  onSaved,
}: GameBindModalProps) {
  const isEditing = Boolean(initialGame);
  const [isLinux, setIsLinux] = useState(() => detectInitialIsLinux());

  const [title, setTitle] = useState("");
  const [variant, setVariant] = useState("");
  const [subcategory, setSubcategory] = useState<"Visual Novel" | "Game">(
    "Visual Novel",
  );
  const [exePath, setExePath] = useState("");
  const [launcherKind, setLauncherKind] = useState<GameLauncherKind>(() =>
    detectInitialIsLinux() ? "wine" : "native",
  );
  const [managedPrefix, setManagedPrefix] = useState("");
  const [winePrefix, setWinePrefix] = useState("");
  const [steamAppId, setSteamAppId] = useState("");
  const [preLaunchArgs, setPreLaunchArgs] = useState("");
  const [envVarsText, setEnvVarsText] = useState("");
  const [dllOverridesText, setDllOverridesText] = useState("");
  const [gamescopeParams, setGamescopeParams] = useState("");
  const [umuGameid, setUmuGameid] = useState("umu-default");
  const [umuStore, setUmuStore] = useState("none");
  const [disableNetwork, setDisableNetwork] = useState(false);
  const [preLaunchScript, setPreLaunchScript] = useState("");
  const [preLaunchScriptWait, setPreLaunchScriptWait] = useState(false);
  const [exitScript, setExitScript] = useState("");
  const [registryKey, setRegistryKey] = useState("");
  const [emulatorPlatform, setEmulatorPlatform] = useState<
    EmulatorPlatform | ""
  >("");

  const [preferredEngine, setPreferredEngine] = useState<HookEngineKind>("luna");
  const [agentScriptPath, setAgentScriptPath] = useState("");
  const [websocketUrl, setWebsocketUrl] = useState("");
  const [manualHcode, setManualHcode] = useState("");
  const [revisionWindowMs, setRevisionWindowMs] = useState("250");
  const [codepage, setCodepage] = useState<number>(932);
  const [gamescopeUpscale, setGamescopeUpscale] = useState(false);
  const [ocrBinarize, setOcrBinarize] = useState(false);
  const [ocrX, setOcrX] = useState("0.05");
  const [ocrY, setOcrY] = useState("0.68");
  const [ocrWidth, setOcrWidth] = useState("0.90");
  const [ocrHeight, setOcrHeight] = useState("0.28");

  const [managedPrefixes, setManagedPrefixes] = useState<PrefixView[]>([]);
  const [envPresets, setEnvPresets] = useState<EnvPreset[]>([]);
  const [cmdPreview, setCmdPreview] = useState<LaunchCommandPreview | null>(
    null,
  );
  const [launchLogs, setLaunchLogs] = useState<LaunchLogEntry[]>([]);
  const [showLaunchLogs, setShowLaunchLogs] = useState(false);

  const [scriptQuery, setScriptQuery] = useState("");
  const [scriptResults, setScriptResults] = useState<AgentScriptEntry[]>([]);
  const [searchingScripts, setSearchingScripts] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCmdPreview(null);
    setShowLaunchLogs(false);

    let cancelled = false;
    void (
      services.getPlaySystemDependencies?.().catch(() => null) ??
      Promise.resolve(null)
    ).then((sysDeps) => {
      if (cancelled) return;
      const linux = sysDeps ? sysDeps.isLinux : detectInitialIsLinux();
      setIsLinux(linux);
      if (linux) {
        void (services.listPlayPrefixes?.() ?? Promise.resolve([]))
          .then((list) => {
            if (!cancelled) setManagedPrefixes(list);
          })
          .catch(() => {});
        void (services.listPlayEnvPresets?.() ?? Promise.resolve([]))
          .then((list) => {
            if (!cancelled) setEnvPresets(list);
          })
          .catch(() => {});
      } else {
        setManagedPrefixes([]);
        setEnvPresets([]);
        setLauncherKind((prev) =>
          prev === "wine" || prev === "proton" ? "native" : prev,
        );
      }
    });

    const fallbackLauncher: GameLauncherKind = detectInitialIsLinux()
      ? "wine"
      : "native";

    if (initialGame) {
      const p = initialGame.profile;
      const region = p?.ocrRegionNorm ?? DEFAULT_OCR_REGION;
      setTitle(initialGame.title);
      setVariant(initialGame.variant);
      setSubcategory(
        initialGame.subcategory.toLowerCase().includes("visual")
          ? "Visual Novel"
          : "Game",
      );
      setExePath(p?.exePath ?? "");
      const loadedLauncher = p?.launcherKind ?? fallbackLauncher;
      setLauncherKind(
        !detectInitialIsLinux() &&
          (loadedLauncher === "wine" || loadedLauncher === "proton")
          ? "native"
          : loadedLauncher,
      );
      setManagedPrefix(p?.managedPrefix ?? "");
      setWinePrefix(p?.winePrefix ?? "");
      setSteamAppId(p?.steamAppId ?? "");
      setPreLaunchArgs(p?.preLaunchArgs ?? "");
      setEnvVarsText(recordToLines(p?.envVars));
      setDllOverridesText(recordToLines(p?.dllOverrides));
      setGamescopeParams(p?.gamescopeParams ?? "");
      setUmuGameid(p?.umuGameid ?? "umu-default");
      setUmuStore(p?.umuStore ?? "none");
      setDisableNetwork(Boolean(p?.disableNetwork));
      setPreLaunchScript(p?.preLaunchScript ?? "");
      setPreLaunchScriptWait(Boolean(p?.preLaunchScriptWait));
      setExitScript(p?.exitScript ?? "");
      setRegistryKey(p?.registryKey ?? "");
      setEmulatorPlatform(p?.emulatorPlatform ?? "");
      setPreferredEngine(p?.preferredEngine ?? "luna");
      setAgentScriptPath(p?.agentScriptPath ?? "");
      setWebsocketUrl(p?.websocketUrl ?? "");
      setManualHcode(p?.manualHcode ?? "");
      setRevisionWindowMs(String(p?.revisionWindowMs ?? 250));
      setCodepage(p?.codepage ?? 932);
      setGamescopeUpscale(Boolean(p?.gamescopeUpscale));
      setOcrBinarize(Boolean(p?.ocrBinarize));
      setOcrX(String(region.x));
      setOcrY(String(region.y));
      setOcrWidth(String(region.width));
      setOcrHeight(String(region.height));
      setScriptQuery(initialGame.title);
    } else {
      setTitle("");
      setVariant("");
      setSubcategory("Visual Novel");
      setExePath("");
      setLauncherKind(fallbackLauncher);
      setManagedPrefix("");
      setWinePrefix("");
      setSteamAppId("");
      setPreLaunchArgs("");
      setEnvVarsText("");
      setDllOverridesText("");
      setGamescopeParams("");
      setUmuGameid("umu-default");
      setUmuStore("none");
      setDisableNetwork(false);
      setPreLaunchScript("");
      setPreLaunchScriptWait(false);
      setExitScript("");
      setRegistryKey("");
      setEmulatorPlatform("");
      setPreferredEngine("luna");
      setAgentScriptPath("");
      setWebsocketUrl("");
      setManualHcode("");
      setRevisionWindowMs("250");
      setCodepage(932);
      setGamescopeUpscale(false);
      setOcrBinarize(false);
      setOcrX("0.05");
      setOcrY("0.68");
      setOcrWidth("0.90");
      setOcrHeight("0.28");
      setScriptQuery("");
    }
    setScriptResults([]);
    return () => {
      cancelled = true;
    };
  }, [open, initialGame, services]);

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

  const runScriptSearch = useCallback(
    async (query: string) => {
      setSearchingScripts(true);
      try {
        const list = await services.searchPlayAgentScripts(
          query.trim() || undefined,
          extractExeHint(exePath),
          25,
        );
        setScriptResults(list);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSearchingScripts(false);
      }
    },
    [exePath, services],
  );

  useEffect(() => {
    if (!open || preferredEngine !== "agent") return;
    void runScriptSearch(scriptQuery);
    // Only auto-load when switching into Agent mode or opening modal
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, preferredEngine]);

  if (!open) return null;

  const canBrowseLocalFile =
    services.kind !== "web" && typeof services.pickLocalFile === "function";

  const handleBrowseExe = async () => {
    if (!canBrowseLocalFile) return;
    setError(null);
    try {
      const picked = await services.pickLocalFile({
        title: "Select Game Executable",
        filters: [
          {
            name: "Game Executables",
            extensions: ["exe", "sh", "AppImage", "bat", "lnk"],
          },
        ],
      });
      if (picked?.trim()) {
        setExePath(picked.trim());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedTitle = title.trim();
    if (!isEditing && !trimmedTitle) {
      setError("Enter a game title.");
      return;
    }

    const parsedRevMs = Number.parseInt(revisionWindowMs.trim(), 10);
    const safeRevMs =
      Number.isFinite(parsedRevMs) && parsedRevMs >= 0 ? parsedRevMs : 250;

    setSaving(true);
    setError(null);
    try {
      let targetWorkUid = initialGame?.workUid ?? "";
      if (!isEditing) {
        const created = await services.createWork({
          title: trimmedTitle,
          variant: variant.trim(),
          category: "Playing",
          subcategory,
          status: "Active",
          trackingStatus: "Ongoing",
          language: "Japanese",
          description: "",
          characterCountTarget: 0,
          unitCountTarget: 0,
          extraData: {},
          tagUids: [],
        });
        targetWorkUid = created.work.uid;
      }

      const parseNorm = (raw: string, fallback: number, min = 0): number => {
        const parsed = Number.parseFloat(raw.trim());
        if (!Number.isFinite(parsed)) return fallback;
        return Math.min(1, Math.max(min, parsed));
      };

      const ocrRegionNorm: NormalizedRect | null =
        preferredEngine === "ocr"
          ? {
              x: parseNorm(ocrX, DEFAULT_OCR_REGION.x, 0),
              y: parseNorm(ocrY, DEFAULT_OCR_REGION.y, 0),
              width: parseNorm(ocrWidth, DEFAULT_OCR_REGION.width, 0.01),
              height: parseNorm(ocrHeight, DEFAULT_OCR_REGION.height, 0.01),
            }
          : (initialGame?.profile?.ocrRegionNorm ?? null);

      await services.savePlayGameProfile({
        workUid: targetWorkUid,
        exePath: exePath.trim(),
        launcherKind,
        managedPrefix: managedPrefix.trim() || null,
        winePrefix: winePrefix.trim() || null,
        steamAppId: steamAppId.trim() || null,
        preLaunchArgs: preLaunchArgs.trim(),
        envVars: linesToRecord(envVarsText),
        dllOverrides: linesToRecord(dllOverridesText),
        gamescopeParams: gamescopeParams.trim(),
        umuGameid: umuGameid.trim() || "umu-default",
        umuStore: umuStore.trim() || "none",
        disableNetwork,
        preLaunchScript: preLaunchScript.trim(),
        preLaunchScriptWait,
        exitScript: exitScript.trim(),
        registryKey: registryKey.trim(),
        emulatorPlatform:
          launcherKind === "emulator" && emulatorPlatform
            ? emulatorPlatform
            : null,
        preferredEngine,
        agentScriptPath: agentScriptPath.trim() || null,
        websocketUrl: websocketUrl.trim() || null,
        manualHcode: manualHcode.trim() || null,
        revisionWindowMs: safeRevMs,
        codepage,
        gamescopeUpscale,
        ocrRegionNorm,
        ocrBinarize,
      });

      onSaved(targetWorkUid);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="game-bind-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Gamepad2 className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="game-bind-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                {isEditing
                  ? `Configure ${initialGame?.title}`
                  : "Add Game to Play Shelf"}
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                {isEditing
                  ? `${initialGame?.subcategory} · Bind executable and hook preferences.`
                  : "Create a Playing work and optionally bind its launcher and hook profile."}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close game bind modal"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {error && (
            <div
              role="alert"
              className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-rose-300"
            >
              {error}
            </div>
          )}

          {!isEditing && (
            <div className="grid gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5 sm:grid-cols-3">
              <label className="block space-y-1 sm:col-span-2">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Game Title
                </span>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Tsukihime -A piece of blue glass moon-"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Subcategory
                </span>
                <select
                  value={subcategory}
                  onChange={(e) =>
                    setSubcategory(
                      e.target.value === "Game" ? "Game" : "Visual Novel",
                    )
                  }
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                >
                  <option value="Visual Novel">Visual Novel</option>
                  <option value="Game">Game</option>
                </select>
              </label>

              <label className="block space-y-1 sm:col-span-3">
                <span className="font-medium text-[var(--m3-on-surface-variant)]">
                  Variant / Edition (optional)
                </span>
                <input
                  type="text"
                  value={variant}
                  onChange={(e) => setVariant(e.target.value)}
                  placeholder="e.g. Steam, Switch, HD"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>
            </div>
          )}

          {/* Executable & Launcher */}
          <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
              Executable &amp; Launcher
            </div>

            <div className="space-y-1">
              <label
                htmlFor="game-bind-exe-path"
                className="block font-medium text-[var(--m3-on-surface)]"
              >
                Executable Path
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="game-bind-exe-path"
                  type="text"
                  value={exePath}
                  onChange={(e) => setExePath(e.target.value)}
                  placeholder="/path/to/game.exe or /usr/bin/ryujinx"
                  className="h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
                {canBrowseLocalFile && (
                  <button
                    type="button"
                    onClick={() => void handleBrowseExe()}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>Browse</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Launcher Kind
                </span>
                <select
                  value={launcherKind}
                  onChange={(e) =>
                    setLauncherKind(e.target.value as GameLauncherKind)
                  }
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                >
                  {(isLinux
                    ? LAUNCHER_OPTIONS_LINUX
                    : LAUNCHER_OPTIONS_NON_LINUX
                  ).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Preferred Hook Engine
                </span>
                <select
                  value={preferredEngine}
                  onChange={(e) =>
                    setPreferredEngine(e.target.value as HookEngineKind)
                  }
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                >
                  {ENGINE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {isLinux &&
              (launcherKind === "wine" ||
                launcherKind === "proton" ||
                winePrefix.trim().length > 0) && (
                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface)]">
                    Wine Prefix (optional)
                  </span>
                  <input
                    type="text"
                    value={winePrefix}
                    onChange={(e) => setWinePrefix(e.target.value)}
                    placeholder="/home/user/.wine or compatdata/1234/pfx"
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                  />
                </label>
              )}

            {(launcherKind === "steam" || steamAppId.trim().length > 0) && (
              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Steam App ID (optional)
                </span>
                <input
                  type="text"
                  value={steamAppId}
                  onChange={(e) => setSteamAppId(e.target.value)}
                  placeholder="e.g. 412830"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>
            )}

            {launcherKind === "emulator" && (
              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Emulator Platform
                </span>
                <select
                  value={emulatorPlatform}
                  onChange={(e) =>
                    setEmulatorPlatform(
                      e.target.value as EmulatorPlatform | "",
                    )
                  }
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                >
                  <option value="">Select emulator platform…</option>
                  <option value="psx">PSX</option>
                  <option value="ps2">PS2</option>
                  <option value="ps3">PS3</option>
                  <option value="psp">PSP</option>
                  <option value="switch">Switch</option>
                  <option value="three_ds">3DS</option>
                  <option value="nds">NDS</option>
                  <option value="ps_vita">PS Vita</option>
                  <option value="pc98">PC-98 (RetroArch + np2kai)</option>
                </select>
              </label>
            )}
          </div>

          {/* Hook Engine Options */}
          <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
              Hook &amp; Text Options
            </div>

            {preferredEngine === "agent" && (
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                    <FileCode2 className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    Agent Script (0xDC00/scripts)
                  </span>
                  {agentScriptPath && (
                    <button
                      type="button"
                      onClick={() => setAgentScriptPath("")}
                      className="text-[11px] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {agentScriptPath && (
                  <div className="truncate rounded-lg bg-[var(--m3-primary-container)]/50 px-2.5 py-1.5 font-mono text-[11px] text-[var(--m3-on-primary-container)]">
                    {agentScriptPath}
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
                    <input
                      type="search"
                      value={scriptQuery}
                      onChange={(e) => setScriptQuery(e.target.value)}
                      placeholder="Search Agent scripts by title or filename..."
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] pl-8 pr-2.5 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={searchingScripts}
                    onClick={() => void runScriptSearch(scriptQuery)}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                  >
                    {searchingScripts ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Search className="h-3 w-3" />
                    )}
                    <span>Search</span>
                  </button>
                </div>

                {scriptResults.length > 0 && (
                  <div className="max-h-36 space-y-1 overflow-y-auto pt-1">
                    {scriptResults.map((entry) => {
                      const selected = agentScriptPath === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => setAgentScriptPath(entry.path)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition cursor-pointer ${
                            selected
                              ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                              : "hover:bg-[var(--m3-surface-high)] text-[var(--m3-on-surface)]"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">
                              {entry.title}
                            </div>
                            <div className="truncate font-mono text-[10px] opacity-75">
                              {entry.fileName}
                            </div>
                          </div>
                          {entry.platform && (
                            <span className="shrink-0 rounded-full bg-black/20 px-2 py-0.5 text-[10px] font-medium">
                              {entry.platform}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {preferredEngine === "websocket" && (
              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  WebSocket URL
                </span>
                <input
                  type="text"
                  value={websocketUrl}
                  onChange={(e) => setWebsocketUrl(e.target.value)}
                  placeholder="ws://127.0.0.1:9001"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>
            )}

            {preferredEngine === "ocr" && (
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                    <Eye className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    OCR Dialogue Crop (Normalized 0–1)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setOcrX("0.05");
                      setOcrY("0.68");
                      setOcrWidth("0.90");
                      setOcrHeight("0.28");
                    }}
                    className="text-[11px] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                  >
                    Reset default
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Crop X
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      max={1}
                      value={ocrX}
                      onChange={(e) => setOcrX(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono tabular-nums text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Crop Y
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      max={1}
                      value={ocrY}
                      onChange={(e) => setOcrY(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono tabular-nums text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Crop Width
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min={0.01}
                      max={1}
                      value={ocrWidth}
                      onChange={(e) => setOcrWidth(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono tabular-nums text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                      Crop Height
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min={0.01}
                      max={1}
                      value={ocrHeight}
                      onChange={(e) => setOcrHeight(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono tabular-nums text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                  </label>
                </div>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1 sm:col-span-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Manual H-Code
                </span>
                <input
                  type="text"
                  value={manualHcode}
                  onChange={(e) => setManualHcode(e.target.value)}
                  placeholder="/HS-4@1234"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Revision Window (ms)
                </span>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={revisionWindowMs}
                  onChange={(e) => setRevisionWindowMs(e.target.value)}
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono tabular-nums text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium text-[var(--m3-on-surface)]">
                  Codepage
                </span>
                <select
                  value={codepage}
                  onChange={(e) => setCodepage(Number(e.target.value))}
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                >
                  {CODEPAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <Eye className="h-4 w-4 shrink-0 text-[var(--m3-primary)]" />
                <div>
                  <div className="font-medium text-[var(--m3-on-surface)]">
                    Binarize text for OCR
                  </div>
                  <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                    Apply high-contrast thresholding before local OCR or Witness checks.
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={ocrBinarize}
                onChange={(e) => setOcrBinarize(e.target.checked)}
                className="h-4 w-4 shrink-0 accent-[var(--m3-primary)] cursor-pointer"
              />
            </label>

            {isLinux && (
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
                <div className="flex items-center gap-2 min-w-0">
                  <Sparkles className="h-4 w-4 shrink-0 text-[var(--m3-primary)]" />
                  <div>
                    <div className="font-medium text-[var(--m3-on-surface)]">
                      Gamescope FSR Upscale
                    </div>
                    <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                      Wrap launch inside Gamescope when starting on Linux Wayland.
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={gamescopeUpscale}
                  onChange={(e) => setGamescopeUpscale(e.target.checked)}
                  className="h-4 w-4 shrink-0 accent-[var(--m3-primary)] cursor-pointer"
                />
              </label>
            )}

            {services.kind !== "web" && (
              <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3">
                <div className="text-xs font-semibold text-[var(--m3-on-surface)]">
                  {isLinux
                    ? "Linux Launcher & Environment"
                    : "Launcher & Environment"}
                </div>

                {isLinux && managedPrefixes.length > 0 && (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Managed Prefix (overrides manual Wine/Proton paths)
                    </span>
                    <select
                      value={managedPrefix}
                      onChange={(e) => setManagedPrefix(e.target.value)}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-xs"
                    >
                      <option value="">None (use manual launcher settings)</option>
                      {managedPrefixes.map((pfx) => (
                        <option key={pfx.name} value={pfx.name}>
                          {pfx.name} ({pfx.runnerType} · {pfx.arch})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {isLinux ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Pre-Launch Args / Wrappers
                      </span>
                      <input
                        type="text"
                        value={preLaunchArgs}
                        onChange={(e) => setPreLaunchArgs(e.target.value)}
                        placeholder="gamemoderun mangohud"
                        className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        Gamescope Params Override
                      </span>
                      <input
                        type="text"
                        value={gamescopeParams}
                        onChange={(e) => setGamescopeParams(e.target.value)}
                        placeholder="-W 1920 -H 1080 -f"
                        className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        UMU GameID
                      </span>
                      <input
                        type="text"
                        value={umuGameid}
                        onChange={(e) => setUmuGameid(e.target.value)}
                        placeholder="umu-default"
                        className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-[var(--m3-on-surface-variant)]">
                        UMU Store
                      </span>
                      <input
                        type="text"
                        value={umuStore}
                        onChange={(e) => setUmuStore(e.target.value)}
                        placeholder="none"
                        className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                      />
                    </label>
                  </div>
                ) : (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Launch Arguments (optional)
                    </span>
                    <input
                      type="text"
                      value={preLaunchArgs}
                      onChange={(e) => setPreLaunchArgs(e.target.value)}
                      placeholder="--fullscreen"
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                )}

                {isLinux && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={disableNetwork}
                      onChange={(e) => setDisableNetwork(e.target.checked)}
                    />
                    Disable network access (<code>firejail --net=none</code>)
                  </label>
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Environment Variables (one <code>KEY=VALUE</code> per line)
                    </span>
                    {isLinux && envPresets.length > 0 && (
                      <select
                        aria-label="Add environment preset"
                        defaultValue=""
                        onChange={(e) => {
                          const picked = envPresets.find(
                            (p) => p.key === e.target.value,
                          );
                          if (!picked) return;
                          const rec = linesToRecord(envVarsText);
                          rec[picked.key] = picked.value;
                          setEnvVarsText(recordToLines(rec));
                          e.target.value = "";
                        }}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 py-0.5 text-[11px]"
                      >
                        <option value="">+ Add Preset…</option>
                        {envPresets.map((p) => (
                          <option key={p.key} value={p.key}>
                            {p.key}={p.value}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <textarea
                    rows={3}
                    value={envVarsText}
                    onChange={(e) => setEnvVarsText(e.target.value)}
                    placeholder={
                      isLinux
                        ? "LANG=ja_JP.UTF-8\nTZ=Asia/Tokyo"
                        : "KEY=VALUE"
                    }
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-2 font-mono text-xs"
                  />
                </div>

                {isLinux && (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      WINEDLLOVERRIDES (one <code>dll=n,b</code> per line)
                    </span>
                    <textarea
                      rows={2}
                      value={dllOverridesText}
                      onChange={(e) => setDllOverridesText(e.target.value)}
                      placeholder={"quartz=n,b\nd3d9=n,b"}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-2 font-mono text-xs"
                    />
                  </label>
                )}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Pre-Launch Script
                    </span>
                    <input
                      type="text"
                      value={preLaunchScript}
                      onChange={(e) => setPreLaunchScript(e.target.value)}
                      placeholder={
                        isLinux
                          ? "/path/to/pre-launch.sh"
                          : "C:\\Scripts\\pre-launch.bat"
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Exit Script
                    </span>
                    <input
                      type="text"
                      value={exitScript}
                      onChange={(e) => setExitScript(e.target.value)}
                      placeholder={
                        isLinux
                          ? "/path/to/on-exit.sh"
                          : "C:\\Scripts\\on-exit.bat"
                      }
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
                    />
                  </label>
                </div>
                {preLaunchScript.trim() && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={preLaunchScriptWait}
                      onChange={(e) => setPreLaunchScriptWait(e.target.checked)}
                    />
                    Wait for pre-launch script to finish before starting game
                  </label>
                )}

                {isEditing && initialGame && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        void services
                          .previewPlayLaunchCommand?.(initialGame.workUid)
                          .then(setCmdPreview)
                          .catch((err) =>
                            setError(
                              err instanceof Error ? err.message : String(err),
                            ),
                          );
                      }}
                      className="rounded-full border border-[var(--border-subtle)] px-3 py-1 text-[11px] font-medium hover:bg-[var(--m3-surface-high)]"
                    >
                      Preview Launch Command
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowLaunchLogs((v) => !v);
                        void services
                          .getPlayLaunchLogs?.(initialGame.workUid)
                          .then(setLaunchLogs)
                          .catch(() => {});
                      }}
                      className="rounded-full border border-[var(--border-subtle)] px-3 py-1 text-[11px] font-medium hover:bg-[var(--m3-surface-high)]"
                    >
                      {showLaunchLogs ? "Hide Launch Logs" : "View Launch Logs"}
                    </button>
                  </div>
                )}

                {cmdPreview && (
                  <div className="space-y-1 rounded-xl bg-black/30 p-2.5 font-mono text-[11px]">
                    <div className="text-[var(--m3-on-surface)] break-all">
                      {cmdPreview.commandLine}
                    </div>
                    {cmdPreview.warnings.map((w, idx) => (
                      <div key={idx} className="text-amber-300">
                        Warning: {w}
                      </div>
                    ))}
                  </div>
                )}

                {showLaunchLogs && (
                  <div className="space-y-1 rounded-xl bg-black/35 p-2.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-medium text-[var(--m3-on-surface-variant)]">
                        Launch Logs ({launchLogs.length})
                      </span>
                      {initialGame && (
                        <button
                          type="button"
                          onClick={() => {
                            void services
                              .clearPlayLaunchLogs?.(initialGame.workUid)
                              .then(() => setLaunchLogs([]));
                          }}
                          className="text-[var(--m3-primary)] hover:underline"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <pre className="max-h-36 overflow-y-auto font-mono text-[10px] text-[var(--m3-on-surface-variant)]">
                      {launchLogs.length === 0
                        ? "No launch logs yet."
                        : launchLogs
                            .map((l) => `[${l.stream}] ${l.line}`)
                            .join("\n")}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {services.kind !== "web" && isEditing && initialGame && (
              <GameAdvancedPanel
                services={services}
                workUid={initialGame.workUid}
                isLinux={isLinux}
                managedPrefix={managedPrefix}
                managedPrefixes={managedPrefixes}
                registryKey={registryKey}
                onRegistryKeyChange={setRegistryKey}
                onProfileReloadRequested={() => onSaved(initialGame.workUid)}
              />
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-9 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{isEditing ? "Save Profile" : "Add Game"}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
