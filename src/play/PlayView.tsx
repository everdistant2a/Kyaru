import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Cpu,
  Gamepad2,
  Loader2,
  MonitorSmartphone,
  Play,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Square,
  Terminal,
  Unlink,
  X,
} from "lucide-react";
import { CoverImage } from "../library/CoverImage";
import type {
  AppServices,
  HookEngineKind,
  PlayLineEvent,
  PlaySessionSnapshot,
  PlayShelfGame,
} from "../services/types";
import { EngineManagerModal } from "./EngineManagerModal";
import { GameBindModal } from "./GameBindModal";
import { HookWorkbench } from "./HookWorkbench";
import { detectInitialIsLinux } from "./platform";
import { PlayRuntimeModal } from "./PlayRuntimeModal";
import { RemotePlayPlayer } from "./RemotePlayPlayer";

export interface PlayViewProps {
  services: AppServices;
  refreshNonce?: number;
  onTitleChange?: (label: string) => void;
  onShelfMutated?: () => void;
}

const EMPTY_SESSION: PlaySessionSnapshot = {
  generation: 0,
  phase: "idle",
  workUid: null,
  workTitle: null,
  engine: null,
  pid: null,
  selectedThreadKey: null,
  threads: [],
  recentLines: [],
  preloadedModules: [],
  statusMessage: null,
  lastError: null,
  signatureAutoSaved: false,
  captureSourceId: null,
  ocrRegionNorm: null,
  ocrBinarize: false,
  witnessVouchedAtMs: null,
  witnessMissedClicks: 0,
  autoPickNote: null,
  selectedBy: null,
  matchedAgent: null,
};

function formatEngineBadge(engine: HookEngineKind): string {
  switch (engine) {
    case "luna":
      return "LunaHook";
    case "agent":
      return "Agent";
    case "ocr":
      return "OCR Mode";
    case "websocket":
      return "WebSocket";
    case "clipboard":
      return "Clipboard";
  }
}

export function PlayView({
  services,
  refreshNonce = 0,
  onTitleChange,
  onShelfMutated,
}: PlayViewProps) {
  const [games, setGames] = useState<PlayShelfGame[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const [sessionSnapshot, setSessionSnapshot] =
    useState<PlaySessionSnapshot>(EMPTY_SESSION);
  const [showWorkbench, setShowWorkbench] = useState(false);
  const [workbenchGameUid, setWorkbenchGameUid] = useState<string | null>(null);
  const [showRemotePlay, setShowRemotePlay] = useState(false);

  const [showEnginesModal, setShowEnginesModal] = useState(false);
  const [showRuntimeModal, setShowRuntimeModal] = useState(false);
  const [isLinux, setIsLinux] = useState(() => detectInitialIsLinux());
  const [runningWorkUids, setRunningWorkUids] = useState<string[]>([]);
  const [launchingWorkUid, setLaunchingWorkUid] = useState<string | null>(null);
  const [blurNsfwCovers, setBlurNsfwCovers] = useState(false);
  const [bindModalState, setBindModalState] = useState<{
    open: boolean;
    game: PlayShelfGame | null;
  }>({ open: false, game: null });
  const [unbindingWorkUid, setUnbindingWorkUid] = useState<string | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (onTitleChange) {
      onTitleChange("Play");
    } else {
      void services.setWindowTitle("Play");
    }
  }, [onTitleChange, services]);

  const loadShelf = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, running, qol, sysDeps] = await Promise.all([
        services.listPlayShelf(),
        services.listPlayRunningGames?.().catch(() => []) ?? Promise.resolve([]),
        services.getDesktopQolSettings?.().catch(() => null) ??
          Promise.resolve(null),
        services.getPlaySystemDependencies?.().catch(() => null) ??
          Promise.resolve(null),
      ]);
      if (!mountedRef.current) return;
      setGames(list);
      setRunningWorkUids(running);
      if (qol) setBlurNsfwCovers(Boolean(qol.blurNsfwCovers));
      if (sysDeps) setIsLinux(sysDeps.isLinux);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [services]);

  const handleLaunchGame = useCallback(
    async (game: PlayShelfGame) => {
      if (!services.launchPlayGame) return;
      setLaunchingWorkUid(game.workUid);
      setError(null);
      try {
        await services.launchPlayGame(game.workUid, true);
        if (!mountedRef.current) return;
        setRunningWorkUids((prev) =>
          prev.includes(game.workUid) ? prev : [...prev, game.workUid],
        );
        if (game.profile?.autoAttach) {
          setWorkbenchGameUid(game.workUid);
          setShowWorkbench(true);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setLaunchingWorkUid(null);
        }
      }
    },
    [services],
  );

  const handleStopGame = useCallback(
    async (game: PlayShelfGame) => {
      if (!services.stopPlayLaunchedGame) return;
      try {
        await services.stopPlayLaunchedGame(game.workUid);
        if (!mountedRef.current) return;
        setRunningWorkUids((prev) => prev.filter((id) => id !== game.workUid));
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [services],
  );

  useEffect(() => {
    void loadShelf();
  }, [loadShelf, refreshNonce]);

  useEffect(() => {
    let active = true;
    void services
      .getPlaySessionSnapshot()
      .then((snap) => {
        if (!active) return;
        setSessionSnapshot(snap);
        if (snap.phase === "attached" || snap.phase === "starting") {
          setShowWorkbench(true);
        }
      })
      .catch(() => {});

    const unsubSession = services.subscribePlaySession?.((snap) => {
      if (!active) return;
      setSessionSnapshot((prev) => {
        // Preserve any lines delivered via subscribePlayLines if the snapshot didn't include them yet
        if (snap.recentLines.length === 0 && prev.recentLines.length > 0 && snap.generation === prev.generation) {
          return { ...snap, recentLines: prev.recentLines };
        }
        return snap;
      });
    });

    const unsubLines = services.subscribePlayLines?.((line: PlayLineEvent) => {
      if (!active) return;
      setSessionSnapshot((prev) => {
        if (prev.recentLines.some((existing) => existing.lineId === line.lineId)) {
          return prev;
        }
        return {
          ...prev,
          recentLines: [...prev.recentLines.slice(-199), line],
        };
      });
    });

    return () => {
      active = false;
      unsubSession?.();
      unsubLines?.();
    };
  }, [services]);

  const filteredGames = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return games;
    return games.filter((g) => {
      const hay = [
        g.title,
        g.variant,
        g.subcategory,
        g.profile?.exePath ?? "",
        g.profile?.preferredEngine ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [games, searchQuery]);

  const workbenchBoundGame = useMemo(() => {
    const targetUid = workbenchGameUid ?? sessionSnapshot.workUid;
    if (!targetUid) return null;
    return games.find((g) => g.workUid === targetUid) ?? null;
  }, [games, sessionSnapshot.workUid, workbenchGameUid]);

  const isSessionActive =
    sessionSnapshot.phase === "attached" || sessionSnapshot.phase === "starting";

  const handleOpenWorkbenchForGame = (game: PlayShelfGame) => {
    setWorkbenchGameUid(game.workUid);
    setShowWorkbench(true);
  };

  const handleUnbindGame = async (game: PlayShelfGame) => {
    if (!game.profile || unbindingWorkUid) return;
    setUnbindingWorkUid(game.workUid);
    setError(null);
    try {
      await services.deletePlayGameProfile(game.workUid);
      await loadShelf();
      onShelfMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setUnbindingWorkUid(null);
      }
    }
  };

  return (
    <div className="mx-auto w-full max-w-[2200px] space-y-5 px-5 py-6 sm:px-8">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-[var(--m3-on-surface)]">
            Play
          </h1>
          {isSessionActive && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              <span>Hook Active</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setBindModalState({ open: true, game: null })}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add Game</span>
          </button>

          <button
            type="button"
            onClick={() => setShowEnginesModal(true)}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <Cpu className="h-3.5 w-3.5" />
            <span>Hook Engines</span>
          </button>

          {services.kind !== "web" && (
            <button
              type="button"
              onClick={() => setShowRuntimeModal(true)}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              {isLinux ? (
                <SlidersHorizontal className="h-3.5 w-3.5" />
              ) : (
                <Gamepad2 className="h-3.5 w-3.5" />
              )}
              <span>{isLinux ? "Runtime & Settings" : "Emulators"}</span>
            </button>
          )}

          <button
            type="button"
            aria-pressed={showWorkbench}
            onClick={() => setShowWorkbench((v) => !v)}
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-4 text-xs font-semibold transition cursor-pointer ${
              showWorkbench
                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>Hook Workbench</span>
          </button>

          <button
            type="button"
            aria-pressed={showRemotePlay}
            onClick={() => setShowRemotePlay((v) => !v)}
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-4 text-xs font-semibold transition cursor-pointer ${
              showRemotePlay
                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <MonitorSmartphone className="h-3.5 w-3.5" />
            <span>Remote Play</span>
          </button>
        </div>
      </header>

      {/* Search Row */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative flex min-w-[220px] max-w-md flex-1 items-center">
          <Search className="pointer-events-none absolute left-3.5 h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search visual novels & games..."
            className="h-9 w-full rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] pl-9 pr-16 text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none"
          />
          <div className="absolute right-2 flex items-center gap-1">
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <span className="m3-display-num rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
              {filteredGames.length}
            </span>
          </div>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300"
        >
          {error}
        </div>
      )}

      {/* Remote Play Client Player */}
      {showRemotePlay && (
        <RemotePlayPlayer
          services={services}
          workUid={workbenchBoundGame?.workUid ?? sessionSnapshot.workUid}
          workTitle={workbenchBoundGame?.title ?? sessionSnapshot.workTitle}
          recentLines={sessionSnapshot.recentLines}
          onClose={() => setShowRemotePlay(false)}
        />
      )}

      {/* Active Hook Workbench */}
      {showWorkbench && (
        <HookWorkbench
          services={services}
          snapshot={sessionSnapshot}
          shelfGames={games}
          boundGame={workbenchBoundGame}
          onSnapshotChange={setSessionSnapshot}
          onClose={() => setShowWorkbench(false)}
        />
      )}

      {/* Stat-Free Play Shelf Grid */}
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--m3-on-surface-variant)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading Play shelf…</span>
        </div>
      ) : filteredGames.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-[var(--border-subtle)] bg-[var(--m3-surface-low)]/60 px-6 py-16 text-center">
          <Gamepad2 className="mb-3 h-10 w-10 text-[var(--m3-on-surface-variant)]/50" />
          <p className="text-sm font-semibold text-[var(--m3-on-surface)]">
            {games.length === 0
              ? "No visual novels or games on your Play shelf yet"
              : "No games match your search"}
          </p>
          <p className="mt-1 max-w-md text-xs text-[var(--m3-on-surface-variant)]">
            {games.length === 0
              ? "Add a game to configure its Wine/Proton/native launcher and attach LunaHook or Agent."
              : "Try clearing your search query or adding a new game."}
          </p>
          {games.length === 0 && (
            <button
              type="button"
              onClick={() => setBindModalState({ open: true, game: null })}
              className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Game</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {filteredGames.map((game) => {
            const engineLabel = game.profile
              ? formatEngineBadge(game.profile.preferredEngine)
              : null;
            const isUnbinding = unbindingWorkUid === game.workUid;

            return (
              <article
                key={game.workUid}
                data-play-work-uid={game.workUid}
                className="group flex flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] shadow-sm transition hover:border-[var(--m3-primary)]/60"
              >
                <div className="relative aspect-[5/7] w-full overflow-hidden bg-[var(--m3-surface-high)]">
                  <CoverImage
                    services={services}
                    sha256={game.coverBlobSha256}
                    title={game.title}
                    blurNsfw={blurNsfwCovers && Boolean(game.isNsfw)}
                    roundedClassName="rounded-none"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />

                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />

                  <span className="absolute left-3 top-3 rounded-full bg-black/70 px-2.5 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm">
                    {game.subcategory}
                  </span>

                  {engineLabel ? (
                    <span className="absolute right-3 top-3 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)] shadow-xs">
                      {engineLabel}
                    </span>
                  ) : (
                    <span className="absolute right-3 top-3 rounded-full bg-black/65 px-2.5 py-0.5 text-[10px] font-medium text-white/80 backdrop-blur-sm">
                      Unbound
                    </span>
                  )}
                </div>

                <div className="flex flex-1 flex-col justify-between gap-3 p-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-baseline gap-1.5">
                      <h2 className="truncate text-sm font-semibold text-[var(--m3-on-surface)]">
                        {game.title}
                      </h2>
                      {game.variant && (
                        <span className="shrink-0 rounded-md bg-[var(--m3-surface-high)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                          {game.variant}
                        </span>
                      )}
                    </div>

                    {game.profile?.exePath ? (
                      <p
                        title={game.profile.exePath}
                        className="truncate font-mono text-[11px] text-[var(--m3-on-surface-variant)]"
                      >
                        {game.profile.managedPrefix
                          ? `[${game.profile.managedPrefix}] ${game.profile.exePath}`
                          : game.profile.exePath}
                      </p>
                    ) : (
                      <p className="text-[11px] text-[var(--m3-on-surface-variant)]">
                        No executable bound yet
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {services.kind !== "web" &&
                    game.bound &&
                    services.launchPlayGame &&
                    (game.profile?.exePath || game.profile?.steamAppId) ? (
                      runningWorkUids.includes(game.workUid) ? (
                        <button
                          type="button"
                          onClick={() => void handleStopGame(game)}
                          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-rose-600 px-3 text-xs font-semibold text-white transition hover:bg-rose-500 cursor-pointer"
                        >
                          <Square className="h-3 w-3" />
                          <span>Stop</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={launchingWorkUid === game.workUid}
                          onClick={() => void handleLaunchGame(game)}
                          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                        >
                          {launchingWorkUid === game.workUid ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          <span>Launch</span>
                        </button>
                      )
                    ) : null}

                    <button
                      type="button"
                      onClick={() => handleOpenWorkbenchForGame(game)}
                      className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-semibold transition cursor-pointer ${
                        services.kind !== "web" &&
                        game.bound &&
                        services.launchPlayGame &&
                        (game.profile?.exePath || game.profile?.steamAppId)
                          ? "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                          : "flex-1 bg-[var(--m3-primary)] text-[var(--m3-on-primary)] hover:opacity-90"
                      }`}
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>
                        {services.kind !== "web" &&
                        game.bound &&
                        services.launchPlayGame &&
                        (game.profile?.exePath || game.profile?.steamAppId)
                          ? "Hook"
                          : "Play / Hook"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setBindModalState({ open: true, game })}
                      aria-label={`Configure ${game.title}`}
                      className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                    >
                      <Settings2 className="h-3.5 w-3.5" />
                      <span>Configure</span>
                    </button>

                    {game.profile && (
                      <button
                        type="button"
                        disabled={isUnbinding}
                        onClick={() => void handleUnbindGame(game)}
                        aria-label={`Unbind ${game.title}`}
                        className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-45 cursor-pointer"
                      >
                        {isUnbinding ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Unlink className="h-3.5 w-3.5" />
                        )}
                        <span>Unbind</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <EngineManagerModal
        open={showEnginesModal}
        services={services}
        onClose={() => setShowEnginesModal(false)}
      />

      <PlayRuntimeModal
        open={showRuntimeModal}
        services={services}
        onClose={() => setShowRuntimeModal(false)}
        onMutated={() => void loadShelf()}
      />

      <GameBindModal
        open={bindModalState.open}
        services={services}
        initialGame={bindModalState.game}
        onClose={() => setBindModalState({ open: false, game: null })}
        onSaved={() => {
          void loadShelf();
          onShelfMutated?.();
        }}
      />
    </div>
  );
}
