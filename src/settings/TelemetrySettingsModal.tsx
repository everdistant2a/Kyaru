import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type MouseEvent,
} from "react";
import {
  Archive,
  BookOpen,
  Check,
  Cloud,
  Copy,
  Download,
  HardDrive,
  Layers,
  Link2,
  Loader2,
  Moon,
  Palette,
  Puzzle,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Sun,
  Tag,
  Trash2,
  Tv,
  Upload,
  X,
} from "lucide-react";
import { KyaruLogo } from "../components/KyaruLogo";
import { LogoStudioModal } from "../components/LogoStudioModal";
import { useHachidoriRuntime } from "../dictionary/embeddedRuntime";
import {
  cleanEpubTitle,
  SAMPLE_TAGGED_EPUB_TITLE,
} from "../reader/epub/publisherTagStripper";
import type {
  AppServices,
  ConnectStatus,
  DictionaryConfig,
  DictionaryMode,
  DictionaryStatus,
  DictionaryTriggerMode,
  EmbeddedHachidoriStatus,
  GsmSyncFrequency,
  HttpServerStatus,
  SyncStatus,
  TelemetryConfig,
} from "../services/types";
import { KYARU_THEME_LIST } from "../theme/colorEngine";
import { useTheme } from "../theme/ThemeContext";
import { AnkiSettingsPanel } from "./AnkiSettingsPanel";
import { BackupCsvPanel } from "./BackupCsvPanel";
import { DataDeduplicationPanel } from "./DataDeduplicationPanel";
import { DesktopQolPanel } from "./DesktopQolPanel";
import { JimakuSettingsPanel } from "./JimakuSettingsPanel";
import { KyaruConnectPanel } from "./KyaruConnectPanel";
import { MediaServersSettingsPanel } from "./MediaServersSettingsPanel";
import { MpvPluginsSettingsPanel } from "./MpvPluginsSettingsPanel";
import { SyncSettingsPanel } from "./SyncSettingsPanel";
import { TorrentSettingsPanel } from "./TorrentSettingsPanel";

export type SettingsTab =
  | "appearance"
  | "telemetry"
  | "reader"
  | "hachidori"
  | "anki"
  | "gsm"
  | "mediaServers"
  | "jimaku"
  | "mpvPlugins"
  | "downloads"
  | "sync"
  | "connect"
  | "backup";

interface TelemetrySettingsModalProps {
  services: AppServices;
  onClose: () => void;
  onSaved?: () => void;
  initialTab?: SettingsTab;
  initialPairingUri?: string | null;
  onInitialPairingUriHandled?: () => void;
  onTabChange?: (tab: SettingsTab) => void;
  onConnectStatusChange?: (status: ConnectStatus) => void;
}

interface FloatingTip {
  text: string;
  top: number;
  left: number;
}

export function TelemetrySettingsModal({
  services,
  onClose,
  onSaved,
  initialTab = "appearance",
  initialPairingUri = null,
  onInitialPairingUriHandled,
  onTabChange,
  onConnectStatusChange,
}: TelemetrySettingsModalProps) {
  const { themeId, setTheme, systemPalette } = useTheme();
  const embedded = useHachidoriRuntime();
  const isWeb = services.kind === "web";
  const resolvedInitialTab: SettingsTab =
    isWeb && initialTab === "mpvPlugins" ? "appearance" : initialTab;

  const [activeTab, setActiveTab] = useState<SettingsTab>(resolvedInitialTab);
  const [showLogoStudio, setShowLogoStudio] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [cfg, setCfg] = useState<TelemetryConfig | null>(null);
  const [rolloverInput, setRolloverInput] = useState("4");
  const [gapInput, setGapInput] = useState("1800");
  const [toleranceInput, setToleranceInput] = useState("2.5");
  const [maxLookupInput, setMaxLookupInput] = useState("60");
  const [portInput, setPortInput] = useState("3031");
  const [epubPatternsDraft, setEpubPatternsDraft] = useState("");
  const [status, setStatus] = useState<HttpServerStatus | null>(null);

  const [dictCfg, setDictCfg] = useState<DictionaryConfig | null>(null);
  const dictCfgRef = useRef<DictionaryConfig | null>(null);
  dictCfgRef.current = dictCfg;
  const [dictSaving, setDictSaving] = useState(false);
  const dictSaveSeqRef = useRef(0);
  const [dictStatus, setDictStatus] = useState<DictionaryStatus | null>(null);
  const [testingDict, setTestingDict] = useState(false);
  const [embeddedStatus, setEmbeddedStatus] =
    useState<EmbeddedHachidoriStatus | null>(null);
  const [embeddedPortInput, setEmbeddedPortInput] = useState("19638");
  const [endpointDraft, setEndpointDraft] = useState("http://127.0.0.1:19633");
  const [scanLengthDraft, setScanLengthDraft] = useState("16");
  const [installingEmbedded, setInstallingEmbedded] = useState(false);
  const [importingExtZip, setImportingExtZip] = useState(false);
  const [importingYomitanZip, setImportingYomitanZip] = useState(false);
  const [uninstallingEmbedded, setUninstallingEmbedded] = useState(false);
  const [embeddedNotice, setEmbeddedNotice] = useState<string | null>(null);
  const [embeddedError, setEmbeddedError] = useState<string | null>(null);
  const [showHachidoriSettingsFrame, setShowHachidoriSettingsFrame] =
    useState(false);
  const extZipInputRef = useRef<HTMLInputElement | null>(null);
  const yomitanZipInputRef = useRef<HTMLInputElement | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Hover/focus explanation tooltip
  const [floatingTip, setFloatingTip] = useState<FloatingTip | null>(null);

  const selectTab = useCallback(
    (nextTab: SettingsTab) => {
      setActiveTab(nextTab);
      setFloatingTip(null);
      setSavedNotice(null);
      setError(null);
      onTabChange?.(nextTab);
    },
    [onTabChange],
  );

  useEffect(() => {
    const target: SettingsTab =
      isWeb && initialTab === "mpvPlugins" ? "appearance" : initialTab;
    setActiveTab(target);
    onTabChange?.(target);
  }, [initialTab, isWeb, onTabChange]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !showLogoStudio) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, showLogoStudio]);

  const showTip = useCallback(
    (text: string) => (e: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const clampedLeft = Math.min(
        Math.max(rect.left + rect.width / 2, 160),
        viewportW - 160,
      );
      const preferTop = rect.top > 90 ? rect.top - 10 : rect.bottom + 10;
      setFloatingTip({ text, top: preferTop, left: clampedLeft });
    },
    [],
  );

  const hideTip = useCallback(() => {
    setFloatingTip(null);
  }, []);

  const tipHandlers = useCallback(
    (text: string) => ({
      onMouseEnter: showTip(text),
      onMouseLeave: hideTip,
      onFocus: showTip(text),
      onBlur: hideTip,
    }),
    [showTip, hideTip],
  );

  const syncDraftsFromConfig = (c: TelemetryConfig) => {
    setRolloverInput(String(c.dayRolloverHour));
    setGapInput(String(c.sessionGapSeconds));
    setToleranceInput(String(c.adaptiveTolerance));
    setMaxLookupInput(String(c.maxLookupCreditSeconds));
    setPortInput(String(c.httpApiPort));
    setEpubPatternsDraft((c.epubCustomStripPatterns ?? []).join("\n"));
  };

  const syncDictDrafts = (d: DictionaryConfig) => {
    setEmbeddedPortInput(String(d.embeddedPort ?? 19638));
    setEndpointDraft(d.endpoint ?? "http://127.0.0.1:19633");
    setScanLengthDraft(String(d.scanLength ?? 16));
  };

  useEffect(() => {
    let cancelled = false;
    void services
      .getTelemetryConfig()
      .then((res) => {
        if (!cancelled) {
          setCfg(res.config);
          syncDraftsFromConfig(res.config);
          setStatus(res.httpServerStatus);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    void services
      .getDictionaryConfig()
      .then((d) => {
        if (!cancelled) {
          dictCfgRef.current = d;
          setDictCfg(d);
          syncDictDrafts(d);
        }
      })
      .catch(() => {});
    void services
      .getEmbeddedHachidoriStatus()
      .then((st) => {
        if (!cancelled) setEmbeddedStatus(st);
      })
      .catch(() => {});
    void services
      .getSyncStatus()
      .then((s) => {
        if (!cancelled) setSyncStatus(s);
      })
      .catch(() => {
        // Non-fatal if automation scope disables sync endpoints
      });
    return () => {
      cancelled = true;
    };
  }, [services]);

  const persistDictConfig = useCallback(
    async (
      patch: Partial<DictionaryConfig>,
      opts?: { refreshEmbeddedRuntime?: boolean },
    ) => {
      const base = dictCfgRef.current;
      if (!base) return null;
      const nextDict: DictionaryConfig = {
        ...base,
        ...patch,
      };
      dictCfgRef.current = nextDict;
      setDictCfg(nextDict);
      const seq = ++dictSaveSeqRef.current;
      setDictSaving(true);
      setEmbeddedError(null);
      try {
        const saved = await services.updateDictionaryConfig(nextDict);
        if (seq === dictSaveSeqRef.current) {
          dictCfgRef.current = saved;
          setDictCfg(saved);
          syncDictDrafts(saved);
          if (opts?.refreshEmbeddedRuntime) {
            const st = await services
              .getEmbeddedHachidoriStatus()
              .catch(() => null);
            if (st) setEmbeddedStatus(st);
            await embedded?.refreshRuntime();
          }
          onSaved?.();
        }
        return saved;
      } catch (err) {
        if (seq === dictSaveSeqRef.current) {
          setEmbeddedError(err instanceof Error ? err.message : String(err));
        }
        return null;
      } finally {
        if (seq === dictSaveSeqRef.current) {
          setDictSaving(false);
        }
      }
    },
    [embedded, onSaved, services],
  );

  const persistEmbeddedModeIfNeeded = async () => {
    const base = dictCfgRef.current;
    if (!base) return;
    const parsedPort = Number.parseInt(embeddedPortInput, 10);
    const embeddedPort = Number.isFinite(parsedPort)
      ? Math.min(65535, Math.max(1024, parsedPort))
      : base.embeddedPort || 19638;
    await persistDictConfig({
      mode: "embedded",
      enabled: true,
      embeddedPort,
    });
  };

  const commitEmbeddedPort = () => {
    const base = dictCfgRef.current;
    if (!base) return;
    const parsedPort = Number.parseInt(embeddedPortInput, 10);
    const embeddedPort = Number.isFinite(parsedPort)
      ? Math.min(65535, Math.max(1024, parsedPort))
      : base.embeddedPort || 19638;
    setEmbeddedPortInput(String(embeddedPort));
    if (base.embeddedPort !== embeddedPort) {
      void persistDictConfig({ embeddedPort }, { refreshEmbeddedRuntime: true });
    }
  };

  const commitDictEndpoint = () => {
    const base = dictCfgRef.current;
    if (!base) return;
    const trimmed = endpointDraft.trim() || "http://127.0.0.1:19633";
    setEndpointDraft(trimmed);
    if (base.endpoint !== trimmed) {
      void persistDictConfig({ endpoint: trimmed });
    }
  };

  const commitScanLength = () => {
    const base = dictCfgRef.current;
    if (!base) return;
    const parsed = Number.parseInt(scanLengthDraft, 10);
    const clamped = Number.isFinite(parsed)
      ? Math.min(64, Math.max(4, parsed))
      : 16;
    setScanLengthDraft(String(clamped));
    if (base.scanLength !== clamped) {
      void persistDictConfig({ scanLength: clamped });
    }
  };

  const handleInstallEmbedded = async () => {
    setInstallingEmbedded(true);
    setEmbeddedNotice(null);
    setEmbeddedError(null);
    try {
      const next = await services.installEmbeddedHachidori();
      setEmbeddedStatus(next);
      await persistEmbeddedModeIfNeeded();
      await embedded?.refreshRuntime();
      setEmbeddedNotice(
        `Installed Embedded Hachidori v${next.version ?? next.pinnedVersion}.`,
      );
      onSaved?.();
    } catch (err) {
      setEmbeddedError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingEmbedded(false);
    }
  };

  const handleImportExtZip = async (file: File) => {
    setImportingExtZip(true);
    setEmbeddedNotice(null);
    setEmbeddedError(null);
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const next = await services.importEmbeddedHachidoriZip(file.name, bytes);
      setEmbeddedStatus(next);
      await persistEmbeddedModeIfNeeded();
      await embedded?.refreshRuntime();
      setEmbeddedNotice(
        `Imported Embedded Hachidori v${next.version ?? next.pinnedVersion} from ${file.name}.`,
      );
      onSaved?.();
    } catch (err) {
      setEmbeddedError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingExtZip(false);
    }
  };

  const handleImportYomitanZip = async (file: File) => {
    setImportingYomitanZip(true);
    setEmbeddedNotice(null);
    setEmbeddedError(null);
    try {
      if (!embedded) {
        throw new Error("Embedded Hachidori runtime provider is unavailable.");
      }
      await embedded.importDictionaryFile(file);
      await embedded.refreshRuntime();
      setEmbeddedNotice(`Imported dictionary archive: ${file.name}`);
    } catch (err) {
      setEmbeddedError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingYomitanZip(false);
    }
  };

  const handleUninstallEmbedded = async () => {
    setUninstallingEmbedded(true);
    setEmbeddedNotice(null);
    setEmbeddedError(null);
    try {
      const next = await services.uninstallEmbeddedHachidori();
      setShowHachidoriSettingsFrame(false);
      setEmbeddedStatus(next);
      await embedded?.refreshRuntime();
      setEmbeddedNotice("Removed embedded Hachidori runtime.");
      onSaved?.();
    } catch (err) {
      setEmbeddedError(err instanceof Error ? err.message : String(err));
    } finally {
      setUninstallingEmbedded(false);
    }
  };

  const handleTestDictionary = async () => {
    if (!dictCfgRef.current) return;
    const candidateEndpoint = endpointDraft.trim() || "http://127.0.0.1:19633";
    if (dictCfgRef.current.endpoint !== candidateEndpoint) {
      await persistDictConfig({ endpoint: candidateEndpoint });
    }
    setTestingDict(true);
    setDictStatus(null);
    try {
      const res = await services.testDictionaryConnection(candidateEndpoint);
      setDictStatus(res);
    } catch (err) {
      setDictStatus({
        connected: false,
        endpoint: candidateEndpoint,
        version: null,
        dictionaries: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingDict(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!cfg) return;
    const parsedRollover = Number.parseInt(rolloverInput, 10);
    const parsedGap = Number.parseFloat(gapInput);
    const parsedTolerance = Number.parseFloat(toleranceInput);
    const parsedMaxLookup = Number.parseFloat(maxLookupInput);
    const parsedPort = Number.parseInt(portInput, 10);
    const parsedCustomPatterns = Array.from(
      new Set(
        epubPatternsDraft
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ).slice(0, 64);
    const nextCfg: TelemetryConfig = {
      ...cfg,
      dayRolloverHour: Number.isFinite(parsedRollover)
        ? Math.min(23, Math.max(0, parsedRollover))
        : cfg.dayRolloverHour,
      sessionGapSeconds: Number.isFinite(parsedGap)
        ? Math.max(30, parsedGap)
        : cfg.sessionGapSeconds,
      adaptiveTolerance: Number.isFinite(parsedTolerance)
        ? Math.max(1, parsedTolerance)
        : cfg.adaptiveTolerance,
      maxLookupCreditSeconds: Number.isFinite(parsedMaxLookup)
        ? Math.max(0, parsedMaxLookup)
        : cfg.maxLookupCreditSeconds,
      httpApiPort: Number.isFinite(parsedPort)
        ? Math.min(65535, Math.max(1024, parsedPort))
        : cfg.httpApiPort,
      epubStripPublisherTags: cfg.epubStripPublisherTags ?? true,
      epubCustomStripPatterns: parsedCustomPatterns,
      gsmAutoSync: cfg.gsmAutoSync ?? true,
      gsmSyncFrequency: cfg.gsmSyncFrequency ?? "realtime",
      gsmExternalMedia: cfg.gsmExternalMedia ?? true,
      gsmSyncCovers: cfg.gsmSyncCovers ?? true,
      gsmImportedCsv: cfg.gsmImportedCsv ?? false,
    };
    setSaving(true);
    setSavedNotice(null);
    setError(null);
    try {
      const res = await services.updateTelemetryConfig(nextCfg);
      setCfg(res.config);
      syncDraftsFromConfig(res.config);
      setStatus(res.httpServerStatus);
      setSavedNotice("Settings saved.");
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const apiUrl = `http://127.0.0.1:${portInput || "3031"}/api`;

  const handleCopyApiUrl = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(apiUrl).then(() => {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1800);
      });
    }
  };

  const tabButtonClass = (tab: SettingsTab) =>
    `inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
      activeTab === tab
        ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
        : "text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)]"
    }`;

  const isConfigFormTab =
    activeTab === "telemetry" || activeTab === "reader" || activeTab === "gsm";

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="animate-pop-spring m3-card-28 flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden bg-[var(--m3-surface-low)] shadow-2xl">
          <div className="flex items-center justify-between px-6 pt-5 pb-3">
            <div>
              <h2 className="text-lg font-semibold text-[var(--m3-on-surface)]">
                Settings
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              aria-label="Close modal"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Tab Navigation Bar */}
          <div className="flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] px-6 pb-3">
            <button
              type="button"
              onClick={() => selectTab("appearance")}
              className={tabButtonClass("appearance")}
            >
              <Palette className="h-3.5 w-3.5" />
              Theme
            </button>

            <button
              type="button"
              onClick={() => selectTab("telemetry")}
              className={tabButtonClass("telemetry")}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Tracking
            </button>

            <button
              type="button"
              onClick={() => selectTab("reader")}
              className={tabButtonClass("reader")}
            >
              <BookOpen className="h-3.5 w-3.5" />
              Reader
            </button>

            <button
              type="button"
              onClick={() => selectTab("hachidori")}
              className={tabButtonClass("hachidori")}
            >
              <Search className="h-3.5 w-3.5" />
              Dictionary
            </button>

            <button
              type="button"
              onClick={() => selectTab("anki")}
              className={tabButtonClass("anki")}
            >
              <Layers className="h-3.5 w-3.5" />
              Anki
            </button>

            <button
              type="button"
              onClick={() => selectTab("gsm")}
              className={tabButtonClass("gsm")}
            >
              <Server className="h-3.5 w-3.5" />
              GSM
            </button>

            <button
              type="button"
              onClick={() => selectTab("mediaServers")}
              className={tabButtonClass("mediaServers")}
            >
              <Tv className="h-3.5 w-3.5" />
              Media Servers
            </button>

            <button
              type="button"
              onClick={() => selectTab("jimaku")}
              className={tabButtonClass("jimaku")}
            >
              <Subtitles className="h-3.5 w-3.5" />
              Jimaku
            </button>

            {!isWeb && (
              <button
                type="button"
                onClick={() => selectTab("mpvPlugins")}
                className={tabButtonClass("mpvPlugins")}
              >
                <Puzzle className="h-3.5 w-3.5" />
                MPV Plugins
              </button>
            )}

            {services.torrentsSupported && (
              <button
                type="button"
                onClick={() => selectTab("downloads")}
                className={tabButtonClass("downloads")}
              >
                <Download className="h-3.5 w-3.5" />
                Downloads
              </button>
            )}

            <button
              type="button"
              onClick={() => selectTab("sync")}
              className={tabButtonClass("sync")}
            >
              <Cloud className="h-3.5 w-3.5" />
              Sync
              {syncStatus && syncStatus.dirty && (
                <span
                  className="h-2 w-2 rounded-full bg-[var(--accent)]"
                  aria-label="Unsynced local changes"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => selectTab("connect")}
              className={tabButtonClass("connect")}
            >
              <Link2 className="h-3.5 w-3.5" />
              Kyaru Connect
            </button>

            <button
              type="button"
              onClick={() => selectTab("backup")}
              className={tabButtonClass("backup")}
            >
              <Archive className="h-3.5 w-3.5" />
              Data Management
            </button>
          </div>

          {/* Appearance Tab */}
          {activeTab === "appearance" ? (
            <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
              <div className="m3-card-20 space-y-3 p-4">
                <div className="flex items-center gap-2 font-semibold text-[var(--m3-on-surface)]">
                  <Palette className="h-4 w-4 text-[var(--m3-primary)]" />
                  Theme
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {KYARU_THEME_LIST.map((theme) => {
                    const isSelected = themeId === theme.id;
                    return (
                      <button
                        key={theme.id}
                        type="button"
                        onClick={() => setTheme(theme.id)}
                        className={`flex flex-col gap-2 rounded-2xl border p-3.5 text-left transition cursor-pointer ${
                          isSelected
                            ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/55 shadow-sm"
                            : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            {theme.mode === "light" ? (
                              <Sun className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                            ) : (
                              <Moon className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                            )}
                            <span className="font-mono text-xs font-semibold text-[var(--m3-on-surface)]">
                              {theme.name}
                            </span>
                          </div>
                          <svg
                            viewBox="0 0 110 16"
                            className="h-3.5 w-[92px] shrink-0"
                            aria-label={`${theme.name} color swatches`}
                          >
                            {theme.swatches.map((hex, idx) => (
                              <circle
                                key={hex}
                                cx={8 + idx * 22}
                                cy={8}
                                r={6.5}
                                fill={hex}
                                stroke="#000000"
                                strokeOpacity="0.2"
                                strokeWidth="1"
                              />
                            ))}
                          </svg>
                        </div>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setTheme("noctalia")}
                    className={`flex flex-col gap-2 rounded-2xl border p-3.5 text-left transition cursor-pointer ${
                      themeId === "noctalia"
                        ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/55 shadow-sm"
                        : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Palette className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                        <span className="font-mono text-xs font-semibold text-[var(--m3-on-surface)]">
                          {systemPalette?.source === "noctalia"
                            ? "noctalia-live"
                            : "system-sync"}
                        </span>
                      </div>
                      <svg
                        viewBox="0 0 66 16"
                        className="h-3.5 w-[56px] shrink-0"
                        aria-label="System palette swatches"
                      >
                        {[
                          systemPalette?.surface ?? "#1a1e30",
                          systemPalette?.primary ?? "#c2a6ee",
                          systemPalette?.secondary ?? "#e26e9a",
                        ].map((hex, idx) => (
                          <circle
                            key={`${hex}-${idx}`}
                            cx={8 + idx * 22}
                            cy={8}
                            r={6.5}
                            fill={hex}
                            stroke="#000000"
                            strokeOpacity="0.2"
                            strokeWidth="1"
                          />
                        ))}
                      </svg>
                    </div>
                  </button>
                </div>
              </div>

              <div className="m3-card-20 flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="flex items-center gap-3">
                  <KyaruLogo badge className="h-9 w-9 shrink-0" />
                  <div>
                    <div className="font-semibold text-[var(--m3-on-surface)]">
                      Kyaru Vector Crest
                    </div>
                    <p className="text-[11px] text-[var(--m3-on-surface-variant)]">
                      Preview emblem presets and export standalone SVG brand assets.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowLogoStudio(true)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  Open Logo Studio
                </button>
              </div>
              <DesktopQolPanel services={services} onSaved={onSaved} />
            </div>
          ) : activeTab === "anki" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <AnkiSettingsPanel
                services={services}
                onChanged={() => onSaved?.()}
                onDictionaryConfigUpdated={(saved) => {
                  dictCfgRef.current = saved;
                  setDictCfg(saved);
                  syncDictDrafts(saved);
                }}
              />
            </div>
          ) : activeTab === "mediaServers" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <MediaServersSettingsPanel
                services={services}
                onChanged={() => onSaved?.()}
              />
            </div>
          ) : activeTab === "jimaku" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <JimakuSettingsPanel
                services={services}
                onChanged={() => onSaved?.()}
              />
            </div>
          ) : activeTab === "mpvPlugins" && !isWeb ? (
            <div className="flex-1 overflow-y-auto p-6">
              <MpvPluginsSettingsPanel
                services={services}
                onChanged={() => onSaved?.()}
                tipHandlers={tipHandlers}
              />
            </div>
          ) : activeTab === "downloads" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <TorrentSettingsPanel services={services} />
            </div>
          ) : activeTab === "sync" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <SyncSettingsPanel
                services={services}
                onStatusChange={setSyncStatus}
                onDataChanged={() => onSaved?.()}
              />
            </div>
          ) : activeTab === "connect" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <KyaruConnectPanel
                services={services}
                onStatusChange={onConnectStatusChange}
                onDataChanged={() => onSaved?.()}
                initialPairingUri={initialPairingUri}
                onInitialPairingUriHandled={onInitialPairingUriHandled}
              />
            </div>
          ) : activeTab === "backup" ? (
            <div className="flex-1 space-y-6 overflow-y-auto p-6">
              <DataDeduplicationPanel
                services={services}
                onDataChanged={() => onSaved?.()}
              />
              <BackupCsvPanel
                services={services}
                onDataChanged={() => onSaved?.()}
              />
            </div>
          ) : activeTab === "hachidori" ? (
            <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
              {!dictCfg ? (
                <div className="flex items-center justify-center gap-2 py-8 text-[var(--text-secondary)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading dictionary settings…
                </div>
              ) : (
                <>
                  {/* Shared Enable & Runtime Mode */}
                  <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                          <Search className="h-4 w-4 text-[var(--accent)]" />
                          Hachidori
                          {dictSaving && (
                            <span className="text-[11px] font-normal text-[var(--text-secondary)]">
                              Saving…
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                          Changes save automatically.
                        </p>
                      </div>
                      <div
                        className="inline-flex rounded-full border border-[var(--border-subtle)] bg-[var(--surface-0)] p-0.5 text-[11px]"
                        role="group"
                        aria-label="Dictionary mode"
                      >
                        {(
                          [
                            { id: "embedded", label: "Built-in" },
                            { id: "relay", label: "External" },
                          ] as Array<{ id: DictionaryMode; label: string }>
                        ).map((opt) => {
                          const active = dictCfg.mode === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              aria-pressed={active}
                              onClick={() =>
                                void persistDictConfig({ mode: opt.id })
                              }
                              className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                                active
                                  ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <label
                      className="flex cursor-pointer items-center gap-2"
                      {...tipHandlers(
                        "Enables popup lookups in readers, video, and vocab.",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={dictCfg.enabled}
                        onChange={(e) =>
                          void persistDictConfig({ enabled: e.target.checked })
                        }
                        className="accent-[var(--accent)]"
                      />
                      <span className="font-medium text-[var(--text-primary)]">
                        Enable
                      </span>
                    </label>
                  </div>

                  {/* Built-in Runtime */}
                  {dictCfg.mode === "embedded" && (
                    <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                          <HardDrive className="h-4 w-4 text-[var(--accent)]" />
                          Built-in Runtime
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                              embeddedStatus?.installed
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-amber-500/15 text-amber-200"
                            }`}
                          >
                            {embeddedStatus?.installed
                              ? `v${embeddedStatus.version ?? embeddedStatus.pinnedVersion}`
                              : "Not installed"}
                          </span>
                          {embedded?.engineStatus && (
                            <span className="rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {embedded.engineStatus.dictionaryCount} dict(s)
                            </span>
                          )}
                        </div>
                      </div>

                      <input
                        ref={extZipInputRef}
                        type="file"
                        accept=".zip"
                        className="hidden"
                        aria-label="Import Hachidori extension zip"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) void handleImportExtZip(file);
                        }}
                      />
                      <input
                        ref={yomitanZipInputRef}
                        type="file"
                        accept=".zip"
                        className="hidden"
                        aria-label="Import Yomitan dictionary zip"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) void handleImportYomitanZip(file);
                        }}
                      />

                      {!embeddedStatus?.installed ? (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={installingEmbedded || importingExtZip}
                              onClick={() => void handleInstallEmbedded()}
                              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--m3-on-primary)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                            >
                              {installingEmbedded ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                              Install
                            </button>
                            <button
                              type="button"
                              disabled={installingEmbedded || importingExtZip}
                              onClick={() => extZipInputRef.current?.click()}
                              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50 cursor-pointer"
                            >
                              {importingExtZip ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Upload className="h-3.5 w-3.5" />
                              )}
                              Import .zip
                            </button>
                          </div>
                          <p className="text-[11px] text-[var(--text-muted)]">
                            Downloaded on demand (GPLv3).
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                setShowHachidoriSettingsFrame((prev) => !prev)
                              }
                              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--m3-on-primary)] hover:opacity-90 cursor-pointer"
                            >
                              {showHachidoriSettingsFrame
                                ? "Hide settings"
                                : "Open settings"}
                            </button>
                            <button
                              type="button"
                              disabled={!embedded?.iframeReady || importingYomitanZip}
                              onClick={() => yomitanZipInputRef.current?.click()}
                              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50 cursor-pointer"
                            >
                              {importingYomitanZip ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Upload className="h-3.5 w-3.5" />
                              )}
                              Add dictionary
                            </button>
                            <button
                              type="button"
                              disabled={importingExtZip || installingEmbedded}
                              onClick={() => extZipInputRef.current?.click()}
                              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50 cursor-pointer"
                            >
                              {importingExtZip ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Upload className="h-3.5 w-3.5" />
                              )}
                              Reinstall
                            </button>
                            <button
                              type="button"
                              disabled={uninstallingEmbedded}
                              onClick={() => void handleUninstallEmbedded()}
                              className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                            >
                              {uninstallingEmbedded ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                              Remove
                            </button>
                          </div>

                          {embedded?.engineStatus?.dictionaries &&
                            embedded.engineStatus.dictionaries.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {embedded.engineStatus.dictionaries.map((d) => (
                                  <span
                                    key={d.id || d.title}
                                    className="rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]"
                                  >
                                    {d.title} · {d.termCount.toLocaleString()}
                                  </span>
                                ))}
                              </div>
                            )}

                          {showHachidoriSettingsFrame &&
                            embeddedStatus.settingsUrl && (
                              <iframe
                                src={embeddedStatus.settingsUrl}
                                title="Hachidori Settings"
                                className="h-[560px] w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)]"
                              />
                            )}
                        </div>
                      )}

                      <label
                        className="block max-w-xs"
                        {...tipHandlers(
                          "Keep unchanged to preserve installed dictionaries.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Port
                        </span>
                        <input
                          type="number"
                          min={1024}
                          max={65535}
                          value={embeddedPortInput}
                          onChange={(e) => setEmbeddedPortInput(e.target.value)}
                          onBlur={commitEmbeddedPort}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitEmbeddedPort();
                            }
                          }}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
                        />
                      </label>

                      {embeddedNotice && (
                        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
                          {embeddedNotice}
                        </div>
                      )}

                      {(embeddedError || embeddedStatus?.lastError) && (
                        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                          {embeddedError ?? embeddedStatus?.lastError}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Relay Connection */}
                  {dictCfg.mode === "relay" && (
                    <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                          <Server className="h-4 w-4 text-[var(--accent)]" />
                          External API
                        </div>
                        <button
                          type="button"
                          disabled={testingDict}
                          onClick={() => void handleTestDictionary()}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50 cursor-pointer"
                        >
                          {testingDict && (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          )}
                          Test
                        </button>
                      </div>

                      <label
                        className="block"
                        {...tipHandlers(
                          "Address for Hachidori Relay or Yomitan API.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          API URL
                        </span>
                        <input
                          type="text"
                          value={endpointDraft}
                          onChange={(e) => setEndpointDraft(e.target.value)}
                          onBlur={commitDictEndpoint}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitDictEndpoint();
                            }
                          }}
                          placeholder="http://127.0.0.1:19633"
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
                        />
                      </label>

                      {dictStatus && (
                        <div
                          className={`rounded-xl border px-3 py-2 text-[11px] ${
                            dictStatus.connected
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                              : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                          }`}
                        >
                          {dictStatus.connected ? (
                            <div>
                              Connected ·{" "}
                              <strong>{dictStatus.version ?? "API"}</strong>
                              {dictStatus.dictionaries.length > 0
                                ? ` · ${dictStatus.dictionaries.length} dictionaries (${dictStatus.dictionaries
                                    .map((d) => d.title)
                                    .slice(0, 4)
                                    .join(", ")})`
                                : ""}
                            </div>
                          ) : (
                            <div>{dictStatus.error ?? "Not connected"}</div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Lookup */}
                  <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-[var(--text-primary)]">
                        Lookup
                      </div>
                      <button
                        type="button"
                        onClick={() => selectTab("anki")}
                        className="text-[11px] font-medium text-[var(--m3-primary)] hover:underline cursor-pointer"
                      >
                        Anki Deck &amp; Mining Settings →
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label
                        className="block"
                        {...tipHandlers(
                          "Action that opens the popup dictionary.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Trigger
                        </span>
                        <select
                          value={dictCfg.triggerMode}
                          onChange={(e) =>
                            void persistDictConfig({
                              triggerMode: e.target
                                .value as DictionaryTriggerMode,
                            })
                          }
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2 text-xs text-[var(--text-primary)]"
                        >
                          <option value="shift_hover">Shift + Hover</option>
                          <option value="alt_hover">Alt + Hover</option>
                          <option value="ctrl_hover">Ctrl + Hover</option>
                          <option value="hover">Hover</option>
                          <option value="click">Click / Select</option>
                        </select>
                      </label>

                      <label
                        className="block"
                        {...tipHandlers(
                          "Characters scanned ahead of the cursor.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Scan length
                        </span>
                        <input
                          type="number"
                          min={4}
                          max={64}
                          value={scanLengthDraft}
                          onChange={(e) => setScanLengthDraft(e.target.value)}
                          onBlur={commitScanLength}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitScanLength();
                            }
                          }}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2 text-xs text-[var(--text-primary)]"
                        />
                      </label>
                    </div>
                  </div>
                </>
              )}
            </div>
          ) : !cfg ? (
            <div className="flex items-center justify-center gap-2 p-8 text-xs text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading settings...
            </div>
          ) : isConfigFormTab ? (
            <form
              onSubmit={(e) => void handleSave(e)}
              className="flex flex-1 flex-col overflow-hidden"
            >
              <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
                {error && (
                  <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3 py-2 text-[var(--danger)]">
                    {error}
                  </div>
                )}
                {savedNotice && (
                  <div className="rounded-xl border border-[var(--success)]/40 bg-[var(--success)]/10 px-3 py-2 text-[var(--success)]">
                    {savedNotice}
                  </div>
                )}

                {/* Tracking Tab */}
                {activeTab === "telemetry" && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label
                        className="block"
                        {...tipHandlers(
                          "Hour a new day begins (default: 4 AM).",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Day starts
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={23}
                          value={rolloverInput}
                          onChange={(e) => setRolloverInput(e.target.value)}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                        />
                      </label>

                      <label
                        className="block"
                        {...tipHandlers("Used for daily streaks and charts.")}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Timezone
                        </span>
                        <input
                          type="text"
                          value={cfg.timezoneId}
                          onChange={(e) =>
                            setCfg({ ...cfg, timezoneId: e.target.value })
                          }
                          placeholder="America/Chicago or Asia/Tokyo"
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <label
                        className="block"
                        {...tipHandlers(
                          "Idle seconds before starting a new session.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Session timeout
                        </span>
                        <input
                          type="number"
                          min={30}
                          value={gapInput}
                          onChange={(e) => setGapInput(e.target.value)}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                        />
                      </label>

                      <label
                        className="block"
                        {...tipHandlers("Ignores AFK pauses in reading speed.")}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Pause limit
                        </span>
                        <input
                          type="number"
                          min={1}
                          step="0.1"
                          value={toleranceInput}
                          onChange={(e) => setToleranceInput(e.target.value)}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                        />
                      </label>

                      <label
                        className="block"
                        {...tipHandlers(
                          "Max seconds per lookup counted toward daily time.",
                        )}
                      >
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          Max lookup time
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={maxLookupInput}
                          onChange={(e) => setMaxLookupInput(e.target.value)}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                        />
                      </label>
                    </div>

                    <label
                      className="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2.5"
                      {...tipHandlers(
                        "Prevents 3+ repeated lines from inflating character counts.",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={cfg.clampRepetitions}
                        onChange={(e) =>
                          setCfg({ ...cfg, clampRepetitions: e.target.checked })
                        }
                        className="accent-[var(--accent)]"
                      />
                      <span className="text-[var(--text-primary)]">
                        Ignore repeated lines
                      </span>
                    </label>

                    <label
                      className="block"
                      {...tipHandlers(
                        "Optional regex for symbols to exclude from character counts.",
                      )}
                    >
                      <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                        Ignored characters
                      </span>
                      <input
                        type="text"
                        value={cfg.extraPunctuationRegex}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            extraPunctuationRegex: e.target.value,
                          })
                        }
                        placeholder="e.g. \[[^\]]+\]"
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                      />
                    </label>
                  </div>
                )}

                {/* Reader Tab */}
                {activeTab === "reader" &&
                  (() => {
                    const draftList = epubPatternsDraft
                      .split(/\r?\n/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    const preview = cleanEpubTitle(
                      SAMPLE_TAGGED_EPUB_TITLE,
                      null,
                      {
                        enabled: cfg.epubStripPublisherTags ?? true,
                        customPatterns: draftList,
                      },
                    );
                    return (
                      <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                          <BookOpen className="h-4 w-4 text-[var(--accent)]" />
                          Title cleanup
                        </div>

                        <label
                          className="flex cursor-pointer items-center gap-2.5"
                          {...tipHandlers(
                            "Removes publisher and store tags from imported titles without modifying files.",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={cfg.epubStripPublisherTags ?? true}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                epubStripPublisherTags: e.target.checked,
                              })
                            }
                            className="rounded border-[var(--border-subtle)]"
                          />
                          <span className="font-medium text-[var(--text-primary)]">
                            Strip store &amp; publisher tags
                          </span>
                        </label>

                        <label
                          className="block"
                          {...tipHandlers(
                            "One per line: exact tag or /regex/.",
                          )}
                        >
                          <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                            Custom patterns
                          </span>
                          <textarea
                            value={epubPatternsDraft}
                            onChange={(e) =>
                              setEpubPatternsDraft(e.target.value)
                            }
                            rows={3}
                            placeholder={"【電子限定】\n/\\[MyStore-\\d+\\]/"}
                            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
                          />
                        </label>

                        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-0)] px-3 py-2">
                          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                            <Sparkles className="h-3 w-3 text-amber-400" />
                            Title Preview
                          </div>
                          <div className="mt-1 text-[11px] text-[var(--text-muted)] line-through">
                            {SAMPLE_TAGGED_EPUB_TITLE}
                          </div>
                          <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                            {preview.cleaned}
                          </div>
                          {preview.strippedTags.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {preview.strippedTags.map((tag, idx) => (
                                <span
                                  key={`${tag}-${idx}`}
                                  className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300"
                                >
                                  <Tag className="h-2.5 w-2.5" />
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                {/* GSM Tab */}
                {activeTab === "gsm" && (
                  <div className="space-y-4">
                    <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                          <Server className="h-4 w-4 text-[var(--accent)]" />
                          Local API
                        </div>
                        {status && (
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                              status.running
                                ? "bg-[var(--success)]/15 text-[var(--success)]"
                                : "bg-[var(--surface-2)] text-[var(--text-muted)]"
                            }`}
                          >
                            {status.running
                              ? status.bindAddr
                                ? status.bindAddr
                                : "Active"
                              : "Stopped"}
                          </span>
                        )}
                      </div>

                      {status?.lastError && (
                        <div className="text-[var(--danger)]">
                          {status.lastError}
                        </div>
                      )}

                      <label
                        className="flex cursor-pointer items-center gap-2"
                        {...tipHandlers(
                          "Lets GSM and external tools send live data.",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={cfg.httpApiEnabled}
                          onChange={(e) =>
                            setCfg({ ...cfg, httpApiEnabled: e.target.checked })
                          }
                          className="accent-[var(--accent)]"
                        />
                        <span className="font-medium text-[var(--text-primary)]">
                          Enable local API
                        </span>
                      </label>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div
                          className="sm:col-span-2"
                          {...tipHandlers("Paste into GSM sync settings.")}
                        >
                          <span className="mb-1 block text-[var(--text-muted)]">
                            API URL
                          </span>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              readOnly
                              value={apiUrl}
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                            />
                            <button
                              type="button"
                              onClick={handleCopyApiUrl}
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
                            >
                              {copiedUrl ? (
                                <>
                                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3.5 w-3.5" />
                                  Copy
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        <label
                          className="block"
                          {...tipHandlers("Default: 3031.")}
                        >
                          <span className="mb-1 block text-[var(--text-muted)]">
                            Port
                          </span>
                          <input
                            type="number"
                            min={1024}
                            max={65535}
                            value={portInput}
                            onChange={(e) => setPortInput(e.target.value)}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-sm text-[var(--text-primary)]"
                          />
                        </label>
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label
                          className="block"
                          {...tipHandlers(
                            "Safe allows logging only. Full adds metadata proxy routes.",
                          )}
                        >
                          <span className="mb-1 block text-[var(--text-muted)]">
                            Scope
                          </span>
                          <select
                            value={cfg.httpApiScope}
                            onChange={(e) =>
                              setCfg({ ...cfg, httpApiScope: e.target.value })
                            }
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-sm text-[var(--text-primary)]"
                          >
                            <option value="automation">Safe</option>
                            <option value="full">Full</option>
                          </select>
                        </label>

                        <label
                          className="flex cursor-pointer items-center gap-2 self-end pb-2"
                          {...tipHandlers(
                            "Allows other devices on your Wi-Fi to connect.",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={cfg.httpApiAllowLan}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                httpApiAllowLan: e.target.checked,
                              })
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span className="text-[var(--text-secondary)]">
                            Allow LAN
                          </span>
                        </label>
                      </div>
                    </div>

                    {/* GSM Sync Preferences (persisted in TelemetryConfig) */}
                    <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                      <div className="font-semibold text-[var(--text-primary)]">
                        GSM Sync Preferences
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label
                          className="flex cursor-pointer items-center gap-2"
                          {...tipHandlers(
                            "Accept background sync pushes from GSM.",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={cfg.gsmAutoSync ?? true}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                gsmAutoSync: e.target.checked,
                              })
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span className="text-[var(--text-primary)]">
                            Auto-sync
                          </span>
                        </label>

                        <label className="block">
                          <span className="mb-1 block text-[var(--text-muted)]">
                            Frequency
                          </span>
                          <select
                            value={cfg.gsmSyncFrequency ?? "realtime"}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                gsmSyncFrequency: e.target
                                  .value as GsmSyncFrequency,
                              })
                            }
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                          >
                            <option value="realtime">Real-time</option>
                            <option value="5m">Every 5 min</option>
                            <option value="15m">Every 15 min</option>
                            <option value="manual">Manual</option>
                          </select>
                        </label>
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label
                          className="flex cursor-pointer items-center gap-2"
                          {...tipHandlers(
                            "Include titles tracked outside Kyaru.",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={cfg.gsmExternalMedia ?? true}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                gsmExternalMedia: e.target.checked,
                              })
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span className="text-[var(--text-primary)]">
                            External media
                          </span>
                        </label>

                        <label
                          className="flex cursor-pointer items-center gap-2"
                          {...tipHandlers(
                            "Cache covers from GSM when missing.",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={cfg.gsmSyncCovers ?? true}
                            onChange={(e) =>
                              setCfg({
                                ...cfg,
                                gsmSyncCovers: e.target.checked,
                              })
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span className="text-[var(--text-primary)]">
                            Covers
                          </span>
                        </label>
                      </div>

                      <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={cfg.gsmImportedCsv ?? false}
                          onChange={(e) =>
                            setCfg({
                              ...cfg,
                              gsmImportedCsv: e.target.checked,
                            })
                          }
                          className="mt-0.5 accent-[var(--accent)]"
                        />
                        <span>
                          <span className="block font-medium text-[var(--text-primary)]">
                            Imported a CSV
                          </span>
                          <span className="block text-[11px] leading-relaxed text-[var(--text-muted)]">
                            Match incoming GSM pushes against previously imported CSV entries
                            without creating duplicates.
                          </span>
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end border-t border-[var(--border-subtle)] px-6 py-3">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-5 py-2 text-xs font-semibold text-[var(--m3-on-primary)] disabled:opacity-50 cursor-pointer"
                >
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save
                </button>
              </div>
            </form>
          ) : null}
        </div>

        {/* Floating Setting Explanation Tooltip */}
        {floatingTip && (
          <div
            role="tooltip"
            style={{
              top: floatingTip.top,
              left: floatingTip.left,
              transform: "translate(-50%, -100%)",
            }}
            className="pointer-events-none fixed z-[60] max-w-xs rounded-xl border border-[var(--border-strong)] bg-[var(--m3-surface-highest)] px-3 py-2 text-[11px] leading-relaxed text-[var(--m3-on-surface)] shadow-xl"
          >
            {floatingTip.text}
          </div>
        )}
      </div>

      {showLogoStudio && (
        <LogoStudioModal onClose={() => setShowLogoStudio(false)} />
      )}
    </>
  );
}
