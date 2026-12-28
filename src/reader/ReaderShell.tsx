import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileAudio,
  Film,
  FolderOpen,
  Images,
  Radio,
} from "lucide-react";
import { formatDuration } from "../dashboard/formatters";
import type {
  AppServices,
  LiveStatsSnapshot,
  MediaAssetInfo,
  Unit,
  UnitReaderProgress,
  WorkDetail,
} from "../services/types";
import { HoshiEpubReader } from "./epub/HoshiEpubReader";
import { MangaReader } from "./manga/MangaReader";
import { VideoPlayer } from "../watch/VideoPlayer";
import { MediaAssetBindModal } from "./MediaAssetBindModal";
import {
  computePercentComplete,
  formatTimestampSeconds,
  getMediaBadgeLabel,
  inferAssetKindFromName,
  inferSurfaceForWorkAndAsset,
  parseUnitReaderProgress,
  type ReaderSurface,
} from "./progress";

export interface ReaderShellProps {
  services: AppServices;
  workUid: string;
  unitUid: string;
  onClose: () => void;
  onSelectUnit: (unitUid: string, nextWorkUid?: string) => void;
  onOpenJimakuSettings?: () => void;
  onOpenAnkiSettings?: () => void;
}

export function ReaderShell({
  services,
  workUid,
  unitUid,
  onClose,
  onSelectUnit,
  onOpenJimakuSettings,
  onOpenAnkiSettings,
}: ReaderShellProps) {
  const [detail, setDetail] = useState<WorkDetail | null>(null);
  const [assetInfo, setAssetInfo] = useState<MediaAssetInfo | null>(null);
  const [progress, setProgress] = useState<UnitReaderProgress>(() =>
    parseUnitReaderProgress("{}"),
  );
  const [liveStats, setLiveStats] = useState<LiveStatsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showBindModal, setShowBindModal] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Audio playback ref & state
  const mediaRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [mediaLoadError, setMediaLoadError] = useState<string | null>(null);
  const [initialSeekApplied, setInitialSeekApplied] = useState(false);
  const [resolvedMediaStreamUrl, setResolvedMediaStreamUrl] = useState<string | null>(
    null,
  );

  const progressRef = useRef<UnitReaderProgress>(progress);
  progressRef.current = progress;
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const loadedUnitUidRef = useRef<string | null>(null);

  const unit: Unit | null = useMemo(
    () => detail?.units.find((u) => u.uid === unitUid) ?? null,
    [detail, unitUid],
  );

  const surface: ReaderSurface = useMemo(() => {
    if (!detail) return "epub";
    const assetKind =
      assetInfo?.assetKind ?? inferAssetKindFromName(unit?.mediaAssetUri);
    return inferSurfaceForWorkAndAsset(
      detail.work.category,
      detail.work.subcategory,
      assetKind,
    );
  }, [detail, assetInfo?.assetKind, unit?.mediaAssetUri]);

  const sortedUnits = useMemo(() => {
    if (!detail) return [];
    const siblingEntries = detail.seriesUnits ?? [];
    if (siblingEntries.length > 1) {
      const distinctWorkUids = new Set(siblingEntries.map((s) => s.workUid));
      if (distinctWorkUids.size > 1) {
        const filtered = siblingEntries.filter((entry) => {
          if (entry.unit.uid === unitUid) return true;
          const uri = entry.unit.mediaAssetUri?.trim();
          if (!uri) return false;
          const entryKind = inferAssetKindFromName(uri);
          const entrySurface = inferSurfaceForWorkAndAsset(
            detail.work.category,
            detail.work.subcategory,
            entryKind,
          );
          if (surface === "manga") {
            return (
              entrySurface === "manga" || /\.(cbz|zip|mokuro)$/i.test(uri)
            );
          }
          return entrySurface === surface;
        });
        if (filtered.length > 1) {
          return filtered.map((entry): Unit => ({
            ...entry.unit,
            numberLabel:
              entry.seriesLabel.trim() ||
              entry.unit.numberLabel ||
              (entry.seriesOrder !== null ? String(entry.seriesOrder) : ""),
            title: entry.unit.title.trim() || entry.workTitle,
          }));
        }
      }
    }
    return [...detail.units].sort((a, b) => a.sortIndex - b.sortIndex);
  }, [detail, surface, unitUid]);

  const unitIdx = sortedUnits.findIndex((u) => u.uid === unitUid);
  const prevUnit = unitIdx > 0 ? sortedUnits[unitIdx - 1] : null;
  const nextUnit =
    unitIdx >= 0 && unitIdx + 1 < sortedUnits.length
      ? sortedUnits[unitIdx + 1]
      : null;

  const fallbackStreamUrl = useMemo(() => {
    if (!unit) return null;
    return services.resolveUnitMediaStreamUrl(
      unit.uid,
      assetInfo?.mediaAssetUri ?? unit.mediaAssetUri,
    );
  }, [services, unit, assetInfo?.mediaAssetUri]);

  const activeUnitUid = unit?.uid ?? null;
  const activeMediaAssetUri =
    assetInfo?.mediaAssetUri ?? unit?.mediaAssetUri ?? null;
  const effectiveVideoMediaUri =
    unit?.mediaAssetUri ||
    (assetInfo?.exists && assetInfo.mediaAssetUri ? assetInfo.mediaAssetUri : null);
  const needsShellAudioStream = Boolean(
    !loading &&
      activeUnitUid &&
      assetInfo?.exists &&
      surface === "audio",
  );

  useEffect(() => {
    if (!needsShellAudioStream || !activeUnitUid) {
      setResolvedMediaStreamUrl(null);
      return;
    }
    let active = true;
    setResolvedMediaStreamUrl(null);
    setMediaLoadError(null);
    void services
      .resolveUnitVideoStream(activeUnitUid)
      .then((res) => {
        if (!active) return;
        const nextUrl = res.streamUrl.trim();
        if (nextUrl) {
          setResolvedMediaStreamUrl(nextUrl);
        } else {
          setResolvedMediaStreamUrl(
            services.resolveUnitMediaStreamUrl(activeUnitUid, activeMediaAssetUri),
          );
        }
      })
      .catch((err) => {
        if (!active) return;
        setResolvedMediaStreamUrl(null);
        setMediaLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [
    needsShellAudioStream,
    services,
    activeUnitUid,
    activeMediaAssetUri,
    reloadNonce,
  ]);

  const streamUrl = needsShellAudioStream
    ? resolvedMediaStreamUrl
    : fallbackStreamUrl;

  const hasReadableEpub =
    surface === "epub" &&
    Boolean(
      assetInfo &&
        assetInfo.exists &&
        (assetInfo.sourceKind === "managed" ||
          assetInfo.sourceKind === "local_path"),
    );
  const hasReadableManga =
    surface === "manga" &&
    Boolean(
      assetInfo &&
        assetInfo.exists &&
        (assetInfo.sourceKind === "managed" ||
          assetInfo.sourceKind === "local_path") &&
        /\.(cbz|zip|mokuro)$/i.test(
          assetInfo.mediaAssetUri ??
            unit?.mediaAssetUri ??
            assetInfo.fileName ??
            "",
        ),
    );
  const hasReadableVideo =
    surface === "video" &&
    (Boolean(effectiveVideoMediaUri) || Boolean(assetInfo?.exists));

  const flushProgress = useCallback(
    async (
      targetUnitUid: string,
      opts?: { markOpened?: boolean; autoSetOngoing?: boolean },
    ) => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (!dirtyRef.current && !opts?.markOpened) return;
      dirtyRef.current = false;
      setSaving(true);
      try {
        const updatedUnit = await services.saveUnitReaderProgress({
          unitUid: targetUnitUid,
          progress: progressRef.current,
          markOpened: opts?.markOpened ?? false,
          autoSetOngoing: opts?.autoSetOngoing ?? true,
        });
        setLastSavedAt(Date.now());
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                units: prev.units.map((u) =>
                  u.uid === updatedUnit.uid ? updatedUnit : u,
                ),
              }
            : prev,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [services],
  );

  const scheduleProgressUpdate = useCallback(
    (
      updater: (prev: UnitReaderProgress) => UnitReaderProgress,
      explicitPercent?: number,
    ) => {
      setProgress((prev) => {
        const next = updater(prev);
        next.activeSurface = surface;
        next.percentComplete =
          typeof explicitPercent === "number" && Number.isFinite(explicitPercent)
            ? Math.max(0, Math.min(100, explicitPercent))
            : computePercentComplete({
                ...next,
                percentComplete: 0,
              });
        progressRef.current = next;
        return next;
      });
      dirtyRef.current = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        void flushProgress(unitUid, { autoSetOngoing: true });
      }, 600);
    },
    [flushProgress, surface, unitUid],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setMediaLoadError(null);
    setInitialSeekApplied(false);
    setIsPlaying(false);

    Promise.all([
      services.getWorkDetail(workUid),
      services.inspectUnitMediaAsset(unitUid),
      services.getLiveStats(),
    ])
      .then(([workDetail, info, live]) => {
        if (!active) return;
        setDetail(workDetail);
        setAssetInfo(info);
        setLiveStats(live);
        void services.setWindowTitle(workDetail.work.title);

        const targetUnit = workDetail.units.find((u) => u.uid === unitUid);
        const parsed = parseUnitReaderProgress(targetUnit?.readerProgressJson);
        const resolvedKind =
          info.assetKind ?? inferAssetKindFromName(targetUnit?.mediaAssetUri);
        const initialSurface = inferSurfaceForWorkAndAsset(
          workDetail.work.category,
          workDetail.work.subcategory,
          resolvedKind,
        );
        const initialized: UnitReaderProgress = {
          ...parsed,
          activeSurface: initialSurface,
          epub:
            parsed.epub ??
            (initialSurface === "epub"
              ? {
                  bookmark: {
                    chapterIndex: 0,
                    progress: 0,
                    characterCount: 0,
                  },
                  highlights: [],
                }
              : null),
          manga:
            parsed.manga ??
            (initialSurface === "manga"
              ? {
                  currentPage: 1,
                  totalPages: targetUnit?.pageCount || 1,
                  pageMode: "single",
                  readingDirection: "rtl",
                }
              : null),
          playback:
            parsed.playback ??
            (initialSurface === "video" || initialSurface === "audio"
              ? {
                  positionSeconds: 0,
                  durationSeconds: targetUnit?.durationSeconds || 0,
                  playbackRate: 1.0,
                }
              : null),
        };
        setProgress(initialized);
        progressRef.current = initialized;
        loadedUnitUidRef.current = unitUid;

        // Touch lastOpenedAt so Continue Immersion picks up this unit cleanly
        dirtyRef.current = false;
        void services
          .saveUnitReaderProgress({
            unitUid,
            progress: initialized,
            markOpened: true,
            autoSetOngoing: false,
          })
          .catch(() => {});
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (loadedUnitUidRef.current && dirtyRef.current) {
        void flushProgress(loadedUnitUidRef.current, { autoSetOngoing: true });
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [services, workUid, unitUid, flushProgress]);

  useEffect(() => {
    let unsub: (() => void) | null = null;
    services
      .subscribeLiveStats((snap) => {
        setLiveStats(snap);
      })
      .then((fn) => {
        unsub = fn;
      })
      .catch(() => {});
    return () => {
      if (unsub) unsub();
    };
  }, [services]);

  // Emit focus/unfocus telemetry breaks cleanly while reader is active
  useEffect(() => {
    const handleUnfocus = () => {
      if (dirtyRef.current) {
        void flushProgress(unitUid, { autoSetOngoing: true });
      }
      void services
        .ingestBreakEvent({
          kind: "window_unfocus",
          workUid,
        })
        .catch(() => {});
    };
    const handleVisibility = () => {
      if (document.hidden) {
        handleUnfocus();
      }
    };
    window.addEventListener("blur", handleUnfocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("blur", handleUnfocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [services, workUid, unitUid, flushProgress]);

  // 5-second playback heartbeat for Audio units while playing + focused
  useEffect(() => {
    if (!isPlaying || !detail || surface !== "audio") {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const el = mediaRef.current;
      const rate = el?.playbackRate && el.playbackRate > 0 ? el.playbackRate : 1;
      void services
        .ingestHeartbeat({
          workUid,
          unitUid,
          category: detail.work.category,
          wallDeltaMs: 5000,
          mediaDurationDeltaMs: Math.round(5000 * rate),
          playbackSpeed: rate,
          paused: false,
          focused: true,
        })
        .then(setLiveStats)
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [isPlaying, detail, surface, services, workUid, unitUid]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onSelectUnitRef = useRef(onSelectUnit);
  onSelectUnitRef.current = onSelectUnit;

  const handleCloseShell = useCallback(async () => {
    await flushProgress(unitUid, { autoSetOngoing: true });
    onCloseRef.current();
  }, [flushProgress, unitUid]);

  const handleSwitchUnit = useCallback(
    async (targetUnitUid: string, targetWorkUid?: string) => {
      if (targetUnitUid === unitUid) return;
      await flushProgress(unitUid, { autoSetOngoing: true });
      const resolvedWorkUid =
        targetWorkUid ??
        sortedUnits.find((u) => u.uid === targetUnitUid)?.workUid ??
        workUid;
      onSelectUnitRef.current(targetUnitUid, resolvedWorkUid);
    },
    [flushProgress, sortedUnits, unitUid, workUid],
  );

  const handleFlushCurrentProgress = useCallback(
    () => flushProgress(unitUid, { autoSetOngoing: true }),
    [flushProgress, unitUid],
  );

  const handleOpenBindModal = useCallback(() => {
    setShowBindModal(true);
  }, []);

  const handleBackFromChild = useCallback(() => {
    void handleCloseShell();
  }, [handleCloseShell]);

  const handleSelectUnitFromChild = useCallback(
    (nextUid: string, nextWorkUid?: string) => {
      void handleSwitchUnit(nextUid, nextWorkUid);
    },
    [handleSwitchUnit],
  );

  const handleUpdateEpubProgress = useCallback(
    (
      epubUpdater: (
        prev: NonNullable<UnitReaderProgress["epub"]>,
      ) => NonNullable<UnitReaderProgress["epub"]>,
      bookPct?: number,
    ) => {
      scheduleProgressUpdate(
        (prev) => ({
          ...prev,
          epub: epubUpdater(prev.epub ?? { highlights: [] }),
        }),
        bookPct,
      );
    },
    [scheduleProgressUpdate],
  );

  const fallbackUnitPages = unit?.pageCount || 1;
  const handleUpdateMangaProgress = useCallback(
    (
      mangaUpdater: (
        prev: NonNullable<UnitReaderProgress["manga"]>,
      ) => NonNullable<UnitReaderProgress["manga"]>,
      volPct?: number,
    ) => {
      scheduleProgressUpdate(
        (prev) => ({
          ...prev,
          manga: mangaUpdater(
            prev.manga ?? {
              currentPage: 1,
              totalPages: fallbackUnitPages,
              pageMode: "spread",
              readingDirection: "rtl",
            },
          ),
        }),
        volPct,
      );
    },
    [fallbackUnitPages, scheduleProgressUpdate],
  );

  const handleSavePlayback = useCallback(
    (
      playback: NonNullable<UnitReaderProgress["playback"]>,
      pctValue?: number,
    ) => {
      scheduleProgressUpdate(
        (prev) => ({
          ...prev,
          activeSurface: "video",
          playback,
        }),
        pctValue,
      );
    },
    [scheduleProgressUpdate],
  );

  const handleCloseVideoPlayer = useCallback(() => {
    void flushProgress(unitUid, { autoSetOngoing: true }).finally(() =>
      onCloseRef.current(),
    );
  }, [flushProgress, unitUid]);

  const handleSelectVideoUnit = useCallback(
    (nextUid: string, nextWorkUid?: string) => {
      void handleSwitchUnit(nextUid, nextWorkUid);
    },
    [handleSwitchUnit],
  );

  const SurfaceIcon =
    surface === "video"
      ? Film
      : surface === "audio"
        ? FileAudio
        : surface === "manga"
          ? Images
          : BookOpen;

  const badgeExt = getMediaBadgeLabel(assetInfo?.mediaAssetUri ?? unit?.mediaAssetUri);
  const pct = computePercentComplete(progress);
  const backLabel = surface === "video" ? "Back to Watch" : "Back to Bookshelf";
  const hasReadyAsset = Boolean(
    assetInfo && assetInfo.sourceKind !== "none" && assetInfo.exists,
  );

  const handleBindModalUnitUpdated = useCallback(
    (
      updatedUnit: Pick<Unit, "uid" | "mediaAssetUri" | "mediaAssetSha256">,
      nextInfo?: MediaAssetInfo,
    ) => {
      if (nextInfo) setAssetInfo(nextInfo);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              units: prev.units.map((u) =>
                u.uid === updatedUnit.uid
                  ? {
                      ...u,
                      mediaAssetUri: updatedUnit.mediaAssetUri,
                      mediaAssetSha256: updatedUnit.mediaAssetSha256,
                      updatedAt: Date.now(),
                    }
                  : u,
              ),
            }
          : prev,
      );
      setMediaLoadError(null);
      setInitialSeekApplied(false);
      setReloadNonce((n) => n + 1);
    },
    [],
  );

  const bindModalElement =
    showBindModal && detail && unit ? (
      <MediaAssetBindModal
        services={services}
        work={detail.work}
        unit={unit}
        onClose={() => setShowBindModal(false)}
        onUnitUpdated={handleBindModalUnitUpdated}
      />
    ) : null;

  if (!loading && detail && unit && surface === "epub" && hasReadableEpub) {
    return (
      <div className="relative h-full w-full overflow-hidden">
        <HoshiEpubReader
          services={services}
          workUid={workUid}
          workCategory={detail.work.category}
          workSubcategory={detail.work.subcategory}
          unit={unit}
          epubProgress={progress.epub}
          onUpdateEpubProgress={handleUpdateEpubProgress}
          onFlushProgress={handleFlushCurrentProgress}
          onLiveStats={setLiveStats}
          onBack={handleBackFromChild}
          liveStats={liveStats}
          assetInfo={assetInfo}
          sortedUnits={sortedUnits}
          onSelectUnit={handleSelectUnitFromChild}
          onOpenBindModal={handleOpenBindModal}
        />
        {bindModalElement}
      </div>
    );
  }

  if (!loading && detail && unit && surface === "manga" && hasReadableManga) {
    return (
      <div className="relative h-full w-full overflow-hidden">
        <MangaReader
          services={services}
          workUid={workUid}
          workCategory={detail.work.category}
          workSubcategory={detail.work.subcategory}
          unit={unit}
          mangaProgress={progress.manga}
          onUpdateMangaProgress={handleUpdateMangaProgress}
          onFlushProgress={handleFlushCurrentProgress}
          onLiveStats={setLiveStats}
          onBack={handleBackFromChild}
          liveStats={liveStats}
          assetInfo={assetInfo}
          sortedUnits={sortedUnits}
          onSelectUnit={handleSelectUnitFromChild}
          onOpenBindModal={handleOpenBindModal}
          reloadNonce={reloadNonce}
        />
        {bindModalElement}
      </div>
    );
  }

  if (!loading && detail && unit && hasReadableVideo) {
    const effectiveUnit =
      effectiveVideoMediaUri && unit.mediaAssetUri !== effectiveVideoMediaUri
        ? { ...unit, mediaAssetUri: effectiveVideoMediaUri }
        : unit;
    return (
      <div
        data-native-video-cutout="true"
        className="relative h-full w-full overflow-hidden"
      >
        <VideoPlayer
          services={services}
          workUid={workUid}
          workTitle={detail.work.title}
          workCategory={detail.work.category}
          workSubcategory={detail.work.subcategory}
          unit={effectiveUnit}
          initialPlayback={progress.playback}
          prevUnit={prevUnit}
          nextUnit={nextUnit}
          onSelectUnit={handleSelectVideoUnit}
          onSavePlayback={handleSavePlayback}
          onLiveStats={setLiveStats}
          onClose={handleCloseVideoPlayer}
          onOpenJimakuSettings={onOpenJimakuSettings}
          onOpenAnkiSettings={onOpenAnkiSettings}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-[var(--m3-surface)] text-[var(--m3-on-surface)]">
      {/* Immersive Top App Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--m3-outline-variant)] bg-[var(--m3-surface-lowest)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => void handleCloseShell()}
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 py-1.5 text-xs font-semibold text-[var(--m3-on-surface)] hover:bg-[var(--m3-primary-container)] hover:text-[var(--m3-on-primary-container)] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            {backLabel}
          </button>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <SurfaceIcon className="h-4 w-4 shrink-0 text-[var(--m3-primary)]" />
              <h1 className="truncate text-sm font-bold">
                {detail?.work.title ?? "Loading..."}
              </h1>
              {badgeExt && (
                <span className="rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-bold uppercase text-[var(--m3-on-primary-container)]">
                  {badgeExt}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--m3-on-surface-variant)]">
              <span>
                {detail?.work.category} · {detail?.work.subcategory}
              </span>
              <span>· {Math.round(pct)}%</span>
              {saving && <span className="text-[var(--m3-primary)]">Saving progress…</span>}
              {!saving && lastSavedAt && (
                <span>
                  Saved {new Date(lastSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Unit Selector & Live Session Telemetry Pill */}
        <div className="flex flex-wrap items-center gap-2">
          {liveStats?.activeSessionUid && liveStats.activeWorkUid === workUid && (
            <div className="inline-flex items-center gap-2 rounded-full bg-[var(--m3-primary-container)] px-3 py-1 text-[11px] font-medium text-[var(--m3-on-primary-container)]">
              <Radio className="h-3.5 w-3.5 animate-pulse text-[var(--m3-primary)]" />
              <span>{formatDuration(liveStats.activeReadingSeconds)}</span>
              {liveStats.charactersRead > 0 && (
                <span>· {liveStats.charactersRead.toLocaleString()} ch</span>
              )}
              {liveStats.liveCph > 0 && (
                <span>· {Math.round(liveStats.liveCph).toLocaleString()} cph</span>
              )}
              {liveStats.livePph > 0 && (
                <span>· {Math.round(liveStats.livePph).toLocaleString()} pph</span>
              )}
            </div>
          )}

          {sortedUnits.length > 0 && (
            <div className="flex items-center gap-1 rounded-full border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-high)] px-1.5 py-0.5">
              <button
                type="button"
                disabled={!prevUnit}
                onClick={() =>
                  prevUnit && void handleSwitchUnit(prevUnit.uid, prevUnit.workUid)
                }
                title="Previous unit"
                className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-lowest)] disabled:opacity-35 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <select
                value={unitUid}
                onChange={(e) => {
                  const picked = sortedUnits.find(
                    (u) => u.uid === e.target.value,
                  );
                  void handleSwitchUnit(e.target.value, picked?.workUid);
                }}
                aria-label="Select unit"
                className="max-w-[200px] bg-transparent text-xs font-medium text-[var(--m3-on-surface)] focus:outline-none"
              >
                {sortedUnits.map((u) => (
                  <option key={u.uid} value={u.uid}>
                    {u.numberLabel ? `#${u.numberLabel} ` : ""}
                    {u.title || u.unitKind}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!nextUnit}
                onClick={() =>
                  nextUnit && void handleSwitchUnit(nextUnit.uid, nextUnit.workUid)
                }
                title="Next unit"
                className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-lowest)] disabled:opacity-35 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}

          {unit && hasReadyAsset && (
            <button
              type="button"
              onClick={() => setShowBindModal(true)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-high)] px-3 py-1.5 text-xs font-semibold hover:bg-[var(--m3-primary-container)] cursor-pointer"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Manage Asset
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="mx-6 mt-4 rounded-2xl bg-[var(--m3-error)]/15 px-4 py-2.5 text-xs text-[var(--m3-error)]">
          {error}
        </div>
      )}

      {/* Fallback Workspace: Unbound / Missing Asset States & Audio Player */}
      <div className="flex-1 overflow-y-auto p-6">
        {loading || !detail || !unit ? (
          <div className="flex h-64 items-center justify-center text-sm text-[var(--m3-on-surface-variant)]">
            Opening unit workspace…
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4">
            {(!assetInfo || assetInfo.sourceKind === "none") && (
              <div className="m3-card-20 border border-dashed border-[var(--m3-outline-variant)] bg-[var(--m3-surface-lowest)] p-8 text-center">
                <SurfaceIcon className="mx-auto h-10 w-10 text-[var(--m3-primary)]" />
                <h2 className="mt-3 text-base font-bold">
                  No media asset bound to this unit yet
                </h2>
                <p className="mx-auto mt-1 max-w-md text-xs text-[var(--m3-on-surface-variant)]">
                  Bind a local file in-place or upload into managed storage to open this unit in the reader or player.
                </p>
                <button
                  type="button"
                  onClick={() => setShowBindModal(true)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 py-2 text-xs font-semibold text-[var(--m3-on-primary)] hover:opacity-90 cursor-pointer"
                >
                  <FolderOpen className="h-4 w-4" />
                  Bind or Upload Media
                </button>
              </div>
            )}

            {assetInfo && assetInfo.sourceKind !== "none" && !assetInfo.exists && (
              <div className="m3-card-16 flex items-center justify-between gap-3 border border-[var(--m3-warning)]/50 bg-[var(--m3-secondary-container)] p-4 text-xs text-[var(--m3-on-secondary-container)]">
                <div className="flex items-center gap-2.5">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-[var(--m3-warning)]" />
                  <div>
                    <div className="font-semibold">
                      Bound media file is missing at its previous path
                    </div>
                    <div className="font-mono text-xs opacity-85">
                      {assetInfo.mediaAssetUri}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowBindModal(true)}
                  className="shrink-0 rounded-full bg-[var(--m3-primary)] px-3 py-1 font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                >
                  Relink
                </button>
              </div>
            )}

            {assetInfo?.exists && surface === "epub" && !hasReadableEpub && (
              <div className="m3-card-16 flex items-center justify-between gap-3 border border-[var(--m3-warning)]/40 bg-[var(--m3-secondary-container)] p-4 text-xs text-[var(--m3-on-secondary-container)]">
                <span>
                  Remote URLs cannot be unpacked into the EPUB reader directly. Bind a local or uploaded .epub archive instead.
                </span>
                <button
                  type="button"
                  onClick={() => setShowBindModal(true)}
                  className="shrink-0 rounded-full bg-[var(--m3-primary)] px-3 py-1 font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                >
                  Rebind File
                </button>
              </div>
            )}

            {assetInfo?.exists && surface === "manga" && !hasReadableManga && (
              <div className="m3-card-16 flex items-center justify-between gap-3 border border-[var(--m3-warning)]/40 bg-[var(--m3-secondary-container)] p-4 text-xs text-[var(--m3-on-secondary-container)]">
                <span>
                  This bound file is not a supported manga archive (.cbz, .zip, or .mokuro). Bind a supported archive to open it in the manga reader.
                </span>
                <button
                  type="button"
                  onClick={() => setShowBindModal(true)}
                  className="shrink-0 rounded-full bg-[var(--m3-primary)] px-3 py-1 font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                >
                  Rebind File
                </button>
              </div>
            )}

            {/* Audio Player Surface */}
            {surface === "audio" &&
              (streamUrl || mediaLoadError) &&
              assetInfo?.exists && (
                <div className="m3-card-20 overflow-hidden border border-[var(--m3-outline-variant)] bg-[var(--m3-surface-lowest)]">
                  {streamUrl && (
                    <div className="p-6 text-[var(--m3-on-surface)]">
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-sm font-semibold">
                          {assetInfo.fileName ?? unit.title}
                        </span>
                        <span className="text-xs text-[var(--m3-on-surface-variant)]">
                          {formatTimestampSeconds(
                            progress.playback?.positionSeconds ?? 0,
                          )}{" "}
                          /{" "}
                          {formatTimestampSeconds(
                            progress.playback?.durationSeconds ??
                              unit.durationSeconds,
                          )}
                        </span>
                      </div>
                      <audio
                        ref={mediaRef}
                        key={streamUrl}
                        src={streamUrl}
                        controls
                        className="w-full"
                        onLoadedMetadata={(e) => {
                          const el = e.currentTarget;
                          if (!initialSeekApplied && progress.playback) {
                            if (
                              progress.playback.positionSeconds > 0 &&
                              Number.isFinite(el.duration) &&
                              progress.playback.positionSeconds < el.duration - 1
                            ) {
                              el.currentTime = progress.playback.positionSeconds;
                            }
                            el.playbackRate = progress.playback.playbackRate || 1;
                            setInitialSeekApplied(true);
                          }
                        }}
                        onPlay={() => {
                          setIsPlaying(true);
                          setMediaLoadError(null);
                        }}
                        onPause={() => {
                          setIsPlaying(false);
                          void services
                            .ingestBreakEvent({ kind: "pause", workUid })
                            .catch(() => {});
                          void flushProgress(unitUid, { autoSetOngoing: true });
                        }}
                        onTimeUpdate={(e) => {
                          const el = e.currentTarget;
                          scheduleProgressUpdate((prev) => ({
                            ...prev,
                            playback: {
                              positionSeconds: el.currentTime,
                              durationSeconds:
                                Number.isFinite(el.duration) && el.duration > 0
                                  ? el.duration
                                  : prev.playback?.durationSeconds ??
                                    unit.durationSeconds,
                              playbackRate: el.playbackRate,
                            },
                          }));
                        }}
                        onError={() =>
                          setMediaLoadError(
                            "Audio element could not decode this stream in the current runtime.",
                          )
                        }
                      />
                    </div>
                  )}
                  {mediaLoadError && (
                    <div className="border-t border-[var(--m3-warning)]/40 bg-[var(--m3-secondary-container)] px-4 py-2.5 text-xs text-[var(--m3-on-secondary-container)]">
                      {mediaLoadError}
                    </div>
                  )}
                </div>
              )}
          </div>
        )}
      </div>

      {bindModalElement}
    </div>
  );
}
