import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import {
  Cpu,
  Eye,
  Loader2,
  Plus,
  Replace,
  RotateCcw,
  Save,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import "../overlay/hook-card.css";
import { getHookCardPreviewProps } from "../overlay/HookCardLayer";
import type {
  AppServices,
  BoxSurface,
  CaptureSourceInfo,
  CardLook,
  NormalizedRect,
  PerGameTexthookerSettings,
  RepeatHandling,
  ShowCardMode,
  TexthookerDefaults,
  TexthookerSettingsSnapshot,
} from "../services/types";
import { HookProcessDialog } from "./HookProcessDialog";
import { ReplacementsModal } from "./ReplacementsModal";

export interface TexthookerSettingsModalProps {
  open: boolean;
  services: AppServices;
  initialSelectedAppKey?: string | null;
  openRequestNonce?: number;
  sessionActive?: boolean;
  currentSource?: CaptureSourceInfo | null;
  onClose: () => void;
  onSaved?: (settings: TexthookerSettingsSnapshot) => void;
  onHookProcessChanged?: () => void;
  onForgetThread?: () => Promise<void> | void;
}

const PREVIEW_SPEAKER = "紅莉栖";
const PREVIEW_BLEND_SURFACE: BoxSurface = {
  topHex: "#2c3e58",
  bottomHex: "#182232",
  textTone: "light",
};
const PREVIEW_AUTO_ALIGN_FONT_PX = 18;

function formatCardPosition(rect: NormalizedRect | null | undefined): string {
  if (!rect) return "Automatic (default)";
  const x = Math.round(rect.x * 100);
  const y = Math.round(rect.y * 100);
  const w = Math.round(rect.width * 100);
  const h = Math.round(rect.height * 100);
  return `Custom (${x}%, ${y}% · ${w}% × ${h}%)`;
}

const DEFAULT_SETTINGS_SNAPSHOT: TexthookerSettingsSnapshot = {
  defaults: {
    showCard: "always",
    cardLook: "theme",
    autoAlign: true,
    textSize: "medium",
    backgroundOpacity: 1.0,
    hookAutomatically: true,
    agentScripts: true,
    customScripts: false,
    lineDelayMs: 100,
    separateSpeakerNames: true,
    repeatedCharacters: "auto",
    joinSplitLines: true,
    removeScriptCodes: true,
    ocrOtherText: true,
    autoOcrOtherText: true,
    showOcrInLog: false,
  },
  perGame: {},
};

export function TexthookerSettingsModal({
  open,
  services,
  initialSelectedAppKey = null,
  openRequestNonce = 0,
  sessionActive = false,
  currentSource = null,
  onClose,
  onSaved,
  onHookProcessChanged,
  onForgetThread,
}: TexthookerSettingsModalProps) {
  const [draft, setDraft] = useState<TexthookerSettingsSnapshot>(() =>
    structuredClone(DEFAULT_SETTINGS_SNAPSHOT),
  );
  const [selectedKey, setSelectedKey] = useState<"defaults" | string>(
    "defaults",
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newHookCode, setNewHookCode] = useState("");
  const [hookCodeNote, setHookCodeNote] = useState<string | null>(null);
  const [showProcessDialog, setShowProcessDialog] = useState(false);
  const [showReplacementsModal, setShowReplacementsModal] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSettings = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const snap = await services.getPlayTexthookerSettings();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const cloned = structuredClone(snap);
      setDraft(cloned);
      if (initialSelectedAppKey && cloned.perGame[initialSelectedAppKey]) {
        setSelectedKey(initialSelectedAppKey);
      } else {
        setSelectedKey("defaults");
      }
    } catch (err) {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [initialSelectedAppKey, services]);

  useEffect(() => {
    if (!open) return;
    setNewHookCode("");
    setHookCodeNote(null);
    void loadSettings();
  }, [open, openRequestNonce, loadSettings]);

  useEffect(() => {
    if (!open || saving || showProcessDialog || showReplacementsModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, showProcessDialog, showReplacementsModal, onClose]);

  const rememberedGames = useMemo(
    () =>
      Object.values(draft.perGame).sort((a, b) =>
        a.displayName.localeCompare(b.displayName),
      ),
    [draft.perGame],
  );

  const selectedGame: PerGameTexthookerSettings | null =
    selectedKey !== "defaults" ? (draft.perGame[selectedKey] ?? null) : null;

  if (!open) return null;

  const updateDefaults = (patch: Partial<TexthookerDefaults>) => {
    setDraft((prev) => {
      const nextDefaults = { ...prev.defaults, ...patch };
      if (nextDefaults.cardLook === "transparent") {
        nextDefaults.autoAlign = true;
      }
      return { ...prev, defaults: nextDefaults };
    });
  };

  const updatePerGame = (
    appKey: string,
    updater: (entry: PerGameTexthookerSettings) => PerGameTexthookerSettings,
  ) => {
    setDraft((prev) => {
      const existing = prev.perGame[appKey];
      if (!existing) return prev;
      return {
        ...prev,
        perGame: {
          ...prev.perGame,
          [appKey]: updater(existing),
        },
      };
    });
  };

  const handleResetCardPosition = (game: PerGameTexthookerSettings) => {
    updatePerGame(game.appKey, (entry) => {
      const nextOverrides = { ...entry.overrides };
      delete nextOverrides.autoAlign;
      delete nextOverrides.cardRectNorm;
      return {
        ...entry,
        cardRectNorm: null,
        overrides: nextOverrides,
      };
    });
  };

  const handleResetGameToDefaults = async (game: PerGameTexthookerSettings) => {
    if (game.customHookProcess) {
      try {
        await services.setPlayCustomHookProcess(game.appKey, null);
        onHookProcessChanged?.();
      } catch {
        // Keep draft reset even if live process clear fails
      }
    }
    updatePerGame(game.appKey, (entry) => ({
      ...entry,
      textMode: "hook",
      customHookProcess: null,
      rememberedThreadKey: null,
      hookCodes: [],
      replacements: [],
      overrides: {},
      cardRectNorm: null,
    }));
  };

  const handleDeleteGame = async (game: PerGameTexthookerSettings) => {
    if (game.customHookProcess) {
      try {
        await services.setPlayCustomHookProcess(game.appKey, null);
        onHookProcessChanged?.();
      } catch {
        // Ignore if backend has no entry
      }
    }
    setDraft((prev) => {
      const nextPerGame = { ...prev.perGame };
      delete nextPerGame[game.appKey];
      return { ...prev, perGame: nextPerGame };
    });
    setSelectedKey("defaults");
  };

  const handleResetCustomProcess = async (game: PerGameTexthookerSettings) => {
    setError(null);
    try {
      await services.setPlayCustomHookProcess(game.appKey, null);
      onHookProcessChanged?.();
      updatePerGame(game.appKey, (entry) => ({
        ...entry,
        customHookProcess: null,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleForgetThread = async (game: PerGameTexthookerSettings) => {
    setError(null);
    try {
      if (sessionActive) {
        await services.selectPlayHookThreadOptional(null);
      } else {
        await services.selectPlayHookThreadOptional(null).catch(() => {});
      }
      await onForgetThread?.();
      updatePerGame(game.appKey, (entry) => ({
        ...entry,
        rememberedThreadKey: null,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddHookCode = async (
    e: FormEvent,
    game: PerGameTexthookerSettings,
  ) => {
    e.preventDefault();
    const code = newHookCode.trim();
    if (!code) return;
    setError(null);
    setHookCodeNote(null);

    if (!game.hookCodes.includes(code)) {
      updatePerGame(game.appKey, (entry) => ({
        ...entry,
        hookCodes: [...entry.hookCodes, code],
      }));
    }
    setNewHookCode("");

    if (sessionActive) {
      try {
        await services.insertPlayManualHcode(code);
        setHookCodeNote(`Injected ${code} into active session.`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleRemoveHookCode = (appKey: string, code: string) => {
    updatePerGame(appKey, (entry) => ({
      ...entry,
      hookCodes: entry.hookCodes.filter((c) => c !== code),
    }));
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await services.savePlayTexthookerSettings(draft);
      if (!mountedRef.current) return;
      onSaved?.(saved);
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

  const d = draft.defaults;
  const isTransparent = d.cardLook === "transparent";
  const effectiveAutoAlign = isTransparent ? true : d.autoAlign;
  const showTextSize = !effectiveAutoAlign && !isTransparent;
  const showOpacity = !isTransparent;

  const previewProps = getHookCardPreviewProps({
    cardLook: d.cardLook,
    backgroundOpacity: d.backgroundOpacity,
    textSize: d.textSize,
    fontSizePx: effectiveAutoAlign ? PREVIEW_AUTO_ALIGN_FONT_PX : undefined,
    surface: PREVIEW_BLEND_SURFACE,
  });
  const previewStageStyle = {
    ...previewProps.cssVars,
    background:
      "linear-gradient(155deg, #2c3e58 0%, #1f2d42 52%, #182232 100%)",
  } as CSSProperties;
  const previewCardStyle = {
    ...previewProps.cssVars,
  } as CSSProperties;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="texthooker-settings-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Settings className="h-4.5 w-4.5" />
            </div>
            <h2
              id="texthooker-settings-modal-title"
              className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
            >
              Text Hooker Settings
            </h2>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close Text Hooker Settings"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Two-Column Body */}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Left Column */}
          <aside
            aria-label="Settings scope"
            className="w-full shrink-0 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3 sm:w-56 sm:border-b-0 sm:border-r sm:overflow-y-auto"
          >
            <div className="space-y-1">
              <button
                type="button"
                aria-pressed={selectedKey === "defaults"}
                onClick={() => setSelectedKey("defaults")}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-semibold transition cursor-pointer ${
                  selectedKey === "defaults"
                    ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                    : "text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                }`}
              >
                <span>Defaults</span>
              </button>
            </div>

            <div className="mt-4 space-y-1.5">
              <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                Remembered Games
              </div>
              {rememberedGames.length === 0 ? (
                <p className="px-2 py-2 text-[11px] text-[var(--m3-on-surface-variant)]">
                  No remembered games yet.
                </p>
              ) : (
                <div className="space-y-1">
                  {rememberedGames.map((game) => {
                    const active = selectedKey === game.appKey;
                    return (
                      <button
                        key={game.appKey}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSelectedKey(game.appKey)}
                        className={`flex w-full flex-col rounded-xl px-3 py-2 text-left transition cursor-pointer ${
                          active
                            ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                            : "text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                        }`}
                      >
                        <span className="truncate text-xs font-semibold">
                          {game.displayName}
                        </span>
                        <span className="truncate font-mono text-[10px] opacity-75">
                          {game.appKey}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>

          {/* Right Column */}
          <div className="flex-1 overflow-y-auto p-5 text-xs">
            {error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
              >
                {error}
              </div>
            )}

            {loading ? (
              <div className="flex items-center justify-center gap-2 py-12 text-[var(--m3-on-surface-variant)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Loading settings…</span>
              </div>
            ) : selectedGame ? (
              /* Per-Game View */
              <div className="space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold text-[var(--m3-on-surface)]">
                      {selectedGame.displayName}
                    </h3>
                    <p className="font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
                      {selectedGame.appKey}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handleResetGameToDefaults(selectedGame)
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Reset to defaults</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteGame(selectedGame)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/10 px-3 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500/20 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>

                {/* Custom Hook Process */}
                <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    Custom hook process
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="rounded-lg bg-[var(--m3-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--m3-on-surface)]">
                      {selectedGame.customHookProcess ?? "Automatic (default)"}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowProcessDialog(true)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                      >
                        <Cpu className="h-3 w-3" />
                        <span>Choose…</span>
                      </button>
                      {selectedGame.customHookProcess && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleResetCustomProcess(selectedGame)
                          }
                          className="inline-flex h-8 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Dialogue Thread */}
                <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    Dialogue thread
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="truncate rounded-lg bg-[var(--m3-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--m3-on-surface)]">
                      {selectedGame.rememberedThreadKey ??
                        "Automatic (not pinned)"}
                    </span>
                    <button
                      type="button"
                      disabled={!selectedGame.rememberedThreadKey}
                      onClick={() => void handleForgetThread(selectedGame)}
                      className="inline-flex h-8 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer"
                    >
                      Forget
                    </button>
                  </div>
                </div>

                {/* Card Position */}
                <section
                  aria-label="Card position"
                  data-testid="per-game-card-position"
                  className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5"
                >
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    Card position
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span
                      data-testid="per-game-card-position-value"
                      className="truncate rounded-lg bg-[var(--m3-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--m3-on-surface)]"
                    >
                      {formatCardPosition(selectedGame.cardRectNorm)}
                    </span>
                    <button
                      type="button"
                      disabled={!selectedGame.cardRectNorm}
                      onClick={() => handleResetCardPosition(selectedGame)}
                      className="inline-flex h-8 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                    >
                      Reset
                    </button>
                  </div>
                </section>

                {/* Persistent Hook Codes */}
                <div className="space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    Hook codes
                  </div>

                  <form
                    onSubmit={(e) => void handleAddHookCode(e, selectedGame)}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      aria-label="Add hook code"
                      value={newHookCode}
                      onChange={(e) => setNewHookCode(e.target.value)}
                      placeholder="HS-4@1234:game.exe"
                      className="h-8.5 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={!newHookCode.trim()}
                      className="inline-flex h-8.5 shrink-0 items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add</span>
                    </button>
                  </form>

                  {hookCodeNote && (
                    <p className="text-[11px] text-emerald-300">
                      {hookCodeNote}
                    </p>
                  )}

                  {selectedGame.hookCodes.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {selectedGame.hookCodes.map((code) => (
                        <span
                          key={code}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--m3-on-surface)]"
                        >
                          <span>{code}</span>
                          <button
                            type="button"
                            aria-label={`Remove hook code ${code}`}
                            onClick={() =>
                              handleRemoveHookCode(selectedGame.appKey, code)
                            }
                            className="rounded-full p-0.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Replacements */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
                  <div className="font-semibold text-[var(--m3-on-surface)]">
                    Replacements
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowReplacementsModal(true)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                  >
                    <Replace className="h-3.5 w-3.5" />
                    <span>Edit…</span>
                  </button>
                </div>
              </div>
            ) : (
              /* Defaults View */
              <div className="space-y-6">
                {/* Section 1: The Card Over the Game */}
                <section className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                    The Card Over the Game
                  </h3>

                  <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
                    {/* Static Hook Card Appearance Preview (shared hook-card.css) */}
                    <div
                      data-testid="hook-card-appearance-preview"
                      aria-label="Hook card appearance preview"
                      className={`${previewProps.stageClassName} overflow-hidden rounded-xl border border-[var(--border-subtle)] p-3 shadow-inner`}
                      data-outline-word={previewProps.dataOutlineWord}
                      data-highlight-off={previewProps.dataHighlightOff}
                      style={previewStageStyle}
                    >
                      <div className="mb-2 flex items-center justify-between gap-2 text-[10px] text-white/75 select-none">
                        <span className="font-semibold uppercase tracking-wider">
                          Preview
                        </span>
                        <span
                          data-testid="hook-card-preview-status"
                          className="rounded bg-black/35 px-1.5 py-0.5 text-[10px] text-white/85"
                        >
                          {d.showCard === "never"
                            ? "Card hidden (Never)"
                            : isTransparent
                              ? "Game text visible underneath"
                              : d.cardLook === "blend"
                                ? "Blends with game backdrop"
                                : effectiveAutoAlign
                                  ? "Auto-aligned to game text"
                                  : `Manual size · ${previewProps.fontSizePx}px`}
                        </span>
                      </div>

                      <div className="relative">
                        {/* Simulated game dialogue rendered underneath (shows through transparent & semi-opaque cards) */}
                        <div
                          aria-hidden="true"
                          data-testid="hook-card-preview-game-underlay"
                          className="pointer-events-none absolute inset-0 flex flex-col justify-start text-[#e8eef7]/90 select-none"
                          style={{
                            padding: isTransparent
                              ? "0"
                              : effectiveAutoAlign
                                ? "4px 8px"
                                : "12px 16px",
                          }}
                        >
                          {d.separateSpeakerNames && (
                            <div
                              className="mb-1 self-start rounded-full border border-white/15 bg-white/10 px-[9px] py-[2px] font-bold tracking-[0.02em] text-white/90"
                              style={{
                                fontSize: `${Math.round(previewProps.fontSizePx * 0.62)}px`,
                                lineHeight: 1.3,
                              }}
                            >
                              {PREVIEW_SPEAKER}
                            </div>
                          )}
                          <div
                            className="drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)]"
                            lang="ja"
                            style={{
                              fontSize: `${previewProps.fontSizePx}px`,
                              lineHeight: effectiveAutoAlign ? 1.15 : 1.35,
                            }}
                          >
                            {d.separateSpeakerNames
                              ? "「放課後に図書館で不思議な物語を読んだ。」"
                              : `${PREVIEW_SPEAKER}「放課後に図書館で不思議な物語を読んだ。」`}
                          </div>
                        </div>

                        {/* Shared .hook-card surface */}
                        <div
                          data-testid="hook-card-preview-card"
                          className={previewProps.cardClassName}
                          data-card-look={previewProps.dataCardLook}
                          data-tone={previewProps.dataTone}
                          data-auto-align={effectiveAutoAlign ? "true" : "false"}
                          style={previewCardStyle}
                        >
                          {d.separateSpeakerNames && (
                            <div
                              data-testid="hook-card-preview-speaker"
                              className="hook-card-speaker"
                              data-no-scan="true"
                            >
                              {PREVIEW_SPEAKER}
                            </div>
                          )}
                          <div
                            data-testid="hook-card-preview-text"
                            className="hook-card-text"
                            lang="ja"
                            style={{ fontSize: `${previewProps.fontSizePx}px` }}
                          >
                            <span className="hook-card-row">
                              {!d.separateSpeakerNames && (
                                <span className="hook-card-cell">
                                  {PREVIEW_SPEAKER}
                                </span>
                              )}
                              <span className="hook-card-cell">「放課後に</span>
                              <span className="hook-card-cell hook-card-match">
                                図書館
                              </span>
                              <span className="hook-card-cell">
                                で不思議な物語を読んだ。」
                              </span>
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <label className="flex items-center justify-between gap-3">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Show card
                      </span>
                      <select
                        aria-label="Show card"
                        value={d.showCard}
                        onChange={(e) =>
                          updateDefaults({
                            showCard: e.target.value as ShowCardMode,
                          })
                        }
                        className="h-8.5 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                      >
                        <option value="always">Always</option>
                        <option value="while_holding_lookup">
                          While holding Shift
                        </option>
                        <option value="never">Never</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Card look
                      </span>
                      <select
                        aria-label="Card look"
                        value={d.cardLook}
                        onChange={(e) =>
                          updateDefaults({
                            cardLook: e.target.value as CardLook,
                          })
                        }
                        className="h-8.5 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                      >
                        <option value="theme">Same as Kyaru</option>
                        <option value="light">Light</option>
                        <option value="dark">Dark</option>
                        <option value="blend">Blend</option>
                        <option value="transparent">Transparent</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m3-on-surface)]">
                        <span>Auto align</span>
                        {isTransparent && (
                          <Eye
                            aria-label="Locked on for transparent card"
                            className="h-3.5 w-3.5 text-[var(--m3-primary)]"
                          />
                        )}
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Auto align"
                        checked={effectiveAutoAlign}
                        disabled={isTransparent}
                        onChange={(e) =>
                          updateDefaults({ autoAlign: e.target.checked })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
                      />
                    </label>

                    {showTextSize && (
                      <label className="flex items-center justify-between gap-3">
                        <span className="font-medium text-[var(--m3-on-surface)]">
                          Text size
                        </span>
                        <select
                          aria-label="Text size"
                          value={d.textSize}
                          onChange={(e) =>
                            updateDefaults({
                              textSize: e.target
                                .value as TexthookerDefaults["textSize"],
                            })
                          }
                          className="h-8.5 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                        >
                          <option value="small">Small</option>
                          <option value="medium">Medium</option>
                          <option value="large">Large</option>
                          <option value="larger">Larger</option>
                        </select>
                      </label>
                    )}

                    {showOpacity && (
                      <label className="flex items-center justify-between gap-3">
                        <span className="font-medium text-[var(--m3-on-surface)]">
                          Background opacity
                        </span>
                        <div className="flex w-48 items-center gap-2.5">
                          <input
                            type="range"
                            aria-label="Background opacity"
                            min={40}
                            max={100}
                            step={5}
                            value={Math.round(d.backgroundOpacity * 100)}
                            onChange={(e) =>
                              updateDefaults({
                                backgroundOpacity:
                                  Number(e.target.value) / 100,
                              })
                            }
                            className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
                          />
                          <span className="w-10 text-right font-mono text-[11px] tabular-nums text-[var(--m3-on-surface-variant)]">
                            {Math.round(d.backgroundOpacity * 100)}%
                          </span>
                        </div>
                      </label>
                    )}
                  </div>
                </section>

                {/* Section 2: Hooking */}
                <section className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                    Hooking
                  </h3>

                  <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Hook automatically
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Hook automatically"
                        checked={d.hookAutomatically}
                        onChange={(e) =>
                          updateDefaults({
                            hookAutomatically: e.target.checked,
                          })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Agent scripts
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Agent scripts"
                        checked={d.agentScripts}
                        onChange={(e) =>
                          updateDefaults({ agentScripts: e.target.checked })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Custom scripts
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Custom scripts"
                        checked={d.customScripts}
                        onChange={(e) =>
                          updateDefaults({ customScripts: e.target.checked })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>
                  </div>
                </section>

                {/* Section 3: Text Cleaning */}
                <section className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                    Text Cleaning
                  </h3>

                  <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
                    <label className="flex items-center justify-between gap-3">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Line delay
                      </span>
                      <div className="flex w-52 items-center gap-2.5">
                        <input
                          type="range"
                          aria-label="Line delay"
                          min={50}
                          max={1200}
                          step={25}
                          value={d.lineDelayMs}
                          onChange={(e) =>
                            updateDefaults({
                              lineDelayMs: Number(e.target.value),
                            })
                          }
                          className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
                        />
                        <span className="w-14 text-right font-mono text-[11px] tabular-nums text-[var(--m3-on-surface-variant)]">
                          {d.lineDelayMs} ms
                        </span>
                      </div>
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Separate speaker names
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Separate speaker names"
                        checked={d.separateSpeakerNames}
                        onChange={(e) =>
                          updateDefaults({
                            separateSpeakerNames: e.target.checked,
                          })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Repeated characters
                      </span>
                      <select
                        aria-label="Repeated characters"
                        value={d.repeatedCharacters}
                        onChange={(e) =>
                          updateDefaults({
                            repeatedCharacters: e.target
                              .value as RepeatHandling,
                          })
                        }
                        className="h-8.5 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                      >
                        <option value="auto">Undo automatically</option>
                        <option value="off">Leave as sent</option>
                        <option value="fixed_2">Each sent twice</option>
                        <option value="fixed_3">3 times</option>
                        <option value="fixed_4">4 times</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Join split lines
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Join split lines"
                        checked={d.joinSplitLines}
                        onChange={(e) =>
                          updateDefaults({ joinSplitLines: e.target.checked })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Remove script codes
                      </span>
                      <input
                        type="checkbox"
                        aria-label="Remove script codes"
                        checked={d.removeScriptCodes}
                        onChange={(e) =>
                          updateDefaults({
                            removeScriptCodes: e.target.checked,
                          })
                        }
                        className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
                      />
                    </label>

                    <div
                      data-processing-pipeline-row="true"
                      className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3"
                    >
                      <span className="font-medium text-[var(--m3-on-surface)]">
                        Processing Pipeline
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowReplacementsModal(true)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                      >
                        <Replace className="h-3.5 w-3.5" />
                        <span>Edit…</span>
                      </button>
                    </div>
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleSave()}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            <span>Save</span>
          </button>
        </div>
      </div>

      {/* Sub-modals for per-game process & replacements */}
      <HookProcessDialog
        open={showProcessDialog}
        services={services}
        source={currentSource}
        windowAppOverride={selectedGame?.appKey ?? null}
        onClose={() => setShowProcessDialog(false)}
        onProcessSelected={(targetProgram) => {
          if (selectedGame) {
            updatePerGame(selectedGame.appKey, (entry) => ({
              ...entry,
              customHookProcess: targetProgram,
            }));
          }
        }}
        onUpdated={() => {
          onHookProcessChanged?.();
        }}
      />

      <ReplacementsModal
        open={showReplacementsModal}
        services={services}
        initialRules={selectedGame ? selectedGame.replacements : undefined}
        onSaveOverride={
          selectedGame
            ? (rules) => {
                updatePerGame(selectedGame.appKey, (entry) => ({
                  ...entry,
                  replacements: rules,
                }));
              }
            : undefined
        }
        onClose={() => setShowReplacementsModal(false)}
      />
    </div>
  );
}
