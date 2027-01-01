import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Brain,
  Clock,
  Edit3,
  ExternalLink,
  Gauge,
  Layers,
  Loader2,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { CATEGORY_THEME_COLORS } from "../dashboard/ActivityFlowChart";
import { formatDuration } from "../dashboard/formatters";
import type {
  AppServices,
  Series,
  WorkSummary,
  WorkTelemetrySummary,
} from "../services/types";
import { CoverImage } from "./CoverImage";
import { getExtraDataEntry } from "./extraData";
import { SeriesJitenModal } from "./SeriesJitenModal";
import { SeriesLinkModal, type SeriesLinkCandidate } from "./SeriesLinkModal";
import { compareSeriesMembers } from "./sortEngine";

export interface SeriesDetailViewProps {
  services: AppServices;
  seriesUid: string;
  allWorks: WorkSummary[];
  onSelectWork: (workUid: string) => void;
  onOpenSeriesInVocab?: (seriesUid: string) => void;
  onBack: () => void;
  onSeriesChanged: () => void | Promise<void>;
  onSeriesDeleted: (seriesUid: string) => void;
  onTitleChange?: (label: string) => void;
}

type ProgressionMetric = "speed" | "lookupDensity" | "hours" | "mined";

interface VolumeAnalyticsRow {
  work: WorkSummary;
  label: string;
  telemetry: WorkTelemetrySummary | null;
  totalSeconds: number;
  activeSeconds: number;
  lookupSeconds: number;
  charsRead: number;
  pagesRead: number;
  speedCph: number;
  speedPph: number;
  lookups: number;
  lookupDensityPer1k: number;
  cardsMined: number;
  rating: string | null;
  difficulty: string | null;
}

function getVolumeLabel(work: WorkSummary, index: number): string {
  if (work.seriesLabel?.trim()) return work.seriesLabel.trim();
  if (typeof work.seriesOrder === "number" && Number.isFinite(work.seriesOrder)) {
    return `#${work.seriesOrder}`;
  }
  return `#${index + 1}`;
}

export function SeriesDetailView({
  services,
  seriesUid,
  allWorks,
  onSelectWork,
  onOpenSeriesInVocab,
  onBack,
  onSeriesChanged,
  onSeriesDeleted,
  onTitleChange,
}: SeriesDetailViewProps) {
  const [series, setSeries] = useState<Series | null>(null);
  const [telemetryByWork, setTelemetryByWork] = useState<
    Record<string, WorkTelemetrySummary | null>
  >({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<ProgressionMetric>("speed");

  const [showLinkModal, setShowLinkModal] = useState(false);
  const [showJitenModal, setShowJitenModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editVariant, setEditVariant] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editTargetUnits, setEditTargetUnits] = useState("0");
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const linkedJitenUrl = useMemo(
    () =>
      series
        ? (getExtraDataEntry(series.extraData, "Source (Jiten)")?.value?.trim() ??
          "")
        : "",
    [series],
  );

  const memberWorks = useMemo(
    () =>
      allWorks
        .filter((w) => w.seriesUid === seriesUid)
        .sort(compareSeriesMembers),
    [allWorks, seriesUid],
  );

  const loadSeriesData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await services.getSeries(seriesUid);
      setSeries(s);
      onTitleChange?.("Stats");
      const entries = await Promise.all(
        memberWorks.map(async (w) => {
          const tel = await services.getWorkTelemetry(w.uid).catch(() => null);
          return [w.uid, tel] as const;
        }),
      );
      const map: Record<string, WorkTelemetrySummary | null> = {};
      for (const [uid, tel] of entries) {
        map[uid] = tel;
      }
      setTelemetryByWork(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services, seriesUid, memberWorks, onTitleChange]);

  useEffect(() => {
    void loadSeriesData();
  }, [loadSeriesData]);

  const rows: VolumeAnalyticsRow[] = useMemo(() => {
    return memberWorks.map((work, idx) => {
      const tel = telemetryByWork[work.uid] ?? null;
      const activeSeconds = tel?.totalActiveSeconds ?? work.loggedSeconds;
      const lookupSeconds = tel?.totalLookupSeconds ?? 0;
      const totalSeconds = activeSeconds + lookupSeconds;
      const charsRead = tel?.totalCharsRead ?? work.loggedCharacters;
      const pagesRead = tel?.totalPagesRead ?? 0;
      const speedCph =
        tel?.effectiveSpeedCph && tel.effectiveSpeedCph > 0
          ? tel.effectiveSpeedCph
          : activeSeconds > 0 && charsRead > 0
            ? (charsRead / activeSeconds) * 3600
            : 0;
      const speedPph =
        tel?.effectiveSpeedPph && tel.effectiveSpeedPph > 0
          ? tel.effectiveSpeedPph
          : activeSeconds > 0 && pagesRead > 0
            ? (pagesRead / activeSeconds) * 3600
            : 0;
      const lookups = tel?.totalLookups ?? 0;
      const lookupDensityPer1k =
        charsRead > 0 && lookups > 0 ? (lookups / charsRead) * 1000 : 0;
      const cardsMined = tel?.totalCardsMined ?? 0;
      const rating =
        work.extraData["Rating"] ??
        work.extraData["Score"] ??
        work.extraData["My Rating"] ??
        null;
      const difficulty =
        work.extraData["Jiten Difficulty"] ??
        work.extraData["Difficulty"] ??
        null;

      return {
        work,
        label: getVolumeLabel(work, idx),
        telemetry: tel,
        totalSeconds,
        activeSeconds,
        lookupSeconds,
        charsRead,
        pagesRead,
        speedCph,
        speedPph,
        lookups,
        lookupDensityPer1k,
        cardsMined,
        rating,
        difficulty,
      };
    });
  }, [memberWorks, telemetryByWork]);

  const isMangaPrimary = useMemo(() => {
    if (rows.length === 0) return false;
    const mangaCount = rows.filter((r) =>
      r.work.subcategory.toLowerCase().includes("manga"),
    ).length;
    return mangaCount >= rows.length / 2 && rows.some((r) => r.pagesRead > 0 && r.charsRead === 0);
  }, [rows]);

  const totals = useMemo(() => {
    let activeSeconds = 0;
    let lookupSeconds = 0;
    let charsRead = 0;
    let pagesRead = 0;
    let completedCount = 0;
    let estRemainingHours = 0;
    let hasEstRemaining = false;

    for (const r of rows) {
      activeSeconds += r.activeSeconds;
      lookupSeconds += r.lookupSeconds;
      charsRead += r.charsRead;
      pagesRead += r.pagesRead;
      if (r.work.trackingStatus === "Complete") {
        completedCount += 1;
      }
      if (
        r.telemetry?.estimatedHoursRemaining !== null &&
        r.telemetry?.estimatedHoursRemaining !== undefined &&
        r.telemetry.estimatedHoursRemaining > 0
      ) {
        estRemainingHours += r.telemetry.estimatedHoursRemaining;
        hasEstRemaining = true;
      }
    }

    const totalSeconds = activeSeconds + lookupSeconds;
    const avgCph =
      activeSeconds > 0 && charsRead > 0
        ? Math.round((charsRead / activeSeconds) * 3600)
        : 0;
    const avgPph =
      activeSeconds > 0 && pagesRead > 0
        ? Math.round((pagesRead / activeSeconds) * 3600)
        : 0;
    const totalBooks = Math.max(rows.length, series?.unitCountTarget ?? 0);

    return {
      totalSeconds,
      activeSeconds,
      lookupSeconds,
      charsRead,
      pagesRead,
      avgCph,
      avgPph,
      completedCount,
      totalBooks,
      estRemainingHours: hasEstRemaining ? estRemainingHours : null,
    };
  }, [rows, series]);

  const fanCovers = useMemo(() => {
    return memberWorks
      .map((w) => w.coverBlobSha256)
      .filter((sha): sha is string => Boolean(sha))
      .slice(0, 3);
  }, [memberWorks]);

  const linkCandidates: SeriesLinkCandidate[] = useMemo(
    () =>
      memberWorks.map((w) => ({
        workUid: w.uid,
        title: w.title,
        variant: w.variant,
        coverBlobSha256: w.coverBlobSha256,
        seriesUid: w.seriesUid,
        seriesOrder: w.seriesOrder,
        seriesLabel: w.seriesLabel,
      })),
    [memberWorks],
  );

  const openEditModal = () => {
    if (!series) return;
    setEditTitle(series.title);
    setEditVariant(series.variant);
    setEditDescription(series.description);
    setEditTargetUnits(String(series.unitCountTarget ?? 0));
    setShowEditModal(true);
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!series) return;
    const trimmed = editTitle.trim();
    if (!trimmed) {
      setError("Series title is required.");
      return;
    }
    setSavingEdit(true);
    setError(null);
    try {
      const updated = await services.updateSeries({
        uid: series.uid,
        title: trimmed,
        variant: editVariant.trim(),
        description: editDescription,
        coverBlobSha256: series.coverBlobSha256,
        unitCountTarget: Math.max(0, Number.parseInt(editTargetUnits, 10) || 0),
        extraData: series.extraData,
        expectedUpdatedAt: series.updatedAt,
      });
      setSeries(updated);
      setShowEditModal(false);
      await onSeriesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteSeries = async () => {
    if (!series || deleting) return;
    const confirmed = window.confirm(
      `Delete series "${series.title}"?\n\nNon-destructive: all ${memberWorks.length} linked book(s) will be preserved as standalone Media cards with all sessions, covers, and vocabulary stats intact.`,
    );
    if (!confirmed) return;
    setDeleting(true);
    setError(null);
    try {
      await services.deleteSeries(series.uid);
      onSeriesDeleted(series.uid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
    }
  };

  const getMetricValue = useCallback(
    (row: VolumeAnalyticsRow): number => {
      switch (metric) {
        case "speed":
          return isMangaPrimary ? row.speedPph : row.speedCph;
        case "lookupDensity":
          return row.lookupDensityPer1k;
        case "hours":
          return row.totalSeconds / 3600;
        case "mined":
          return row.cardsMined;
      }
    },
    [metric, isMangaPrimary],
  );

  const formatMetricValue = (row: VolumeAnalyticsRow): string => {
    switch (metric) {
      case "speed":
        if (isMangaPrimary) {
          return row.speedPph > 0 ? `${Math.round(row.speedPph)} PPH` : "—";
        }
        return row.speedCph > 0
          ? `${Math.round(row.speedCph).toLocaleString()} CPH`
          : "—";
      case "lookupDensity":
        return row.lookupDensityPer1k > 0
          ? `${row.lookupDensityPer1k.toFixed(1)} / 1k`
          : "—";
      case "hours":
        return row.totalSeconds > 0 ? formatDuration(row.totalSeconds) : "—";
      case "mined":
        return row.cardsMined > 0 ? `${row.cardsMined} cards` : "—";
    }
  };

  const maxMetricVal = useMemo(() => {
    const vals = rows.map(getMetricValue);
    return Math.max(1, ...vals);
  }, [rows, getMetricValue]);

  if (loading && !series) {
    return (
      <div className="flex h-full items-center justify-center py-16">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--m3-primary)]" />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto px-4 py-5 sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-[2200px] space-y-6">
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Media</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenSeriesInVocab && (
              <button
                type="button"
                onClick={() => onOpenSeriesInVocab(seriesUid)}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary-container)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary-container)] hover:opacity-95 cursor-pointer"
              >
                <Brain className="h-3.5 w-3.5" />
                <span>Open Series in Vocab &amp; Novelty</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowJitenModal(true)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <span>{linkedJitenUrl ? "Sync Jiten" : "Link Jiten"}</span>
            </button>
            <button
              type="button"
              onClick={openEditModal}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
            >
              <Edit3 className="h-3.5 w-3.5" />
              <span>Edit Series</span>
            </button>
            <button
              type="button"
              onClick={() => setShowLinkModal(true)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
            >
              <Layers className="h-3.5 w-3.5" />
              <span>Add / Reorder Books</span>
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleDeleteSeries()}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--danger)]/15 px-3.5 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger)]/25 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete Series</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-2xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-2.5 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        {/* Series Header Card */}
        <section className="m3-card-28 p-5 sm:p-6 lg:p-7">
          <div className="flex flex-col gap-6 md:flex-row md:items-start lg:gap-8">
            <div className="mx-auto shrink-0 md:mx-0">
              {series?.coverBlobSha256 ? (
                <CoverImage
                  services={services}
                  sha256={series.coverBlobSha256}
                  title={series.title}
                  className="aspect-[2/3] w-40 rounded-2xl shadow-xl sm:w-44 lg:w-52 xl:w-56"
                />
              ) : fanCovers.length > 0 ? (
                <div className="relative flex h-56 w-44 shrink-0 items-center justify-center lg:h-64 lg:w-52">
                  {fanCovers.map((sha, idx) => (
                    <div
                      key={sha}
                      style={{
                        transform: `translateX(${(idx - 1) * 14}px) rotate(${(idx - 1) * 6}deg)`,
                        zIndex: idx + 1,
                      }}
                      className="absolute shadow-lg"
                    >
                      <CoverImage
                        services={services}
                        sha256={sha}
                        title={series?.title ?? "Series cover"}
                        className="aspect-[2/3] w-32 rounded-xl lg:w-36"
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="flex aspect-[2/3] w-40 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)] sm:w-44 lg:w-52">
                  <Layers className="h-10 w-10" />
                </div>
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--m3-on-primary-container)]">
                    <Layers className="h-3 w-3" />
                    Series Analytics
                  </span>
                  {series?.variant && (
                    <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                      {series.variant}
                    </span>
                  )}
                  {linkedJitenUrl && (
                    <a
                      href={linkedJitenUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => {
                        e.preventDefault();
                        void services.openExternalUrl(linkedJitenUrl).catch(() => {});
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-primary)] hover:underline cursor-pointer"
                    >
                      <span>Jiten.moe</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
                <h1 className="text-2xl font-bold tracking-tight text-[var(--m3-on-surface)] lg:text-3xl">
                  {series?.title ?? "Series"}
                </h1>
                {series?.description && (
                  <p className="max-w-4xl whitespace-pre-wrap text-sm leading-relaxed text-[var(--text-secondary)]">
                    {series.description}
                  </p>
                )}
              </div>

              {/* 4 Aggregated Series KPI Cards */}
              <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                <div className="rounded-2xl bg-[var(--m3-surface)] p-4">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                    <Clock className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    Total Immersion Time
                  </div>
                  <div className="m3-display-num mt-1.5 text-2xl font-bold text-[var(--m3-on-surface)]">
                    {totals.totalSeconds > 0 ? formatDuration(totals.totalSeconds) : "0m"}
                  </div>
                  <div className="m3-display-num mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                    Active {formatDuration(totals.activeSeconds)}
                    {totals.lookupSeconds > 0
                      ? ` · Lookup ${formatDuration(totals.lookupSeconds)}`
                      : ""}
                  </div>
                </div>

                <div className="rounded-2xl bg-[var(--m3-surface)] p-4">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                    <BookOpen className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    {isMangaPrimary ? "Total Pages Read" : "Total Characters"}
                  </div>
                  <div className="m3-display-num mt-1.5 text-2xl font-bold text-[var(--m3-on-surface)]">
                    {isMangaPrimary
                      ? `${totals.pagesRead.toLocaleString()} pp`
                      : totals.charsRead.toLocaleString()}
                  </div>
                  <div className="m3-display-num mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                    Across {memberWorks.length}{" "}
                    {memberWorks.length === 1 ? "linked book" : "linked books"}
                  </div>
                </div>

                <div className="rounded-2xl bg-[var(--m3-surface)] p-4">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                    <Gauge className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    Avg Series Speed
                  </div>
                  <div className="m3-display-num mt-1.5 text-2xl font-bold text-[var(--m3-on-surface)]">
                    {isMangaPrimary
                      ? totals.avgPph > 0
                        ? `${totals.avgPph.toLocaleString()} PPH`
                        : "—"
                      : totals.avgCph > 0
                        ? `${totals.avgCph.toLocaleString()} CPH`
                        : "—"}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                    Based on active reading time
                  </div>
                </div>

                <div className="rounded-2xl bg-[var(--m3-surface)] p-4">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                    <Layers className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                    Books Completed
                  </div>
                  <div className="m3-display-num mt-1.5 text-2xl font-bold text-[var(--m3-on-surface)]">
                    {totals.completedCount} / {totals.totalBooks}
                  </div>
                  <div className="m3-display-num mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                    {totals.estRemainingHours !== null
                      ? `Est. ~${totals.estRemainingHours.toFixed(1)}h remaining`
                      : "Complete books to track pace"}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Volume-by-Volume Experience Comparison Panel */}
        <section className="m3-card-28 p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                Volume-by-Volume Experience Progression
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                Compare how your reading speed, lookup density, and mining evolved from Book 1 to Book {rows.length}.
              </p>
            </div>

            <div className="m3-connected-group text-xs" role="group" aria-label="Progression metric">
              {(
                [
                  ["speed", isMangaPrimary ? "Speed (PPH)" : "Speed (CPH)"],
                  ["lookupDensity", "Lookup Density"],
                  ["hours", "Hours"],
                  ["mined", "Mined"],
                ] as Array<[ProgressionMetric, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  data-active={metric === id}
                  onClick={() => setMetric(id)}
                  className="m3-connected-btn px-3 py-1.5 font-medium cursor-pointer"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {rows.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-10 text-center text-xs text-[var(--text-muted)]">
              No books are linked to this series yet. Click &ldquo;Add / Reorder Books&rdquo; to link volumes.
            </div>
          ) : (
            <>
              {/* Visual progression bars */}
              <div className="space-y-2 rounded-2xl bg-[var(--m3-surface)] p-4">
                {rows.map((row) => {
                  const val = getMetricValue(row);
                  const pct =
                    val > 0 ? Math.max(4, Math.min(100, Math.round((val / maxMetricVal) * 100))) : 0;
                  const dotColor =
                    CATEGORY_THEME_COLORS[row.work.category] ?? "var(--m3-primary)";
                  return (
                    <div key={row.work.uid} className="flex items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() => onSelectWork(row.work.uid)}
                        className="w-24 shrink-0 truncate text-left font-semibold text-[var(--m3-on-surface)] hover:text-[var(--m3-primary)] cursor-pointer"
                        title={row.work.title}
                      >
                        {row.label}
                      </button>
                      <div className="h-3 flex-1 overflow-hidden rounded-full bg-[var(--m3-surface-high)]">
                        <div
                          className="h-full rounded-full transition-all duration-300"
                          style={{
                            width: `${pct}%`,
                            backgroundColor: dotColor,
                          }}
                        />
                      </div>
                      <span className="m3-display-num w-28 shrink-0 text-right font-medium text-[var(--m3-on-surface)]">
                        {formatMetricValue(row)}
                      </span>
                    </div>
                  );
                })}
              </div>

              {/* Comparison table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--m3-outline-variant)]/40 text-[11px] font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                      <th className="py-2 pr-3">Volume</th>
                      <th className="py-2 pr-3">Status / Rating</th>
                      <th className="py-2 pr-3 text-right">Speed</th>
                      <th className="py-2 pr-3 text-right">Lookups / 1k</th>
                      <th className="py-2 pr-3 text-right">Mined</th>
                      <th className="py-2 pr-3 text-right">Time</th>
                      <th className="py-2 text-right">Chars / Pages</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--m3-outline-variant)]/20">
                    {rows.map((row) => (
                      <tr
                        key={row.work.uid}
                        className="hover:bg-[var(--m3-surface)]/70"
                      >
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            onClick={() => onSelectWork(row.work.uid)}
                            className="flex items-center gap-2.5 text-left hover:text-[var(--m3-primary)] cursor-pointer"
                          >
                            <CoverImage
                              services={services}
                              sha256={row.work.coverBlobSha256}
                              title={row.work.title}
                              className="h-10 w-7 shrink-0 rounded-md"
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-[var(--m3-on-surface)]">
                                {row.label}
                              </div>
                              <div className="max-w-[220px] truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                                {row.work.title}
                              </div>
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
                              {row.work.trackingStatus}
                            </span>
                            {row.rating && (
                              <span className="rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)]">
                                ★ {row.rating}
                              </span>
                            )}
                            {row.difficulty && (
                              <span className="rounded-full bg-[var(--m3-surface-highest)] px-2 py-0.5 text-[10px] text-[var(--m3-on-surface-variant)]">
                                Diff {row.difficulty}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="m3-display-num py-2.5 pr-3 text-right font-medium text-[var(--m3-on-surface)]">
                          {row.speedCph > 0
                            ? `${Math.round(row.speedCph).toLocaleString()} CPH`
                            : row.speedPph > 0
                              ? `${Math.round(row.speedPph)} PPH`
                              : "—"}
                        </td>
                        <td className="m3-display-num py-2.5 pr-3 text-right text-[var(--m3-on-surface-variant)]">
                          {row.lookupDensityPer1k > 0
                            ? row.lookupDensityPer1k.toFixed(1)
                            : "—"}
                        </td>
                        <td className="m3-display-num py-2.5 pr-3 text-right text-[var(--m3-on-surface-variant)]">
                          {row.cardsMined > 0 ? row.cardsMined : "—"}
                        </td>
                        <td className="m3-display-num py-2.5 pr-3 text-right text-[var(--m3-on-surface)]">
                          {row.totalSeconds > 0
                            ? formatDuration(row.totalSeconds)
                            : "—"}
                        </td>
                        <td className="m3-display-num py-2.5 text-right text-[var(--m3-on-surface-variant)]">
                          {row.charsRead > 0
                            ? `${row.charsRead.toLocaleString()} ch`
                            : row.pagesRead > 0
                              ? `${row.pagesRead.toLocaleString()} pp`
                              : row.work.characterCountTarget > 0
                                ? `${row.work.characterCountTarget.toLocaleString()} ch target`
                                : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>

        {/* Linked Volume Cards Grid */}
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-[var(--m3-on-surface)]">
            Linked Volumes ({rows.length})
          </h2>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {rows.map((row) => (
              <button
                key={row.work.uid}
                type="button"
                onClick={() => onSelectWork(row.work.uid)}
                className="m3-card-20 m3-interactive-card flex items-start gap-3.5 p-4 text-left cursor-pointer"
              >
                <CoverImage
                  services={services}
                  sha256={row.work.coverBlobSha256}
                  title={row.work.title}
                  className="h-24 w-16 shrink-0 rounded-xl shadow-sm"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)]">
                      {row.label}
                    </span>
                    <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                      {row.work.trackingStatus}
                    </span>
                  </div>
                  <h3 className="line-clamp-2 text-sm font-semibold text-[var(--m3-on-surface)]">
                    {row.work.title}
                  </h3>
                  <div className="m3-display-num text-xs text-[var(--m3-on-surface-variant)]">
                    {row.totalSeconds > 0 ? formatDuration(row.totalSeconds) : "0m"}
                    {row.speedCph > 0
                      ? ` · ${Math.round(row.speedCph).toLocaleString()} CPH`
                      : row.speedPph > 0
                        ? ` · ${Math.round(row.speedPph)} PPH`
                        : ""}
                  </div>
                  {row.charsRead > 0 && (
                    <div className="m3-display-num text-[11px] text-[var(--text-muted)]">
                      {row.charsRead.toLocaleString()} chars read
                    </div>
                  )}
                </div>
              </button>
            ))}
          </div>
        </section>
      </div>

      {/* Edit Series Modal */}
      {showEditModal && series && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
          onClick={() => setShowEditModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Edit Series"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-6 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                Edit Series
              </h2>
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                aria-label="Close edit series modal"
                className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveEdit(e)} className="space-y-3.5">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Series Title *
                </span>
                <input
                  type="text"
                  required
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    Variant
                  </span>
                  <input
                    type="text"
                    value={editVariant}
                    onChange={(e) => setEditVariant(e.target.value)}
                    placeholder="e.g. LN, Manga"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    Target Book Count
                  </span>
                  <input
                    type="number"
                    min={0}
                    value={editTargetUnits}
                    onChange={(e) => setEditTargetUnits(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                  />
                </label>
              </div>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Description
                </span>
                <textarea
                  rows={3}
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
                />
              </label>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowEditModal(false)}
                  className="rounded-full bg-[var(--m3-surface-high)] px-4 py-2 text-xs font-medium text-[var(--m3-on-surface-variant)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 py-2 text-xs font-semibold text-[var(--m3-on-primary)] disabled:opacity-50 cursor-pointer"
                >
                  {savingEdit && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add / Reorder Books Modal */}
      <SeriesLinkModal
        services={services}
        open={showLinkModal}
        candidates={linkCandidates}
        initialSeriesUid={seriesUid}
        lockedSeriesUid={seriesUid}
        lockedSeriesTitle={series?.title}
        availableWorks={allWorks}
        onClose={() => setShowLinkModal(false)}
        onSaved={async () => {
          await onSeriesChanged();
          await loadSeriesData();
        }}
      />

      {/* Link / Sync Jiten Volumes Modal */}
      {series && (
        <SeriesJitenModal
          services={services}
          open={showJitenModal}
          series={series}
          allWorks={allWorks}
          onClose={() => setShowJitenModal(false)}
          onSynced={async () => {
            await onSeriesChanged();
            await loadSeriesData();
          }}
        />
      )}
    </div>
  );
}
