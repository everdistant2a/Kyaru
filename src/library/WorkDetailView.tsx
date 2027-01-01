import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Edit3,
  Gauge,
  GitBranch,
  GitMerge,
  ImagePlus,
  Layers,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Split,
  Trash2,
} from "lucide-react";
import { CATEGORY_THEME_COLORS } from "../dashboard/ActivityFlowChart";
import {
  formatDuration,
  formatPrecisionDate,
  formatSessionSourceLabel,
  formatWorkSpeed,
} from "../dashboard/formatters";
import { findRefreshableSource, type ProviderId } from "../importers";
import type {
  AppServices,
  MediaCategory,
  SessionSummary,
  SplitWorkUnitsIntoSeriesResult,
  TrackingStatus,
  Unit,
  UnitKind,
  WorkDetail,
  WorkSummary,
  WorkTelemetrySummary,
} from "../services/types";
import { CoverImage } from "./CoverImage";
import { getCategoryDefaultMismatch } from "./mediaCategoryDefaults";
import { compareSeriesMembers } from "./sortEngine";
import { groupByTagNamespace } from "./tagGroups";
import {
  resolveEffectiveCharacterTarget,
  resolveManualReadingSpeed,
} from "./extraData";
import { ReadingSpeedModal } from "./ReadingSpeedModal";
import { toWorkSummary } from "./workSummary";

interface NavigationWorkItem {
  uid: string;
  title: string;
  variant: string;
}

interface WorkDetailViewProps {
  services: AppServices;
  workUid: string;
  latestDetail?: WorkDetail | null;
  refreshNonce?: number;
  allWorks?: WorkSummary[];
  navigationWorks?: NavigationWorkItem[];
  siblingVariants?: WorkSummary[];
  onSelectWork?: (workUid: string) => void;
  onOpenSeries?: (seriesUid: string) => void;
  onOpenQuickLog?: (work: WorkSummary) => void;
  onOpenCreateVariant?: (detail: WorkDetail) => void;
  onOpenMergeWork?: (work: WorkSummary) => void;
  onOpenEnrichMetadata?: (
    detail: WorkDetail,
    source?: { provider: ProviderId; url: string } | null,
  ) => void;
  onSplitIntoSeries?: (result: SplitWorkUnitsIntoSeriesResult) => void;
  onSessionsChanged?: () => void;
  onBack: () => void;
  onEditWork: (detail: WorkDetail) => void;
  onDetailChange: (detail: WorkDetail) => void;
  onWorkDeleted: (workUid: string) => void;
  onTitleChange: (title: string) => void;
}

const UNIT_KINDS: UnitKind[] = ["volume", "chapter", "episode", "route", "part"];
const TRACKING_STATUSES: TrackingStatus[] = [
  "Not Started",
  "Ongoing",
  "Complete",
  "Paused",
  "Dropped",
  "Untracked",
];

function sortUnits(units: Unit[]): Unit[] {
  return [...units].sort(
    (a, b) => a.sortIndex - b.sortIndex || a.uid.localeCompare(b.uid),
  );
}

function isTextPacedWork(category: string, subcategory: string): boolean {
  if (category === "Reading") return true;
  if (category === "Playing") {
    const lower = subcategory.trim().toLowerCase();
    return lower.includes("visual novel") || lower.includes("vn") || lower.includes("novel") || lower.includes("text");
  }
  return false;
}

export function WorkDetailView({
  services,
  workUid,
  latestDetail,
  refreshNonce = 0,
  allWorks,
  navigationWorks = [],
  siblingVariants = [],
  onSelectWork,
  onOpenSeries,
  onOpenQuickLog,
  onOpenCreateVariant,
  onOpenMergeWork,
  onOpenEnrichMetadata,
  onSplitIntoSeries,
  onSessionsChanged,
  onBack,
  onEditWork,
  onDetailChange,
  onWorkDeleted,
  onTitleChange,
}: WorkDetailViewProps) {
  const [detail, setDetail] = useState<WorkDetail | null>(null);
  const [telemetry, setTelemetry] = useState<WorkTelemetrySummary | null>(null);
  const [workSessions, setWorkSessions] = useState<SessionSummary[]>([]);
  const [showSpeedModal, setShowSpeedModal] = useState(false);
  const [speedSaving, setSpeedSaving] = useState(false);
  const [showOverflowMenu, setShowOverflowMenu] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);
  const [quickBusy, setQuickBusy] = useState(false);
  const [copiedTitle, setCopiedTitle] = useState(false);
  const [coverUploading, setCoverUploading] = useState(false);
  const [coverDragOver, setCoverDragOver] = useState(false);
  const coverInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!showOverflowMenu) return;
    const onDown = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setShowOverflowMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowOverflowMenu(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [showOverflowMenu]);

  const [showUnitForm, setShowUnitForm] = useState(false);
  const [editingUnit, setEditingUnit] = useState<Unit | null>(null);
  const [unitKind, setUnitKind] = useState<UnitKind>("volume");
  const [numberLabel, setNumberLabel] = useState("");
  const [unitTitle, setUnitTitle] = useState("");
  const [charCount, setCharCount] = useState("0");
  const [pageCount, setPageCount] = useState("0");
  const [durationSec, setDurationSec] = useState("0");
  const [unitStatus, setUnitStatus] = useState<TrackingStatus>("Not Started");
  const [metaClearConfirm, setMetaClearConfirm] = useState(false);
  const [clearingMeta, setClearingMeta] = useState(false);

  const unitsScrollRef = useRef<HTMLDivElement>(null);
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, tel, sess] = await Promise.all([
        services.getWorkDetail(workUid),
        services.getWorkTelemetry(workUid).catch(() => null),
        services.listWorkSessions(workUid, 50).catch(() => []),
      ]);
      setDetail(data);
      setTelemetry(tel);
      setWorkSessions(sess);
      onTitleChangeRef.current(data.work.title);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services, workUid]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, refreshNonce]);

  // Synchronize immediately when parent edits work metadata/tags via WorkFormModal or quick actions.
  useEffect(() => {
    if (latestDetail && latestDetail.work.uid === workUid) {
      setDetail(latestDetail);
      onTitleChangeRef.current(latestDetail.work.title);
    }
  }, [latestDetail, workUid]);

  const units = detail?.units ?? [];
  const hasAnyUnitCover = units.some((u) => Boolean(u.coverBlobSha256));
  const unitVirtualizer = useVirtualizer({
    count: units.length,
    getScrollElement: () => unitsScrollRef.current,
    estimateSize: () => (hasAnyUnitCover ? 56 : 46),
    overscan: 10,
  });

  const applyUnitsMutation = (nextUnits: Unit[]) => {
    if (!detail) return;
    const updated: WorkDetail = { ...detail, units: sortUnits(nextUnits) };
    setDetail(updated);
    onDetailChange(updated);
  };

  const persistWorkPatch = async (
    patch: Partial<{
      category: MediaCategory;
      trackingStatus: TrackingStatus;
      status: WorkDetail["work"]["status"];
      coverBlobSha256: string | null;
      extraData: Record<string, string>;
    }>,
    reloadTelemetry = false,
  ) => {
    if (!detail) return;
    setError(null);
    const updated = await services.updateWork({
      uid: detail.work.uid,
      title: detail.work.title,
      variant: detail.work.variant,
      category: patch.category ?? detail.work.category,
      subcategory: detail.work.subcategory,
      status: patch.status ?? detail.work.status,
      trackingStatus: patch.trackingStatus ?? detail.work.trackingStatus,
      language: detail.work.language,
      description: detail.work.description,
      coverBlobSha256:
        patch.coverBlobSha256 !== undefined
          ? patch.coverBlobSha256
          : detail.work.coverBlobSha256,
      characterCountTarget: detail.work.characterCountTarget,
      unitCountTarget: detail.work.unitCountTarget,
      extraData: patch.extraData ?? detail.work.extraData,
      tagUids: detail.tags.map((t) => t.uid),
      expectedUpdatedAt: detail.work.updatedAt,
    });
    setDetail(updated);
    onDetailChange(updated);
    if (reloadTelemetry) {
      const tel = await services.getWorkTelemetry(updated.work.uid).catch(() => null);
      setTelemetry(tel);
    }
  };

  const handleQuickCategoryChange = async (next: MediaCategory) => {
    setQuickBusy(true);
    try {
      await persistWorkPatch({ category: next }, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleQuickTrackingChange = async (next: TrackingStatus) => {
    setQuickBusy(true);
    try {
      await persistWorkPatch({ trackingStatus: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!detail) return;
    setQuickBusy(true);
    try {
      const nextStatus = detail.work.status === "Archived" ? "Active" : "Archived";
      await persistWorkPatch({ status: nextStatus });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleCopyTitle = () => {
    if (!detail) return;
    void navigator.clipboard?.writeText(detail.work.title).catch(() => {});
    setCopiedTitle(true);
    window.setTimeout(() => setCopiedTitle(false), 1500);
  };

  const handleSaveReadingSpeed = async (cph: number | null) => {
    if (!detail) return;
    setSpeedSaving(true);
    try {
      const nextExtra: Record<string, string> = {};
      for (const [k, v] of Object.entries(detail.work.extraData)) {
        if (k.trim().toLowerCase() !== "reading speed") {
          nextExtra[k] = v;
        }
      }
      if (cph !== null && cph > 0) {
        nextExtra["Reading speed"] = String(Math.round(cph));
      }
      await persistWorkPatch({ extraData: nextExtra }, true);
    } finally {
      setSpeedSaving(false);
    }
  };

  const handleCoverUploadFile = async (file: File) => {
    if (!detail) return;
    setError(null);
    setCoverUploading(true);
    try {
      const buf = await file.arrayBuffer();
      const sha = await services.uploadCoverBytes(new Uint8Array(buf));
      await persistWorkPatch({ coverBlobSha256: sha });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCoverUploading(false);
    }
  };

  const handleCoverInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void handleCoverUploadFile(file);
  };

  const handleCoverDrop = (e: DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setCoverDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleCoverUploadFile(file);
  };

  const handleDeleteSession = async (sessionUid: string) => {
    if (!window.confirm("Delete this logged session?")) return;
    setError(null);
    try {
      await services.deleteSession(sessionUid);
      await loadDetail();
      onSessionsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openNewUnit = () => {
    const nextIndex = (detail?.units.length ?? 0) + 1;
    setEditingUnit(null);
    setUnitKind("volume");
    setNumberLabel(String(nextIndex));
    setUnitTitle("");
    setCharCount("0");
    setPageCount("0");
    setDurationSec("0");
    setUnitStatus("Not Started");
    setShowUnitForm(true);
  };

  const openEditUnit = (unit: Unit) => {
    setEditingUnit(unit);
    setUnitKind(unit.unitKind);
    setNumberLabel(unit.numberLabel);
    setUnitTitle(unit.title);
    setCharCount(String(unit.characterCount));
    setPageCount(String(unit.pageCount));
    setDurationSec(String(unit.durationSeconds));
    setUnitStatus(unit.trackingStatus);
    setShowUnitForm(true);
  };

  const handleSaveUnit = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setError(null);
    try {
      const saved = await services.upsertUnit({
        uid: editingUnit?.uid,
        workUid: detail.work.uid,
        unitKind,
        sortIndex: editingUnit?.sortIndex ?? detail.units.length + 1,
        numberLabel: numberLabel.trim(),
        title: unitTitle.trim(),
        characterCount: Math.max(0, Number.parseInt(charCount, 10) || 0),
        pageCount: Math.max(0, Number.parseInt(pageCount, 10) || 0),
        durationSeconds: Math.max(0, Number.parseInt(durationSec, 10) || 0),
        trackingStatus: unitStatus,
      });
      setShowUnitForm(false);
      const exists = detail.units.some((u) => u.uid === saved.uid);
      const nextUnits = exists
        ? detail.units.map((u) => (u.uid === saved.uid ? saved : u))
        : [...detail.units, saved];
      applyUnitsMutation(nextUnits);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnitStatusChange = async (unit: Unit, nextStatus: TrackingStatus) => {
    if (!detail) return;
    setError(null);
    try {
      const saved = await services.upsertUnit({
        uid: unit.uid,
        workUid: unit.workUid,
        unitKind: unit.unitKind,
        sortIndex: unit.sortIndex,
        numberLabel: unit.numberLabel,
        title: unit.title,
        characterCount: unit.characterCount,
        pageCount: unit.pageCount,
        durationSeconds: unit.durationSeconds,
        trackingStatus: nextStatus,
      });
      applyUnitsMutation(
        detail.units.map((u) => (u.uid === saved.uid ? saved : u)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteUnit = async (unitUid: string) => {
    if (!detail) return;
    setError(null);
    try {
      await services.deleteUnit(unitUid);
      applyUnitsMutation(detail.units.filter((u) => u.uid !== unitUid));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteWork = async () => {
    if (!detail) return;
    if (!window.confirm(`Delete "${detail.work.title}" and all its units?`)) {
      return;
    }
    try {
      await services.deleteWork(detail.work.uid);
      onWorkDeleted(detail.work.uid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!detail && loading) {
    return (
      <div className="p-6 text-sm text-[var(--text-secondary)]">
        Loading work details...
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="p-6">
        <button
          type="button"
          onClick={onBack}
          className="mb-4 inline-flex items-center gap-1.5 text-sm text-[var(--accent)] hover:underline"
        >
          <ArrowLeft className="h-4 w-4" /> Back to Collection
        </button>
        <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 p-4 text-sm text-[var(--danger)]">
          {error ?? "Work not found."}
        </div>
      </div>
    );
  }

  const { work, tags } = detail;
  const totalUnitChars = units.reduce((acc, u) => acc + u.characterCount, 0);
  const completedUnits = units.filter((u) => u.trackingStatus === "Complete").length;
  const refreshSource = findRefreshableSource(work.extraData);
  const manualSpeed = resolveManualReadingSpeed(work.extraData);
  const showSpeedButton = isTextPacedWork(work.category, work.subcategory);
  const trimmedSub = work.subcategory.trim();
  const mediaType =
    trimmedSub && trimmedSub.toLowerCase() !== "unknown"
      ? trimmedSub
      : work.category;
  const suggestedCategory = getCategoryDefaultMismatch(
    work.category,
    work.subcategory,
  );
  const trimmedVariant = work.variant.trim();
  const distinctVariant =
    trimmedVariant &&
    trimmedVariant.toLowerCase() !== mediaType.toLowerCase() &&
    trimmedVariant.toLowerCase() !== work.category.toLowerCase()
      ? trimmedVariant
      : "";
  const navIndex = navigationWorks.findIndex((w) => w.uid === work.uid);
  const prevWork = navIndex > 0 ? navigationWorks[navIndex - 1] : null;
  const nextWork =
    navIndex >= 0 && navIndex < navigationWorks.length - 1
      ? navigationWorks[navIndex + 1]
      : null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[2200px] space-y-5 px-4 py-5 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-4 text-xs font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-highest)] cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Media</span>
            </button>

            {navigationWorks.length > 1 && onSelectWork && (
              <div className="inline-flex h-10 items-center gap-0.5 rounded-full bg-[var(--m3-surface-high)] px-1 text-xs">
                <button
                  type="button"
                  disabled={!prevWork}
                  onClick={() => prevWork && onSelectWork(prevWork.uid)}
                  className="rounded-full p-2 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-highest)] hover:text-[var(--m3-on-surface)] disabled:opacity-35 cursor-pointer"
                  aria-label="Previous work"
                  title={prevWork ? `Previous: ${prevWork.title}` : "No previous work"}
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <select
                  value={work.uid}
                  onChange={(e) => onSelectWork(e.target.value)}
                  aria-label="Jump to work"
                  className="max-w-[180px] truncate bg-transparent px-1 py-0.5 text-xs font-medium text-[var(--m3-on-surface)] focus:outline-none cursor-pointer"
                >
                  {navigationWorks.map((item) => (
                    <option key={item.uid} value={item.uid} className="bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)]">
                      {item.variant ? `${item.title} (${item.variant})` : item.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!nextWork}
                  onClick={() => nextWork && onSelectWork(nextWork.uid)}
                  className="rounded-full p-2 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-highest)] hover:text-[var(--m3-on-surface)] disabled:opacity-35 cursor-pointer"
                  aria-label="Next work"
                  title={nextWork ? `Next: ${nextWork.title}` : "No next work"}
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenQuickLog && (
              <button
                type="button"
                onClick={() =>
                  onOpenQuickLog(
                    allWorks?.find((w) => w.uid === detail.work.uid) ??
                      toWorkSummary(detail),
                  )
                }
                className="inline-flex h-10 items-center gap-2 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
              >
                <Clock className="h-4 w-4" />
                <span>Log Session</span>
              </button>
            )}

            <div className="inline-flex h-10 items-center rounded-full bg-[var(--m3-surface-high)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => onEditWork(detail)}
                className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
              >
                <Edit3 className="h-3.5 w-3.5" />
                <span>Edit Work</span>
              </button>
            </div>

            <div ref={overflowRef} className="relative">
              <button
                type="button"
                aria-label="More work actions"
                aria-haspopup="menu"
                aria-expanded={showOverflowMenu}
                onClick={() => setShowOverflowMenu((v) => !v)}
                className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-[var(--m3-surface-high)] text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-highest)] cursor-pointer"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {showOverflowMenu && (
                <div
                  role="menu"
                  aria-label="More work actions"
                  className="animate-pop-spring absolute right-0 top-12 z-40 w-60 rounded-2xl border border-[var(--m3-outline-variant)]/60 bg-[var(--m3-surface-low)] p-1.5 text-xs shadow-2xl"
                >
                  {onOpenCreateVariant && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowOverflowMenu(false);
                        onOpenCreateVariant(detail);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                    >
                      <GitBranch className="h-4 w-4" />
                      <span>Create Variant</span>
                    </button>
                  )}
                  {onOpenMergeWork && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={allWorks !== undefined && allWorks.length < 2}
                      onClick={() => {
                        setShowOverflowMenu(false);
                        onOpenMergeWork(
                          allWorks?.find((w) => w.uid === detail.work.uid) ??
                            toWorkSummary(detail),
                        );
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                    >
                      <GitMerge className="h-4 w-4" />
                      <span>Merge Works</span>
                    </button>
                  )}
                  {units.length >= 2 && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={quickBusy}
                      onClick={() => {
                        setShowOverflowMenu(false);
                        if (
                          !window.confirm(
                            `Split "${work.title}" (${units.length} units) into individual series works?\n\nEach unit will become its own linked Media card carrying over its cover, bound media asset, reader progress, and sessions.`,
                          )
                        ) {
                          return;
                        }
                        setQuickBusy(true);
                        setError(null);
                        void services
                          .splitWorkUnitsIntoSeries({ workUid: work.uid })
                          .then((result) => {
                            if (onSplitIntoSeries) {
                              onSplitIntoSeries(result);
                            } else {
                              onSessionsChanged?.();
                              onBack();
                            }
                          })
                          .catch((err) => {
                            setError(err instanceof Error ? err.message : String(err));
                          })
                          .finally(() => {
                            setQuickBusy(false);
                          });
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                    >
                      <Split className="h-4 w-4" />
                      <span>Split Units into Series Works...</span>
                    </button>
                  )}
                  {showSpeedButton && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowOverflowMenu(false);
                        setShowSpeedModal(true);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                    >
                      <Gauge className="h-4 w-4" />
                      <span>
                        {manualSpeed !== null
                          ? `${Math.round(manualSpeed).toLocaleString()} cph`
                          : "Reading Speed"}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={quickBusy}
                    onClick={() => {
                      setShowOverflowMenu(false);
                      void handleToggleArchive();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                  >
                    {work.status === "Archived" ? (
                      <>
                        <ArchiveRestore className="h-4 w-4" />
                        <span>Unarchive</span>
                      </>
                    ) : (
                      <>
                        <Archive className="h-4 w-4" />
                        <span>Archive</span>
                      </>
                    )}
                  </button>
                  <div className="my-1 border-t border-[var(--m3-outline-variant)]/40" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowOverflowMenu(false);
                      handleDeleteWork();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[var(--m3-error)] hover:bg-[var(--m3-error)]/15 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>Delete</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-2.5 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        <section className="m3-card-28 p-5 sm:p-6 lg:p-7">
          <div className="flex flex-col gap-6 md:flex-row md:items-start lg:gap-8">
            <div className="relative mx-auto shrink-0 md:mx-0">
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handleCoverInputChange}
                className="hidden"
              />
              <button
                type="button"
                disabled={coverUploading}
                onClick={() => coverInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setCoverDragOver(true);
                }}
                onDragLeave={() => setCoverDragOver(false)}
                onDrop={handleCoverDrop}
                aria-label="Change cover image"
                title="Click or drop an image file to change cover"
                className={`group relative block overflow-hidden rounded-2xl focus:outline-none focus:ring-2 focus:ring-[var(--m3-primary)] cursor-pointer ${
                  coverDragOver ? "ring-2 ring-[var(--m3-primary)]" : ""
                }`}
              >
                <CoverImage
                  services={services}
                  sha256={work.coverBlobSha256}
                  title={work.title}
                  className="aspect-[2/3] w-40 shadow-xl sm:w-44 lg:w-52 xl:w-60"
                />
                <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-black/55 text-xs font-semibold text-white opacity-0 transition-opacity group-hover:opacity-100">
                  <ImagePlus className="h-5 w-5" />
                  {coverUploading ? "Uploading..." : "Change cover"}
                </span>
              </button>
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-2xl font-bold tracking-tight text-[var(--m3-on-surface)] lg:text-3xl">
                      {work.title}
                    </h1>
                    <button
                      type="button"
                      onClick={handleCopyTitle}
                      aria-label="Copy title"
                      title={copiedTitle ? "Copied!" : "Copy title"}
                      className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                    >
                      {copiedTitle ? (
                        <Check className="h-4 w-4 text-[var(--m3-primary)]" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </button>
                    {distinctVariant && (
                      <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                        {distinctVariant}
                      </span>
                    )}
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-[var(--m3-on-surface-variant)]">
                    <select
                      value={work.trackingStatus}
                      disabled={quickBusy}
                      aria-label="Work tracking status"
                      onChange={(e) =>
                        void handleQuickTrackingChange(e.target.value as TrackingStatus)
                      }
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-primary)]"
                    >
                      {TRACKING_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                    <span
                      title={`${work.category} · ${mediaType}`}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 font-medium text-[var(--m3-on-surface-variant)]"
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            CATEGORY_THEME_COLORS[work.category] ??
                            "var(--m3-primary)",
                        }}
                      />
                      <span>{mediaType}</span>
                    </span>
                    {mediaType.toLowerCase() !== work.category.toLowerCase() && (
                      <span className="rounded-full bg-[var(--m3-primary-container)] px-3 py-0.5 font-medium text-[var(--m3-on-primary-container)]">
                        {work.category}
                      </span>
                    )}
                    {suggestedCategory && (
                      <button
                        type="button"
                        disabled={quickBusy}
                        onClick={() => void handleQuickCategoryChange(suggestedCategory)}
                        title={`Default category for ${mediaType} is ${suggestedCategory}`}
                        className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--m3-primary)]/40 hover:text-[var(--m3-on-surface)] disabled:opacity-50 cursor-pointer"
                      >
                        <span>Move to {suggestedCategory}</span>
                      </button>
                    )}
                    <span className="rounded-full bg-[var(--surface-2)] px-2.5 py-0.5">
                      {work.language}
                    </span>
                    {work.status === "Archived" && (
                      <span className="rounded-full bg-[var(--warning)]/20 px-2.5 py-0.5 text-[var(--warning)]">
                        Archived
                      </span>
                    )}
                  </div>

                  {siblingVariants.length > 1 && onSelectWork && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-[var(--text-muted)]">
                        Variants:
                      </span>
                      {siblingVariants.map((sv) => {
                        const active = sv.uid === work.uid;
                        return (
                          <button
                            key={sv.uid}
                            type="button"
                            disabled={active}
                            onClick={() => onSelectWork(sv.uid)}
                            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                              active
                                ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                                : "border border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                            }`}
                          >
                            {sv.variant || "Original"}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {work.seriesUid && (
                    <div className="mt-3 space-y-2 border-t border-[var(--m3-outline-variant)]/35 pt-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onOpenSeries?.(work.seriesUid!)}
                          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary-container)] px-3 py-1 text-xs font-semibold text-[var(--m3-on-primary-container)] hover:opacity-95 cursor-pointer"
                        >
                          <Layers className="h-3.5 w-3.5" />
                          <span>
                            Series: {work.seriesTitle || "Linked Series"}
                            {work.seriesLabel?.trim()
                              ? ` · ${work.seriesLabel.trim()}`
                              : typeof work.seriesOrder === "number" &&
                                  Number.isFinite(work.seriesOrder)
                                ? ` · #${work.seriesOrder}`
                                : ""}
                          </span>
                        </button>
                      </div>
                      {(() => {
                        const seriesSiblings = (allWorks ?? [])
                          .filter((w) => w.seriesUid === work.seriesUid)
                          .sort(compareSeriesMembers);
                        if (seriesSiblings.length <= 1 || !onSelectWork) return null;
                        return (
                          <div
                            className="flex items-center gap-1.5 overflow-x-auto pb-1"
                            aria-label="Series volumes"
                          >
                            {seriesSiblings.map((sib, idx) => {
                              const isCurrent = sib.uid === work.uid;
                              const label =
                                sib.seriesLabel?.trim() ||
                                (typeof sib.seriesOrder === "number" &&
                                Number.isFinite(sib.seriesOrder)
                                  ? `#${sib.seriesOrder}`
                                  : `#${idx + 1}`);
                              return (
                                <button
                                  key={sib.uid}
                                  type="button"
                                  disabled={isCurrent}
                                  onClick={() => onSelectWork(sib.uid)}
                                  title={`${label} — ${sib.title} (${sib.trackingStatus})`}
                                  className={`relative shrink-0 overflow-hidden rounded-md transition ${
                                    isCurrent
                                      ? "ring-2 ring-[var(--m3-primary)]"
                                      : "opacity-75 hover:opacity-100 cursor-pointer"
                                  }`}
                                >
                                  <CoverImage
                                    services={services}
                                    sha256={sib.coverBlobSha256}
                                    title={sib.title}
                                    className="h-[44px] w-[30px] rounded-md"
                                  />
                                  {sib.trackingStatus === "Complete" && (
                                    <span
                                      aria-hidden="true"
                                      className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-[var(--m3-success)] ring-1 ring-black/40"
                                    />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>

                <div className="grid shrink-0 grid-cols-3 gap-4 rounded-2xl bg-[var(--m3-surface)]/80 px-4 py-3 text-right">
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">Units</div>
                    <div className="m3-display-num text-lg font-semibold text-[var(--text-primary)]">
                      {completedUnits} / {units.length || work.unitCountTarget}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">Unit Chars</div>
                    <div className="m3-display-num text-lg font-semibold text-[var(--text-primary)]">
                      {totalUnitChars.toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">Target Chars</div>
                    <div className="m3-display-num text-lg font-semibold text-[var(--text-primary)]">
                      {resolveEffectiveCharacterTarget(work).toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>

              {work.description && (
                <p className="max-w-4xl whitespace-pre-wrap text-sm leading-relaxed text-[var(--text-secondary)]">
                  {work.description}
                </p>
              )}

              {telemetry && (
                <div className="grid grid-cols-2 gap-3 text-xs xl:grid-cols-4">
                  <div className="m3-card-20 space-y-1 p-4">
                    <div className="text-[var(--m3-on-surface-variant)]">Logged Immersion</div>
                    <div className="m3-display-num text-xl font-bold text-[var(--m3-on-surface)]">
                      {formatDuration(
                        telemetry.totalActiveSeconds + telemetry.totalLookupSeconds,
                      )}
                    </div>
                    <div className="m3-display-num text-[11px] text-[var(--m3-on-surface-variant)]">
                      Active {formatDuration(telemetry.totalActiveSeconds)} · Lookup {formatDuration(telemetry.totalLookupSeconds)}
                    </div>
                  </div>
                  <div className="m3-card-20 space-y-1.5 p-4">
                    <div className="flex items-center justify-between text-[var(--m3-on-surface-variant)]">
                      <span>Chars Read</span>
                      {telemetry.effectiveCharacterTarget > 0 && (
                        <span className="m3-display-num font-semibold text-[var(--m3-primary)]">
                          {Math.min(
                            100,
                            Math.round(
                              (telemetry.totalCharsRead / telemetry.effectiveCharacterTarget) * 100,
                            ),
                          )}
                          %
                        </span>
                      )}
                    </div>
                    <div className="m3-display-num text-xl font-bold text-[var(--m3-on-surface)]">
                      {telemetry.totalCharsRead.toLocaleString()}
                    </div>
                    {telemetry.effectiveCharacterTarget > 0 && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m3-surface-highest)]">
                        <div
                          className="h-full rounded-full bg-[var(--m3-primary)]"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                (telemetry.totalCharsRead / telemetry.effectiveCharacterTarget) * 100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                  <div className="m3-card-20 space-y-1 p-4">
                    <div className="text-[var(--m3-on-surface-variant)]">
                      {manualSpeed !== null ? "Reading Speed (Custom)" : "Reading / Study Speed"}
                    </div>
                    <div className="m3-display-num text-xl font-bold text-[var(--m3-on-surface)]">
                      {formatWorkSpeed(
                        telemetry.category,
                        telemetry.subcategory,
                        telemetry.effectiveSpeedCph,
                        telemetry.effectiveSpeedPph,
                        telemetry.studyToRuntimeRatio,
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                      {manualSpeed !== null ? "Manual override active" : "Active reading pace (pauses excluded)"}
                    </div>
                  </div>
                  <div className="m3-card-20 space-y-1 p-4">
                    <div className="text-[var(--m3-on-surface-variant)]">Estimated Remaining</div>
                    <div className="m3-display-num text-xl font-bold text-[var(--m3-on-surface)]">
                      {telemetry.estimatedHoursRemaining !== null
                        ? `${telemetry.estimatedHoursRemaining.toFixed(1)} hrs`
                        : "—"}
                    </div>
                    <div className="m3-display-num text-[11px] text-[var(--m3-on-surface-variant)]">
                      Target{" "}
                      {telemetry.effectiveCharacterTarget > 0
                        ? `${telemetry.effectiveCharacterTarget.toLocaleString()} chars`
                        : `${units.length || work.unitCountTarget} units`}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {(tags.length > 0 || Object.keys(work.extraData).length > 0) && (
            <div
              className={`mt-5 grid grid-cols-1 gap-4 border-t border-[var(--m3-outline-variant)]/35 pt-4 ${
                tags.length > 0 && Object.keys(work.extraData).length > 0
                  ? "xl:grid-cols-2"
                  : ""
              }`}
            >
              {tags.length > 0 && (
                <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5">
                  {groupByTagNamespace(tags, (t) => t.namespace).map((group) => (
                    <div key={group.namespace} className="space-y-1">
                      <div className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                        {group.label} ({group.items.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {group.items.map((tag) => (
                          <span
                            key={tag.uid}
                            className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-high)] px-2.5 py-0.5 text-xs text-[var(--m3-on-surface-variant)]"
                          >
                            {tag.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {Object.keys(work.extraData).length > 0 && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Facets &amp; Metadata
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(work.extraData).map(([k, v]) => (
                      <span
                        key={k}
                        className="rounded-full bg-[var(--m3-surface-high)] px-3 py-1 text-xs"
                      >
                        <span className="font-medium text-[var(--m3-on-surface)]">
                          {k}
                        </span>
                        {v !== "" && (
                          <span className="text-[var(--m3-on-surface-variant)]">: {v}</span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {(() => {
            const hasImportedExtra = Object.keys(work.extraData).some(
              (k) => k !== "gsm_sync",
            );
            const hasMetadata = Boolean(
              work.description.trim() || tags.length > 0 || hasImportedExtra,
            );
            const handleConfirmClearMetadata = async () => {
              setClearingMeta(true);
              setError(null);
              try {
                const preservedExtra: Record<string, string> = {};
                if (work.extraData.gsm_sync !== undefined) {
                  preservedExtra.gsm_sync = work.extraData.gsm_sync;
                }
                const updated = await services.updateWork({
                  uid: work.uid,
                  title: work.title,
                  variant: work.variant,
                  category: work.category,
                  subcategory: work.subcategory,
                  status: work.status,
                  trackingStatus: work.trackingStatus,
                  language: work.language,
                  description: "",
                  coverBlobSha256: work.coverBlobSha256,
                  characterCountTarget: work.characterCountTarget,
                  unitCountTarget: work.unitCountTarget,
                  extraData: preservedExtra,
                  tagUids: [],
                });
                setDetail(updated);
                onDetailChange(updated);
                setMetaClearConfirm(false);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setClearingMeta(false);
              }
            };

            return (
              <div className="mt-4 border-t border-[var(--m3-outline-variant)]/40 pt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
                      Metadata
                    </span>
                    <span className="rounded-full bg-[var(--m3-surface-high)] px-2.5 py-0.5 font-medium text-[var(--m3-on-surface-variant)]">
                      {refreshSource
                        ? `Source: ${refreshSource.provider.label}`
                        : "Unlinked"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {onOpenEnrichMetadata && (
                      <button
                        type="button"
                        onClick={() => {
                          setMetaClearConfirm(false);
                          onOpenEnrichMetadata(detail, null);
                        }}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-semibold text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
                      >
                        <Search className="h-3.5 w-3.5" />
                        <span>Enrich Metadata</span>
                      </button>
                    )}
                    {onOpenEnrichMetadata && refreshSource && (
                      <button
                        type="button"
                        onClick={() => {
                          setMetaClearConfirm(false);
                          onOpenEnrichMetadata(detail, {
                            provider: refreshSource.provider.id,
                            url: refreshSource.url,
                          });
                        }}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-semibold text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>Refresh {refreshSource.provider.label}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!hasMetadata || clearingMeta}
                      onClick={() => setMetaClearConfirm(true)}
                      className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3.5 text-xs font-semibold text-[var(--danger)] hover:bg-[var(--danger)]/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Clear Metadata</span>
                    </button>
                  </div>
                </div>

                {metaClearConfirm && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--danger)]/50 bg-[var(--m3-surface)] px-4 py-3 text-xs">
                    <span className="text-[var(--m3-on-surface-variant)]">
                      Clear description, tags, and imported metadata for{" "}
                      <strong className="text-[var(--m3-on-surface)]">{work.title}</strong>?
                      Your sessions and immersion stats stay intact.
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={clearingMeta}
                        onClick={() => setMetaClearConfirm(false)}
                        className="rounded-full bg-[var(--m3-surface-high)] px-3.5 py-1.5 font-semibold text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={clearingMeta}
                        onClick={() => void handleConfirmClearMetadata()}
                        className="rounded-full bg-[var(--danger)] px-3.5 py-1.5 font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        {clearingMeta ? "Clearing..." : "Confirm Clear"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </section>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <section className="m3-card-28 p-5 sm:p-6 lg:col-span-7">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                  Units ({units.length.toLocaleString()})
                </h2>
                <p className="text-xs text-[var(--m3-on-surface-variant)]">
                  Track completion and stats per volume, chapter, route, or episode.
                </p>
              </div>
              <button
                type="button"
                onClick={openNewUnit}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-highest)] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Unit</span>
              </button>
            </div>

            {showUnitForm && (
              <form
                onSubmit={handleSaveUnit}
                className="mb-4 grid grid-cols-2 gap-3 rounded-2xl bg-[var(--m3-surface)] p-4 sm:grid-cols-6"
              >
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Kind</span>
                  <select
                    value={unitKind}
                    onChange={(e) => setUnitKind(e.target.value as UnitKind)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {UNIT_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Number</span>
                  <input
                    type="text"
                    value={numberLabel}
                    onChange={(e) => setNumberLabel(e.target.value)}
                    placeholder="1"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="col-span-2 block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Title</span>
                  <input
                    type="text"
                    value={unitTitle}
                    onChange={(e) => setUnitTitle(e.target.value)}
                    placeholder="Optional unit title"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Chars</span>
                  <input
                    type="number"
                    min={0}
                    value={charCount}
                    onChange={(e) => setCharCount(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Status</span>
                  <select
                    value={unitStatus}
                    onChange={(e) => setUnitStatus(e.target.value as TrackingStatus)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {TRACKING_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Pages</span>
                  <input
                    type="number"
                    min={0}
                    value={pageCount}
                    onChange={(e) => setPageCount(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-[var(--text-secondary)]">Duration (s)</span>
                  <input
                    type="number"
                    min={0}
                    value={durationSec}
                    onChange={(e) => setDurationSec(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <div className="col-span-2 flex items-end justify-end gap-2 sm:col-span-4">
                  <button
                    type="button"
                    onClick={() => setShowUnitForm(false)}
                    className="rounded-full bg-[var(--m3-surface-high)] px-3.5 py-1.5 text-xs text-[var(--m3-on-surface-variant)] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-full bg-[var(--m3-primary)] px-4 py-1.5 text-xs font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                  >
                    {editingUnit ? "Update Unit" : "Save Unit"}
                  </button>
                </div>
              </form>
            )}

            {units.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-8 text-center text-sm text-[var(--text-muted)]">
                No units added yet.
              </div>
            ) : (
              <div>
                <div className="grid grid-cols-12 border-b border-[var(--m3-outline-variant)]/35 pb-2 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                  <div className="col-span-2 pr-2">Unit</div>
                  <div className="col-span-4 pr-2">Title &amp; Stats</div>
                  <div className="col-span-2 pr-2 text-right">Chars / Pages</div>
                  <div className="col-span-2 pr-2">Status</div>
                  <div className="col-span-2 text-right">Actions</div>
                </div>

                <div
                  ref={unitsScrollRef}
                  className="max-h-[600px] overflow-y-auto"
                >
                  <div
                    style={{
                      height: `${unitVirtualizer.getTotalSize()}px`,
                      width: "100%",
                      position: "relative",
                    }}
                  >
                    {unitVirtualizer.getVirtualItems().map((vRow) => {
                      const unit = units[vRow.index];
                      const unitStats = telemetry?.perUnit.find((u) => u.unitUid === unit.uid);
                      return (
                        <div
                          key={unit.uid}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            height: `${vRow.size}px`,
                            transform: `translateY(${vRow.start}px)`,
                          }}
                          className="grid grid-cols-12 items-center border-b border-[var(--m3-outline-variant)]/20 text-sm hover:bg-[var(--m3-surface)]/70"
                        >
                          <div className="col-span-2 flex items-center gap-2 truncate pr-2 text-xs font-semibold text-[var(--m3-primary)]">
                            {unit.coverBlobSha256 && (
                              <CoverImage
                                services={services}
                                sha256={unit.coverBlobSha256}
                                title={unit.title || `${unit.unitKind} ${unit.numberLabel}`}
                                className="h-[44px] w-[32px] shrink-0 rounded"
                              />
                            )}
                            <span className="truncate">
                              {unit.unitKind} {unit.numberLabel}
                            </span>
                          </div>
                          <div className="col-span-4 flex flex-col justify-center overflow-hidden pr-2 text-[var(--m3-on-surface)]">
                            <span className="truncate text-xs font-medium sm:text-sm">
                              {unit.title || "—"}
                            </span>
                            {unitStats && (unitStats.activeSeconds > 0 || unitStats.charsRead > 0) && (
                              <span className="m3-display-num truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                                {formatDuration(unitStats.activeSeconds + unitStats.lookupSeconds)}
                                {unitStats.charsRead > 0 ? ` · ${unitStats.charsRead.toLocaleString()} ch` : ""}
                                {unitStats.cph > 0 ? ` · ${Math.round(unitStats.cph).toLocaleString()} CPH` : ""}
                              </span>
                            )}
                          </div>
                          <div className="m3-display-num col-span-2 pr-2 text-right text-xs text-[var(--m3-on-surface-variant)]">
                            {unit.characterCount > 0
                              ? unit.characterCount.toLocaleString()
                              : unit.pageCount > 0
                                ? `${unit.pageCount.toLocaleString()} pp`
                                : "—"}
                          </div>
                          <div className="col-span-2 pr-2">
                            <select
                              value={unit.trackingStatus}
                              onChange={(e) =>
                                void handleUnitStatusChange(
                                  unit,
                                  e.target.value as TrackingStatus,
                                )
                              }
                              className="w-full rounded-full bg-[var(--m3-surface-high)] px-2 py-1 text-xs text-[var(--m3-on-surface)]"
                            >
                              {TRACKING_STATUSES.map((s) => (
                                <option key={s} value={s} className="bg-[var(--m3-surface-low)]">
                                  {s}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="col-span-2 text-right">
                            <div className="inline-flex items-center gap-0.5">
                              <button
                                type="button"
                                onClick={() => openEditUnit(unit)}
                                className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                                aria-label="Edit unit"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteUnit(unit.uid)}
                                className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-error)] cursor-pointer"
                                aria-label="Delete unit"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </section>

          <section className="m3-card-28 p-5 sm:p-6 lg:col-span-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                  Recent Sessions ({workSessions.length})
                </h2>
                <p className="text-xs text-[var(--m3-on-surface-variant)]">
                  Individual sessions logged for this work.
                </p>
              </div>
            </div>

            {workSessions.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-sm text-[var(--text-muted)]">
                No sessions logged for this work yet.
              </div>
            ) : (
              <div className="space-y-2">
                {workSessions.map((s) => {
                  const sourceLabel = formatSessionSourceLabel(s.source);
                  const totalSecs = s.activeReadingSeconds + s.lookupSeconds;
                  return (
                    <div
                      key={s.uid}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--m3-surface)] px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="m3-display-num font-semibold text-[var(--m3-on-surface)]">
                          {formatPrecisionDate(s.anchorDate, s.datePrecision)}
                        </span>
                        {sourceLabel && (
                          <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-surface-variant)]">
                            {sourceLabel}
                          </span>
                        )}
                        {s.unitLabel && (
                          <span className="truncate rounded-full bg-[var(--m3-primary-container)]/70 px-2 py-0.5 text-[10px] text-[var(--m3-on-primary-container)]">
                            {s.unitLabel}
                          </span>
                        )}
                        {s.notes && (
                          <span className="max-w-[220px] truncate text-[var(--m3-on-surface-variant)] xl:max-w-[360px]">
                            {s.notes}
                          </span>
                        )}
                      </div>
                      <div className="m3-display-num flex shrink-0 items-center gap-2.5 text-[var(--m3-on-surface-variant)]">
                        <span className="font-semibold text-[var(--m3-on-surface)]">
                          {formatDuration(totalSecs)}
                        </span>
                        {s.charactersRead > 0 && (
                          <span>{s.charactersRead.toLocaleString()} ch</span>
                        )}
                        {s.pagesRead > 0 && <span>{s.pagesRead} pp</span>}
                        {s.cardsMined > 0 && <span>{s.cardsMined} mined</span>}
                        <button
                          type="button"
                          onClick={() => void handleDeleteSession(s.uid)}
                          aria-label="Delete session"
                          title="Delete session"
                          className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-highest)] hover:text-[var(--m3-error)] cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {showSpeedModal && (
        <ReadingSpeedModal
          workTitle={work.title}
          currentSpeed={manualSpeed}
          saving={speedSaving}
          onSave={handleSaveReadingSpeed}
          onClose={() => setShowSpeedModal(false)}
        />
      )}
    </div>
  );
}
