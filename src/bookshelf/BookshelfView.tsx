import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  CheckSquare,
  CloudDownload,
  FolderSync,
  Images,
  Layers,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  Minus,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  DeleteItemsModal,
  type DeleteScope,
} from "../components/DeleteItemsModal";
import { CoverImage } from "../library/CoverImage";
import { SeriesLinkModal } from "../library/SeriesLinkModal";
import { EpubImportModal } from "../reader/EpubImportModal";
import { MediaAssetBindModal } from "../reader/MediaAssetBindModal";
import { WebnovelUpdateControl } from "../reader/WebnovelUpdateControl";
import type {
  AppServices,
  BookshelfUnit,
  BookshelfWork,
  Series,
  SyncTransferProgress,
  WorkSummary,
} from "../services/types";
import { flattenBookshelfToSeriesCandidates } from "./BookshelfSeriesModal";
import { examplePath } from "../utils/path";

const SHELF_PREFS_STORAGE_KEY = "kyaru:bookshelf:prefs:v1";
const MIN_ZOOM = 75;
const MAX_ZOOM = 150;
const ZOOM_STEP = 15;

type FormatFilter = "all" | "novel" | "manga";
type ProgressFilter = "all" | "reading" | "unread" | "finished";
type ShelfSort = "recent" | "title";

interface BookshelfPrefs {
  formatFilter: FormatFilter;
  progressFilter: ProgressFilter;
  sortBy: ShelfSort;
  gridZoom: number;
}

const DEFAULT_PREFS: BookshelfPrefs = {
  formatFilter: "all",
  progressFilter: "all",
  sortBy: "recent",
  gridZoom: 100,
};

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z)));
}

function parseBookshelfPrefs(raw: unknown): BookshelfPrefs | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<BookshelfPrefs>;
  return {
    formatFilter:
      parsed.formatFilter === "novel" || parsed.formatFilter === "manga"
        ? parsed.formatFilter
        : "all",
    progressFilter:
      parsed.progressFilter === "reading" ||
      parsed.progressFilter === "unread" ||
      parsed.progressFilter === "finished"
        ? parsed.progressFilter
        : "all",
    sortBy: parsed.sortBy === "title" ? "title" : "recent",
    gridZoom:
      typeof parsed.gridZoom === "number" ? clampZoom(parsed.gridZoom) : 100,
  };
}

function loadShelfPrefs(): BookshelfPrefs {
  try {
    if (typeof localStorage === "undefined") return DEFAULT_PREFS;
    const raw = localStorage.getItem(SHELF_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    return parseBookshelfPrefs(JSON.parse(raw)) ?? DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

function saveShelfPrefs(prefs: BookshelfPrefs): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SHELF_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // non-fatal UI preference failure
  }
}

function isMangaWork(work: BookshelfWork): boolean {
  const lower = work.subcategory.trim().toLowerCase();
  return (
    lower.includes("manga") ||
    lower.includes("comic") ||
    lower.includes("manhwa") ||
    lower.includes("webtoon") ||
    work.units.some((u) => u.surface === "manga")
  );
}

function effectiveUnitPercent(unit: BookshelfUnit): number {
  if (unit.isFinished) return 100;
  const clamped = Math.max(0, Math.min(100, unit.percentComplete));
  if (clamped > 0) return clamped;
  const pageMatch = /\bp\.\s*(\d+)\s*\/\s*(\d+)/i.exec(unit.progressLabel);
  if (pageMatch) {
    const cur = Number.parseInt(pageMatch[1], 10);
    const total = Number.parseInt(pageMatch[2], 10);
    if (cur > 0 && total > 0) {
      return Math.max(0, Math.min(100, (cur / total) * 100));
    }
  }
  const pctMatch = /(\d+(?:\.\d+)?)%/.exec(unit.progressLabel);
  if (pctMatch) {
    const parsed = Number.parseFloat(pctMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(0, Math.min(100, parsed));
    }
  }
  return 0;
}

function effectiveWorkPercent(work: BookshelfWork): number {
  if (work.isFinished) return 100;
  const clamped = Math.max(0, Math.min(100, work.overallPercentComplete));
  if (clamped > 0) return clamped;
  if (work.units.length === 0) return 0;
  const sum = work.units.reduce((acc, u) => acc + effectiveUnitPercent(u), 0);
  return Math.max(0, Math.min(100, sum / work.units.length));
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatCloudLabel(sizeBytes: number | null | undefined): string {
  if (typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes > 0) {
    return `Cloud · ${formatBytes(sizeBytes)}`;
  }
  return "Cloud";
}

function isUnitRemoteDownloadable(unit: BookshelfUnit): boolean {
  return !unit.isBound && Boolean(unit.connectHostAvailable || unit.cloudAvailable);
}

function formatRemoteSourceLabel(unit: BookshelfUnit): string {
  if (unit.connectHostAvailable) {
    const hostName = unit.connectHostName?.trim() || "Host";
    if (
      typeof unit.cloudSizeBytes === "number" &&
      Number.isFinite(unit.cloudSizeBytes) &&
      unit.cloudSizeBytes > 0
    ) {
      return `Host · ${hostName} · ${formatBytes(unit.cloudSizeBytes)}`;
    }
    return `Host · ${hostName}`;
  }
  return formatCloudLabel(unit.cloudSizeBytes);
}

function formatDownloadProgress(progress: SyncTransferProgress): string {
  if (progress.totalBytes > 0 && progress.bytesTransferred > 0) {
    if (progress.totalBytes >= 1024 * 1024 && progress.bytesTransferred >= 1024 * 1024) {
      const doneMb = (progress.bytesTransferred / (1024 * 1024)).toFixed(1);
      const totalMb = (progress.totalBytes / (1024 * 1024)).toFixed(1);
      return `Downloading · ${doneMb} / ${totalMb} MB`;
    }
    return `Downloading · ${formatBytes(progress.bytesTransferred)} / ${formatBytes(progress.totalBytes)}`;
  }
  return "Downloading…";
}

function formatUnitProgressLabel(unit: BookshelfUnit): string {
  if (unit.isFinished) return "Finished";
  const pct = effectiveUnitPercent(unit);
  if (
    !unit.isBound &&
    !unit.cloudAvailable &&
    !unit.connectHostAvailable &&
    pct <= 0
  ) {
    return "No file";
  }
  const rounded = Math.round(pct);
  if (rounded > 0) return `${rounded}%`;
  if (pct > 0) return "1%";
  return "Unread";
}

function formatUnitHeading(unit: BookshelfUnit): string {
  const prefix =
    unit.unitKind === "volume"
      ? "Vol."
      : unit.unitKind === "chapter"
        ? "Ch."
        : unit.unitKind === "episode"
          ? "Ep."
          : unit.unitKind === "route"
            ? "Route"
            : "Part";
  const num = unit.numberLabel.trim();
  if (!num) return unit.title.trim() || prefix;
  if (/^(?:vol\.?|ch\.?|ep\.?|route|part)\s+/i.test(num)) {
    return num;
  }
  return `${prefix} ${num}`;
}

function formatBookshelfSummary(work: BookshelfWork): string {
  if (work.isFinished) return "Finished";
  const resumeUnit =
    work.units.find((u) => u.uid === work.resumeUnitUid) ??
    work.units.find((u) => u.isBound) ??
    work.units[0] ??
    null;

  if (work.units.length <= 1) {
    if (resumeUnit) {
      const label = formatUnitProgressLabel(resumeUnit);
      return label === "No file" ? "Unread" : label;
    }
    const pct = effectiveWorkPercent(work);
    const rounded = Math.round(pct);
    return rounded > 0 ? `${rounded}%` : pct > 0 ? "1%" : "Unread";
  }

  const rawUnitLabel = resumeUnit
    ? formatUnitProgressLabel(resumeUnit)
    : (() => {
        const pct = effectiveWorkPercent(work);
        const rounded = Math.round(pct);
        return rounded > 0 ? `${rounded}%` : pct > 0 ? "1%" : "Unread";
      })();
  const cleanUnitLabel = rawUnitLabel === "No file" ? "Unread" : rawUnitLabel;
  const rawShortLabel = work.resumeUnitLabel.trim();
  const safeShortLabel =
    rawShortLabel && !/^ch\./i.test(rawShortLabel) ? rawShortLabel : "";
  return safeShortLabel
    ? `${safeShortLabel} · ${cleanUnitLabel}`
    : cleanUnitLabel;
}

function workProgressBucket(work: BookshelfWork): Exclude<ProgressFilter, "all"> {
  if (work.isFinished) return "finished";
  const summary = formatBookshelfSummary(work);
  if (effectiveWorkPercent(work) <= 0 && summary.endsWith("Unread")) {
    return "unread";
  }
  return "reading";
}

export interface BookshelfViewProps {
  services: AppServices;
  refreshNonce?: number;
  onTitleChange: (label: string) => void;
  onOpenReader: (workUid: string, unitUid: string) => void;
  onShelfMutated?: () => void;
}

export function BookshelfView({
  services,
  refreshNonce = 0,
  onTitleChange,
  onOpenReader,
  onShelfMutated,
}: BookshelfViewProps) {
  const [books, setBooks] = useState<BookshelfWork[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [prefs, setPrefs] = useState<BookshelfPrefs>(() => loadShelfPrefs());
  const [storageFilter, setStorageFilter] = useState<"all" | "on_device">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSeriesUid, setSelectedSeriesUid] = useState<string | null>(null);
  const [volumeViewModeOverride, setVolumeViewModeOverride] = useState<
    "grid" | "list" | null
  >(null);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedWorkUids, setSelectedWorkUids] = useState<Set<string>>(
    () => new Set(),
  );
  const [openMenuWorkUid, setOpenMenuWorkUid] = useState<string | null>(null);
  const [seriesModalWorkUids, setSeriesModalWorkUids] = useState<
    string[] | null
  >(null);
  const [seriesNotice, setSeriesNotice] = useState<{
    text: string;
    targetWorkUid: string;
  } | null>(null);

  const [renamingWorkUid, setRenamingWorkUid] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const [importModalMode, setImportModalMode] = useState<"novel" | "manga" | null>(
    null,
  );
  const [importExistingWorks, setImportExistingWorks] = useState<WorkSummary[]>([]);
  const [bindTarget, setBindTarget] = useState<{
    work: Pick<BookshelfWork, "uid" | "title">;
    unit: BookshelfUnit;
  } | null>(null);

  const [showRelinkBar, setShowRelinkBar] = useState(false);
  const [relinkFolder, setRelinkFolder] = useState("");
  const [relinkBusy, setRelinkBusy] = useState(false);
  const [relinkNotice, setRelinkNotice] = useState<string | null>(null);

  const [downloadsByUnit, setDownloadsByUnit] = useState<
    Record<string, SyncTransferProgress>
  >({});
  const mountedRef = useRef(true);
  const activeDownloadUidsRef = useRef<Set<string>>(new Set());
  const activeUnsubsRef = useRef<Set<() => void>>(new Set());

  useEffect(() => {
    if (!openMenuWorkUid) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-bookshelf-card-menu]")) return;
      setOpenMenuWorkUid(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuWorkUid(null);
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenuWorkUid]);

  useEffect(() => {
    mountedRef.current = true;
    const unsubs = activeUnsubsRef.current;
    return () => {
      mountedRef.current = false;
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // ignore cleanup failure
        }
      }
      unsubs.clear();
    };
  }, []);

  const updatePrefs = useCallback(
    (patch: Partial<BookshelfPrefs>) => {
      setPrefs((prev) => {
        const next: BookshelfPrefs = {
          ...prev,
          ...patch,
          gridZoom:
            patch.gridZoom !== undefined ? clampZoom(patch.gridZoom) : prev.gridZoom,
        };
        saveShelfPrefs(next);
        if (
          typeof services.getPortableUiPrefs === "function" &&
          typeof services.savePortableUiPrefs === "function"
        ) {
          void services
            .getPortableUiPrefs()
            .then((existing) =>
              services.savePortableUiPrefs({
                ...(existing && typeof existing === "object" ? existing : {}),
                bookshelfPrefs: next,
              }),
            )
            .catch(() => {
              // Non-fatal portable UI prefs sync failure
            });
        }
        return next;
      });
    },
    [services],
  );

  const loadBookshelf = useCallback(async () => {
    setError(null);
    try {
      const data = await services.getReadingBookshelf();
      setBooks(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [services]);

  const handleDownloadAndRead = useCallback(
    async (workUid: string, unit: BookshelfUnit) => {
      if (activeDownloadUidsRef.current.has(unit.uid)) return;
      activeDownloadUidsRef.current.add(unit.uid);
      setError(null);
      setDownloadsByUnit((prev) => ({
        ...prev,
        [unit.uid]: {
          unitUid: unit.uid,
          sha256: unit.mediaAssetSha256 ?? "",
          bytesTransferred: 0,
          totalBytes: unit.cloudSizeBytes ?? 0,
        },
      }));

      let unsubscribe: (() => void) | null = null;
      try {
        if (typeof services.subscribeMediaDownloadProgress === "function") {
          unsubscribe = await services.subscribeMediaDownloadProgress((prog) => {
            if (!mountedRef.current) return;
            if (
              prog.unitUid === unit.uid ||
              (!prog.unitUid &&
                unit.mediaAssetSha256 &&
                prog.sha256 === unit.mediaAssetSha256)
            ) {
              setDownloadsByUnit((prev) => ({
                ...prev,
                [unit.uid]: prog,
              }));
            }
          });
          if (unsubscribe) {
            activeUnsubsRef.current.add(unsubscribe);
          }
        }

        await services.downloadSyncedUnitMedia(unit.uid);
        if (!mountedRef.current) return;
        await loadBookshelf();
        if (!mountedRef.current) return;
        onShelfMutated?.();
        onOpenReader(workUid, unit.uid);
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (unsubscribe) {
          unsubscribe();
          activeUnsubsRef.current.delete(unsubscribe);
        }
        activeDownloadUidsRef.current.delete(unit.uid);
        if (mountedRef.current) {
          setDownloadsByUnit((prev) => {
            if (!(unit.uid in prev)) return prev;
            const next = { ...prev };
            delete next[unit.uid];
            return next;
          });
        }
      }
    },
    [services, loadBookshelf, onShelfMutated, onOpenReader],
  );

  useEffect(() => {
    void loadBookshelf();
  }, [loadBookshelf, refreshNonce]);

  useEffect(() => {
    if (typeof services.getPortableUiPrefs !== "function") return;
    let cancelled = false;
    void services
      .getPortableUiPrefs()
      .then((remote) => {
        if (cancelled || !remote || typeof remote !== "object") return;
        const parsed = parseBookshelfPrefs(remote.bookshelfPrefs);
        if (parsed) {
          saveShelfPrefs(parsed);
          setPrefs(parsed);
        }
      })
      .catch(() => {
        // Non-fatal portable UI prefs hydration failure
      });
    return () => {
      cancelled = true;
    };
  }, [services, refreshNonce]);

  const selectedSeries = useMemo(
    () =>
      selectedSeriesUid
        ? books.find(
            (b) =>
              b.uid === selectedSeriesUid ||
              (b.seriesUid && b.seriesUid === selectedSeriesUid),
          ) ?? null
        : null,
    [books, selectedSeriesUid],
  );

  useEffect(() => {
    setVolumeViewModeOverride(null);
  }, [selectedSeriesUid]);

  const defaultVolumeViewMode: "grid" | "list" = useMemo(() => {
    if (!selectedSeries) return "grid";
    if (selectedSeries.webnovelUrl) return "list";
    if (
      selectedSeries.units.length > 0 &&
      selectedSeries.units.every(
        (u) => u.unitKind === "chapter" && !u.coverBlobSha256,
      )
    ) {
      return "list";
    }
    return "grid";
  }, [selectedSeries]);

  const effectiveVolumeViewMode: "grid" | "list" =
    volumeViewModeOverride ?? defaultVolumeViewMode;

  useEffect(() => {
    if (selectedSeries) {
      onTitleChange(selectedSeries.title);
    } else {
      onTitleChange("Bookshelf");
    }
  }, [selectedSeries, onTitleChange]);

  const openImportModal = async (mode: "novel" | "manga") => {
    setError(null);
    try {
      const snap = await services.getLibrarySnapshot({ includeArchived: false });
      setImportExistingWorks(snap.works.filter((w) => w.category === "Reading"));
    } catch {
      setImportExistingWorks([]);
    }
    setImportModalMode(mode);
  };

  const isWeb = services.kind === "web";

  const runRelinkFolder = async (folderPath: string) => {
    if (!selectedSeries || !folderPath.trim()) return;
    setRelinkBusy(true);
    setRelinkNotice(null);
    setError(null);
    try {
      const res = await services.relinkWorkMediaFolder(
        selectedSeries.seriesUid ?? selectedSeries.uid,
        folderPath.trim(),
      );
      setRelinkNotice(
        `Matched ${res.matchedCount} unit(s), skipped ${res.skippedCount}, unmatched ${res.unmatchedUnitUids.length}.`,
      );
      await loadBookshelf();
      onShelfMutated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelinkBusy(false);
    }
  };

  const handleRelinkButtonClick = async () => {
    if (!selectedSeries) return;
    if (isWeb) {
      setShowRelinkBar((v) => !v);
      setRelinkNotice(null);
      return;
    }
    setRelinkNotice(null);
    setError(null);
    let picked: string | null = null;
    try {
      picked = await services.pickLocalFolder("Select Bookshelf Folder to Relink");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!picked?.trim()) return;
    await runRelinkFolder(picked);
  };

  const handleRelinkSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runRelinkFolder(relinkFolder);
  };

  const hasRemoteBooks = useMemo(
    () => books.some((b) => b.units.some((u) => isUnitRemoteDownloadable(u))),
    [books],
  );

  const filteredBooks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = books.filter((b) => {
      if (
        storageFilter === "on_device" &&
        !b.units.some((u) => u.isBound)
      ) {
        return false;
      }
      if (prefs.formatFilter === "manga" && !isMangaWork(b)) return false;
      if (prefs.formatFilter === "novel" && isMangaWork(b)) return false;
      if (
        prefs.progressFilter !== "all" &&
        workProgressBucket(b) !== prefs.progressFilter
      ) {
        return false;
      }
      if (q) {
        const hay = `${b.title} ${b.variant} ${b.subcategory}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (prefs.sortBy === "title") {
        return a.title.localeCompare(b.title, "ja");
      }
      return b.lastReadAt - a.lastReadAt || b.updatedAt - a.updatedAt;
    });
  }, [
    books,
    prefs.formatFilter,
    prefs.progressFilter,
    prefs.sortBy,
    searchQuery,
    storageFilter,
  ]);

  const posterMinWidth = Math.round(182 * (prefs.gridZoom / 100));
  const volumeMinWidth = Math.max(
    110,
    Math.min(160, Math.round(124 * (prefs.gridZoom / 100))),
  );

  const cancelRenameWork = useCallback(() => {
    setRenamingWorkUid(null);
    setRenameDraft("");
    setRenameError(null);
  }, []);

  const startRenameWork = useCallback(
    (work: Pick<BookshelfWork, "uid" | "title">) => {
      setOpenMenuWorkUid(null);
      setRenamingWorkUid(work.uid);
      setRenameDraft(work.title);
      setRenameError(null);
    },
    [],
  );

  useEffect(() => {
    if (!renamingWorkUid) return;
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [renamingWorkUid]);

  const submitRenameWork = useCallback(
    async (workUid: string, currentTitle: string) => {
      if (renameBusy) return;
      const trimmed = renameDraft.trim();
      if (!trimmed) {
        setRenameError("Series title cannot be empty.");
        return;
      }
      if (trimmed === currentTitle.trim()) {
        cancelRenameWork();
        return;
      }

      setRenameBusy(true);
      setRenameError(null);
      try {
        const detail = await services.getWorkDetail(workUid);
        const targetVariant = detail.work.variant.trim();
        const duplicateOnShelf = books.find(
          (b) =>
            b.uid !== detail.work.uid &&
            b.title.trim() === trimmed &&
            b.variant.trim() === targetVariant,
        );
        if (duplicateOnShelf) {
          throw new Error(
            targetVariant
              ? `A series named "${trimmed}" (${targetVariant}) already exists.`
              : `A series named "${trimmed}" already exists.`,
          );
        }

        await services.updateWork({
          uid: detail.work.uid,
          title: trimmed,
          variant: detail.work.variant,
          category: detail.work.category,
          subcategory: detail.work.subcategory,
          status: detail.work.status,
          trackingStatus: detail.work.trackingStatus,
          language: detail.work.language,
          description: detail.work.description,
          coverBlobSha256: detail.work.coverBlobSha256,
          characterCountTarget: detail.work.characterCountTarget,
          unitCountTarget: detail.work.unitCountTarget,
          extraData: detail.work.extraData,
          tagUids: detail.tags.map((t) => t.uid),
        });

        await loadBookshelf();
        if (!mountedRef.current) return;
        cancelRenameWork();
        onShelfMutated?.();
      } catch (err) {
        if (mountedRef.current) {
          setRenameError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRenameBusy(false);
        }
      }
    },
    [
      books,
      cancelRenameWork,
      loadBookshelf,
      onShelfMutated,
      renameBusy,
      renameDraft,
      services,
    ],
  );

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      const next = !prev;
      if (!next) {
        setSelectedWorkUids(new Set());
      } else {
        setOpenMenuWorkUid(null);
        setSeriesNotice(null);
        cancelRenameWork();
      }
      return next;
    });
  }, [cancelRenameWork]);

  const toggleBookSelected = useCallback((workUid: string) => {
    setSelectedWorkUids((prev) => {
      const next = new Set(prev);
      if (next.has(workUid)) {
        next.delete(workUid);
      } else {
        next.add(workUid);
      }
      return next;
    });
  }, []);

  const selectAllFiltered = useCallback(() => {
    setSelectedWorkUids(new Set(filteredBooks.map((b) => b.uid)));
  }, [filteredBooks]);

  const clearSelection = useCallback(() => {
    setSelectedWorkUids(new Set());
  }, []);

  const openSeriesModalFor = useCallback(
    (workUids: string[]) => {
      if (workUids.length === 0) return;
      setOpenMenuWorkUid(null);
      cancelRenameWork();
      setError(null);
      setSeriesModalWorkUids(workUids);
    },
    [cancelRenameWork],
  );

  const seriesModalBooks = useMemo(() => {
    if (!seriesModalWorkUids || seriesModalWorkUids.length === 0) return [];
    const uidSet = new Set(seriesModalWorkUids);
    return books.filter((b) => uidSet.has(b.uid));
  }, [books, seriesModalWorkUids]);

  const seriesLinkPayload = useMemo(
    () => flattenBookshelfToSeriesCandidates(seriesModalBooks),
    [seriesModalBooks],
  );

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const book of books) {
      if (selectedWorkUids.has(book.uid)) count += 1;
    }
    return count;
  }, [books, selectedWorkUids]);

  const handleSeriesSaved = useCallback(
    async (series: Series) => {
      const linkedCount = seriesLinkPayload.candidates.length;
      setSeriesModalWorkUids(null);
      setSelectionMode(false);
      setSelectedWorkUids(new Set());
      const unitWord = linkedCount === 1 ? "book" : "books";
      setSeriesNotice({
        text: `Linked ${linkedCount} ${unitWord} into "${series.title}"`,
        targetWorkUid: series.uid,
      });
      await loadBookshelf();
      onShelfMutated?.();
    },
    [loadBookshelf, onShelfMutated, seriesLinkPayload.candidates.length],
  );

  const [deleteTarget, setDeleteTarget] = useState<{
    workUids: string[];
    names: string[];
  } | null>(null);
  const [deletingWorks, setDeletingWorks] = useState(false);

  const openDeleteModalForBooks = useCallback((targets: BookshelfWork[]) => {
    const workUids = Array.from(
      new Set(
        targets.flatMap((book) => {
          const fromUnits = book.units
            .map((u) => u.workUid?.trim())
            .filter((uid): uid is string => Boolean(uid));
          return fromUnits.length > 0 ? fromUnits : [book.uid];
        }),
      ),
    );
    if (workUids.length === 0) return;
    setDeleteTarget({
      workUids,
      names: targets.map((b) => b.title),
    });
  }, []);

  const handleConfirmDeleteWorks = useCallback(
    async (scope: DeleteScope, driveConnected: boolean) => {
      if (!deleteTarget || deletingWorks) return;
      setDeletingWorks(true);
      setError(null);
      const localOnly = scope === "local_only";
      let deletedCount = 0;
      try {
        // Delete the work's units (files/volumes) rather than the Work row itself:
        // unit FKs are `ON DELETE SET NULL`, so sessions, events, and rollups stay
        // intact in Stats → Media, whereas deleting the Work would cascade them away.
        for (const uid of deleteTarget.workUids) {
          const detail = await services.getWorkDetail(uid);
          for (const unit of detail.units) {
            await services.deleteUnit(unit.uid, { localOnly });
          }
          deletedCount += 1;
        }
        let syncedDrive = false;
        if (!localOnly && driveConnected) {
          try {
            await services.runSync();
            syncedDrive = true;
          } catch {
            // Tombstones are recorded; next sync will propagate deletion
          }
        }
        setDeleteTarget(null);
        setSelectionMode(false);
        setSelectedWorkUids(new Set());
        if (
          selectedSeriesUid &&
          deleteTarget.workUids.includes(selectedSeriesUid)
        ) {
          setSelectedSeriesUid(null);
        }
        await loadBookshelf();
        onShelfMutated?.();
        setRelinkNotice(
          localOnly
            ? `Deleted ${deletedCount} work${deletedCount === 1 ? "" : "s"} locally (kept on Google Drive). Statistics kept in Stats.`
            : syncedDrive
              ? `Deleted ${deletedCount} work${deletedCount === 1 ? "" : "s"} from Kyaru and Google Drive. Statistics kept in Stats.`
              : `Deleted ${deletedCount} work${deletedCount === 1 ? "" : "s"} (Drive deletion queued for next sync). Statistics kept in Stats.`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        if (deletedCount > 0) {
          await loadBookshelf();
          onShelfMutated?.();
        }
      } finally {
        setDeletingWorks(false);
      }
    },
    [
      deleteTarget,
      deletingWorks,
      loadBookshelf,
      onShelfMutated,
      selectedSeriesUid,
      services,
    ],
  );

  const sharedModals = (
    <>
      {importModalMode !== null && (
        <EpubImportModal
          services={services}
          existingWorks={importExistingWorks}
          mode={importModalMode}
          onImported={() => {
            void loadBookshelf();
            onShelfMutated?.();
          }}
          onOpenReader={(wUid, uUid) => {
            setImportModalMode(null);
            onOpenReader(wUid, uUid);
          }}
          onClose={() => setImportModalMode(null)}
        />
      )}

      {bindTarget && (
        <MediaAssetBindModal
          services={services}
          work={{ ...bindTarget.work, category: "Reading" }}
          unit={bindTarget.unit}
          onClose={() => setBindTarget(null)}
          onUnitUpdated={() => {
            void loadBookshelf();
            onShelfMutated?.();
          }}
          onOpenReader={(wUid, uUid) => {
            setBindTarget(null);
            onOpenReader(wUid, uUid);
          }}
        />
      )}

      <DeleteItemsModal
        open={deleteTarget !== null}
        services={services}
        title={
          deleteTarget && deleteTarget.names.length > 1
            ? `Delete ${deleteTarget.names.length} works?`
            : "Delete this work?"
        }
        itemSummary={
          deleteTarget && deleteTarget.workUids.length > 1
            ? `${deleteTarget.workUids.length} works and their files will be deleted.`
            : "This work and its files will be deleted."
        }
        notice="Reading statistics and history will be kept in Stats → Media."
        itemNames={deleteTarget?.names}
        busy={deletingWorks}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDeleteWorks}
      />
    </>
  );

  if (selectedSeries) {
    const isRenamingSelectedSeries = renamingWorkUid === selectedSeries.uid;
    return (
      <div className="mx-auto w-full max-w-[2200px] space-y-5 px-5 py-6 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={() => {
              cancelRenameWork();
              setSelectedSeriesUid(null);
              setShowRelinkBar(false);
              setRelinkNotice(null);
            }}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Bookshelf</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={relinkBusy}
              onClick={() => void handleRelinkButtonClick()}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              {relinkBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FolderSync className="h-3.5 w-3.5" />
              )}
              <span>Relink Folder</span>
            </button>
            <button
              type="button"
              onClick={() =>
                void openImportModal(isMangaWork(selectedSeries) ? "manga" : "novel")
              }
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
            >
              {isMangaWork(selectedSeries) ? (
                <Images className="h-3.5 w-3.5" />
              ) : (
                <BookOpen className="h-3.5 w-3.5" />
              )}
              <span>
                {isMangaWork(selectedSeries) ? "Import Manga" : "Import Novel"}
              </span>
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-2xl bg-[var(--m3-error)]/15 px-4 py-2.5 text-xs text-[var(--m3-error)]">
            {error}
          </div>
        )}

        {relinkNotice && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 py-2.5 text-xs text-[var(--m3-on-surface)]"
          >
            <span>{relinkNotice}</span>
            <button
              type="button"
              onClick={() => setRelinkNotice(null)}
              className="text-[11px] font-medium text-[var(--m3-primary)] hover:underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {isWeb && showRelinkBar && (
          <form
            onSubmit={(e) => void handleRelinkSubmit(e)}
            className="m3-card-20 flex flex-wrap items-center gap-2.5 p-4"
          >
            <input
              type="text"
              value={relinkFolder}
              onChange={(e) => setRelinkFolder(e.target.value)}
              placeholder={examplePath({
                unix: "/path/to/bookshelf/folder (matches SHA-256 first, then filename)",
                windows: "C:\\Users\\you\\Books (matches SHA-256 first, then filename)",
              })}
              className="h-10 min-w-[220px] flex-1 rounded-full bg-[var(--m3-surface-high)] px-4 font-mono text-xs text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:outline-none focus:ring-2 focus:ring-[var(--m3-primary)]"
            />
            <button
              type="submit"
              disabled={relinkBusy || !relinkFolder.trim()}
              className="h-10 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {relinkBusy ? "Scanning..." : "Scan & Relink"}
            </button>
          </form>
        )}

        <section className="m3-card-28 flex flex-col items-start gap-6 p-5 sm:flex-row sm:p-6">
          <CoverImage
            services={services}
            sha256={selectedSeries.coverBlobSha256}
            title={selectedSeries.title}
            className="h-52 w-36 shrink-0 self-center rounded-2xl shadow-lg sm:self-start"
          />
          <div className="min-w-0 flex-1 space-y-3">
            {isRenamingSelectedSeries ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitRenameWork(selectedSeries.uid, selectedSeries.title);
                }}
                className="w-full max-w-xl space-y-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={renameInputRef}
                    type="text"
                    aria-label="Series title"
                    value={renameDraft}
                    disabled={renameBusy}
                    onChange={(e) => {
                      setRenameDraft(e.target.value);
                      if (renameError) setRenameError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!renameBusy) cancelRenameWork();
                      } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void submitRenameWork(
                          selectedSeries.uid,
                          selectedSeries.title,
                        );
                      }
                    }}
                    placeholder="Enter series title..."
                    className="h-9 min-w-[200px] flex-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 text-sm font-semibold text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={renameBusy}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                  >
                    {renameBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    disabled={renameBusy}
                    onClick={cancelRenameWork}
                    className="inline-flex h-9 shrink-0 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                  >
                    <span>Cancel</span>
                  </button>
                </div>
                {renameError && (
                  <p role="alert" className="px-2 text-xs text-[var(--m3-error)]">
                    {renameError}
                  </p>
                )}
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-bold tracking-tight text-[var(--m3-on-surface)]">
                  {selectedSeries.title}
                </h1>
                <button
                  type="button"
                  onClick={() => startRenameWork(selectedSeries)}
                  aria-label="Rename series"
                  title="Rename series"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-xs font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                >
                  <Pencil className="h-3 w-3" />
                  <span>Rename</span>
                </button>
                <span className="rounded-full bg-[var(--m3-surface-high)] px-3 py-0.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                  {selectedSeries.subcategory}
                </span>
                <span className="m3-display-num rounded-full bg-[var(--m3-primary-container)] px-3 py-0.5 text-xs font-semibold text-[var(--m3-on-primary-container)]">
                  {selectedSeries.boundUnitCount}/{selectedSeries.units.length} files ready
                </span>
              </div>
            )}
            {selectedSeries.description && (
              <p className="max-w-2xl text-sm leading-relaxed text-[var(--m3-on-surface-variant)]">
                {selectedSeries.description}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {(() => {
                const heroUnit =
                  selectedSeries.units.find(
                    (u) => u.uid === selectedSeries.resumeUnitUid,
                  ) ??
                  selectedSeries.units[0] ??
                  null;
                const heroWorkUid = heroUnit?.workUid ?? selectedSeries.uid;
                const heroWorkTitle =
                  heroUnit?.workTitle?.trim() || selectedSeries.title;
                const heroBound = Boolean(heroUnit?.isBound);
                const heroCloudAvailable = Boolean(
                  heroUnit && isUnitRemoteDownloadable(heroUnit),
                );
                const heroDownload = heroUnit
                  ? downloadsByUnit[heroUnit.uid] ?? null
                  : null;
                return (
                  <button
                    type="button"
                    disabled={Boolean(heroDownload)}
                    onClick={() => {
                      if (heroUnit && heroCloudAvailable) {
                        void handleDownloadAndRead(heroWorkUid, heroUnit);
                      } else if (heroUnit && !heroBound) {
                        setBindTarget({
                          work: {
                            uid: heroWorkUid,
                            title: heroWorkTitle,
                          },
                          unit: heroUnit,
                        });
                      } else if (heroUnit) {
                        onOpenReader(heroWorkUid, heroUnit.uid);
                      } else {
                        onOpenReader(
                          heroWorkUid,
                          selectedSeries.resumeUnitUid,
                        );
                      }
                    }}
                    className="inline-flex h-10 items-center gap-2 rounded-full bg-[var(--m3-primary)] px-5 text-xs font-semibold tabular-nums text-[var(--m3-on-primary)] shadow-md transition hover:opacity-90 disabled:opacity-60 cursor-pointer"
                  >
                    {heroDownload ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{formatDownloadProgress(heroDownload)}</span>
                      </>
                    ) : heroCloudAvailable ? (
                      <>
                        <CloudDownload className="h-3.5 w-3.5" />
                        <span>Download &amp; Read ({selectedSeries.resumeUnitLabel})</span>
                      </>
                    ) : heroUnit && !heroBound ? (
                      <>
                        <Link2 className="h-3.5 w-3.5" />
                        <span>Bind file ({selectedSeries.resumeUnitLabel})</span>
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5" />
                        <span>Read {selectedSeries.resumeUnitLabel}</span>
                      </>
                    )}
                  </button>
                );
              })()}
              <span className="text-xs text-[var(--m3-on-surface-variant)]">
                Progress: {formatBookshelfSummary(selectedSeries)}
              </span>
            </div>
            {selectedSeries.webnovelUrl && (
              <div className="border-t border-[var(--m3-outline-variant)]/40 pt-3">
                <WebnovelUpdateControl
                  services={services}
                  workUid={selectedSeries.units[0]?.workUid ?? selectedSeries.uid}
                  provider={selectedSeries.webnovelProvider}
                  url={selectedSeries.webnovelUrl}
                  chaptersCount={selectedSeries.webnovelChaptersCount}
                  onUpdated={() => {
                    void loadBookshelf();
                    onShelfMutated?.();
                  }}
                />
              </div>
            )}
          </div>
        </section>

        <section className="m3-card-28 space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <h2 className="text-base font-semibold text-[var(--m3-on-surface)]">
                Volumes
              </h2>
              <span className="m3-display-num text-xs text-[var(--m3-on-surface-variant)]">
                {selectedSeries.units.length} volumes
              </span>
            </div>

            <div
              className="inline-flex h-8 items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-0.5 text-xs"
              role="group"
              aria-label="Volume display mode"
            >
              <button
                type="button"
                aria-pressed={effectiveVolumeViewMode === "grid"}
                onClick={() => setVolumeViewModeOverride("grid")}
                className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 font-medium transition cursor-pointer ${
                  effectiveVolumeViewMode === "grid"
                    ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                    : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span>Grid</span>
              </button>
              <button
                type="button"
                aria-pressed={effectiveVolumeViewMode === "list"}
                onClick={() => setVolumeViewModeOverride("list")}
                className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 font-medium transition cursor-pointer ${
                  effectiveVolumeViewMode === "list"
                    ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                    : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                <List className="h-3.5 w-3.5" />
                <span>List</span>
              </button>
            </div>
          </div>

          {effectiveVolumeViewMode === "grid" ? (
            <div
              data-volume-view="grid"
              className="grid gap-4"
              style={{
                gridTemplateColumns: `repeat(auto-fill, minmax(${volumeMinWidth}px, 1fr))`,
              }}
            >
              {selectedSeries.units.map((unit) => {
                const barPct = unit.isFinished
                  ? 100
                  : Math.max(
                      0,
                      Math.min(100, Math.round(effectiveUnitPercent(unit))),
                    );
                const progressText = formatUnitProgressLabel(unit);
                const unitCloudAvailable = isUnitRemoteDownloadable(unit);
                const unitDownload = downloadsByUnit[unit.uid] ?? null;
                const isResumeUnit = unit.uid === selectedSeries.resumeUnitUid;
                const volPill =
                  unit.seriesLabel.trim() || formatUnitHeading(unit);
                const volumeTitle =
                  unit.title.trim() ||
                  unit.workTitle.trim() ||
                  formatUnitHeading(unit);
                const unitWorkTitle =
                  unit.workTitle.trim() || selectedSeries.title;
                const hasDistinctCover = Boolean(unit.coverBlobSha256);
                const statusSubtitle = unitDownload
                  ? formatDownloadProgress(unitDownload)
                  : unitCloudAvailable
                    ? formatRemoteSourceLabel(unit)
                    : progressText;

                const handlePrimaryVolumeAction = () => {
                  if (unitCloudAvailable) {
                    void handleDownloadAndRead(unit.workUid, unit);
                  } else if (unit.isBound) {
                    onOpenReader(unit.workUid, unit.uid);
                  } else {
                    setBindTarget({
                      work: { uid: unit.workUid, title: unitWorkTitle },
                      unit,
                    });
                  }
                };

                return (
                  <div
                    key={unit.uid}
                    data-volume-unit-uid={unit.uid}
                    className="group flex min-w-0 flex-col"
                  >
                    <div className="relative aspect-[5/7] w-full">
                      <button
                        type="button"
                        disabled={Boolean(unitDownload)}
                        onClick={handlePrimaryVolumeAction}
                        aria-label={`${
                          unitCloudAvailable
                            ? "Download & Read"
                            : unit.isBound
                              ? "Read"
                              : "Bind File"
                        } ${volumeTitle}`}
                        className={`relative block h-full w-full overflow-hidden rounded-2xl bg-[var(--m3-surface-high)] text-left shadow-sm transition cursor-pointer disabled:cursor-wait ${
                          isResumeUnit
                            ? "ring-2 ring-[var(--m3-primary)] ring-offset-2 ring-offset-[var(--m3-surface-low)]"
                            : ""
                        }`}
                      >
                        {hasDistinctCover ? (
                          <CoverImage
                            services={services}
                            sha256={unit.coverBlobSha256}
                            title={volumeTitle}
                            className="h-full w-full rounded-none object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                          />
                        ) : (
                          <div
                            data-volume-spine-fallback="true"
                            className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden bg-[var(--m3-surface-high)] px-3 py-4 text-center"
                          >
                            {selectedSeries.coverBlobSha256 && (
                              <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-0 opacity-20 blur-[2px]"
                              >
                                <CoverImage
                                  services={services}
                                  sha256={selectedSeries.coverBlobSha256}
                                  title=""
                                  className="h-full w-full rounded-none object-cover"
                                />
                              </div>
                            )}
                            <span className="relative z-10 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--m3-on-primary-container)]">
                              {volPill}
                            </span>
                            <span className="relative z-10 mt-2 line-clamp-2 text-xs font-semibold leading-snug text-[var(--m3-on-surface)]">
                              {volumeTitle}
                            </span>
                          </div>
                        )}

                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/75 via-black/25 to-transparent" />

                        {/* Top-left Vol. N / seriesLabel pill */}
                        <span className="absolute left-2 top-2 max-w-[70%] truncate rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-bold text-white backdrop-blur-sm">
                          {volPill}
                        </span>

                        {/* Top-right state badge */}
                        {unit.isFinished ? (
                          <span
                            title="Finished"
                            className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/90 text-white shadow-sm"
                          >
                            <Check className="h-3 w-3" />
                          </span>
                        ) : unitDownload ? (
                          <span
                            title="Downloading"
                            className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--m3-primary)] text-[var(--m3-on-primary)] shadow-sm"
                          >
                            <Loader2 className="h-3 w-3 animate-spin" />
                          </span>
                        ) : unitCloudAvailable ? (
                          <span
                            title={formatRemoteSourceLabel(unit)}
                            className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-sm"
                          >
                            <CloudDownload className="h-3 w-3" />
                          </span>
                        ) : !unit.isBound ? (
                          <span
                            title="Unbound file"
                            className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-amber-500/90 text-white shadow-sm"
                          >
                            <Link2 className="h-3 w-3" />
                          </span>
                        ) : null}

                        {/* Hover CTA pill */}
                        <div
                          className={`pointer-events-none absolute inset-x-2 bottom-3.5 flex items-center justify-center transition-all duration-200 ${
                            unitDownload
                              ? "translate-y-0 opacity-100"
                              : "translate-y-1 opacity-0 group-hover:translate-y-0 group-hover:opacity-100"
                          }`}
                        >
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--m3-on-primary)] shadow-md">
                            {unitDownload ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : unitCloudAvailable ? (
                              <CloudDownload className="h-3 w-3" />
                            ) : unit.isBound ? (
                              <Play className="h-3 w-3" />
                            ) : (
                              <Link2 className="h-3 w-3" />
                            )}
                            <span>
                              {unitDownload
                                ? "Downloading…"
                                : unitCloudAvailable
                                  ? "Download & Read"
                                  : unit.isBound
                                    ? "Read"
                                    : "Bind File"}
                            </span>
                          </span>
                        </div>

                        {/* Bottom reading progress bar */}
                        <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/25">
                          <div
                            className="h-full bg-[var(--m3-primary)] transition-all"
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                      </button>
                    </div>

                    <div className="mt-2 flex items-start justify-between gap-1 px-0.5">
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 text-xs font-semibold leading-snug text-[var(--m3-on-surface)]">
                          {volumeTitle}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] tabular-nums text-[var(--m3-on-surface-variant)]">
                          {statusSubtitle}
                        </div>
                      </div>
                      {(unit.isBound || unitCloudAvailable) && (
                        <button
                          type="button"
                          onClick={() =>
                            setBindTarget({
                              work: { uid: unit.workUid, title: unitWorkTitle },
                              unit,
                            })
                          }
                          title={`Bind file for ${volumeTitle}`}
                          aria-label={`Bind File for ${volumeTitle}`}
                          className="mt-0.5 shrink-0 rounded-full p-1 text-[var(--m3-on-surface-variant)] opacity-70 transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] hover:opacity-100 cursor-pointer"
                        >
                          <Link2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div data-volume-view="list" className="space-y-2.5">
              {selectedSeries.units.map((unit) => {
                const barPct = unit.isFinished
                  ? 100
                  : Math.max(
                      0,
                      Math.min(100, Math.round(effectiveUnitPercent(unit))),
                    );
                const progressText = formatUnitProgressLabel(unit);
                const unitCloudAvailable = isUnitRemoteDownloadable(unit);
                const unitDownload = downloadsByUnit[unit.uid] ?? null;
                const isResumeUnit = unit.uid === selectedSeries.resumeUnitUid;
                const volPill =
                  unit.seriesLabel.trim() || formatUnitHeading(unit);
                const volumeTitle =
                  unit.title.trim() ||
                  unit.workTitle.trim() ||
                  formatUnitHeading(unit);
                const unitWorkTitle =
                  unit.workTitle.trim() || selectedSeries.title;
                const hasDistinctCover = Boolean(unit.coverBlobSha256);

                return (
                  <div
                    key={unit.uid}
                    data-volume-unit-uid={unit.uid}
                    className={`flex flex-col justify-between gap-3 rounded-2xl bg-[var(--m3-surface)] px-4 py-3 transition hover:bg-[var(--m3-surface-high)] sm:flex-row sm:items-center ${
                      isResumeUnit ? "ring-2 ring-[var(--m3-primary)]" : ""
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3.5">
                      {hasDistinctCover ? (
                        <CoverImage
                          services={services}
                          sha256={unit.coverBlobSha256}
                          title={volumeTitle}
                          className="h-16 w-11 shrink-0 rounded-lg object-cover shadow-xs"
                        />
                      ) : (
                        <div
                          data-volume-spine-fallback="true"
                          className="flex h-16 w-11 shrink-0 items-center justify-center rounded-lg bg-[var(--m3-surface-high)] px-1 text-center text-[10px] font-bold leading-tight text-[var(--m3-on-surface-variant)]"
                        >
                          <span className="line-clamp-2">{volPill}</span>
                        </div>
                      )}

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="m3-display-num text-xs font-bold text-[var(--m3-primary)]">
                            {volPill}
                          </span>
                          <span className="truncate text-sm font-medium text-[var(--m3-on-surface)]">
                            {volumeTitle}
                          </span>
                          {unit.isBound ? (
                            <span className="rounded-full bg-[var(--m3-primary-container)]/80 px-2.5 py-0.5 text-xs font-medium text-[var(--m3-on-primary-container)]">
                              {unit.assetBadge ?? "Bound"}
                            </span>
                          ) : unitCloudAvailable ? (
                            <span className="inline-flex items-center gap-1 text-xs font-medium tabular-nums text-[var(--m3-primary)]">
                              {unitDownload ? (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                              ) : (
                                <CloudDownload className="h-3.5 w-3.5 shrink-0" />
                              )}
                              <span>
                                {unitDownload
                                  ? formatDownloadProgress(unitDownload)
                                  : formatRemoteSourceLabel(unit)}
                              </span>
                            </span>
                          ) : (
                            <span className="rounded-full bg-[var(--m3-surface-highest)] px-2.5 py-0.5 text-xs font-medium text-[var(--m3-on-surface-variant)]">
                              {unit.assetBadge ?? "Unbound"}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2.5 text-xs text-[var(--m3-on-surface-variant)]">
                          <div className="h-1.5 w-28 overflow-hidden rounded-full bg-[var(--m3-surface-highest)]">
                            <div
                              className="h-full rounded-full bg-[var(--m3-primary)] transition-all"
                              style={{ width: `${barPct}%` }}
                            />
                          </div>
                          <span className="m3-display-num">{progressText}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setBindTarget({
                            work: {
                              uid: unit.workUid,
                              title: unitWorkTitle,
                            },
                            unit,
                          })
                        }
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-3.5 text-xs font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-highest)] cursor-pointer"
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        <span>Bind File</span>
                      </button>
                      {unitCloudAvailable ? (
                        <button
                          type="button"
                          disabled={Boolean(unitDownload)}
                          onClick={() =>
                            void handleDownloadAndRead(unit.workUid, unit)
                          }
                          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold tabular-nums text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-60 cursor-pointer"
                        >
                          {unitDownload ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <CloudDownload className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {unitDownload
                              ? formatDownloadProgress(unitDownload)
                              : "Download & Read"}
                          </span>
                        </button>
                      ) : unit.isBound && selectedSeries.units.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => onOpenReader(unit.workUid, unit.uid)}
                          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 cursor-pointer"
                        >
                          <Play className="h-3.5 w-3.5" />
                          <span>Read</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {sharedModals}
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[2200px] space-y-5 px-5 py-6 sm:px-8">
      {/* Unified Header */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--m3-on-surface)]">
          Library
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void openImportModal("novel")}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>Import Novel</span>
          </button>
          <button
            type="button"
            onClick={() => void openImportModal("manga")}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-sm transition hover:opacity-90 cursor-pointer"
          >
            <Images className="h-3.5 w-3.5" />
            <span>Import Manga</span>
          </button>
        </div>
      </header>

      {/* Unified Search & Controls Row */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="relative flex min-w-[200px] max-w-md flex-1 items-center">
            <Search className="pointer-events-none absolute left-3.5 h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search books & manga..."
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
                {filteredBooks.length}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {books.length > 0 && (
              <button
                type="button"
                aria-pressed={selectionMode}
                onClick={toggleSelectionMode}
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition cursor-pointer ${
                  selectionMode
                    ? "bg-[var(--m3-primary-container)] font-semibold text-[var(--m3-on-primary-container)]"
                    : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                }`}
              >
                <CheckSquare className="h-3.5 w-3.5" />
                <span>{selectionMode ? "Done" : "Select"}</span>
              </button>
            )}

            <div
              className="inline-flex h-9 items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-1 text-xs"
              role="group"
              aria-label="Bookshelf sort"
            >
              <button
                type="button"
                data-active={prefs.sortBy === "recent"}
                onClick={() => updatePrefs({ sortBy: "recent" })}
                className={`h-7 rounded-full px-3 font-medium transition cursor-pointer ${
                  prefs.sortBy === "recent"
                    ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                    : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                Recent
              </button>
              <button
                type="button"
                data-active={prefs.sortBy === "title"}
                onClick={() => updatePrefs({ sortBy: "title" })}
                className={`h-7 rounded-full px-3 font-medium transition cursor-pointer ${
                  prefs.sortBy === "title"
                    ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                    : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                Title
              </button>
            </div>

            <div
              className="hidden h-9 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-1 text-xs sm:inline-flex"
              aria-label="Cover zoom"
            >
              <button
                type="button"
                disabled={prefs.gridZoom <= MIN_ZOOM}
                onClick={() => updatePrefs({ gridZoom: prefs.gridZoom - ZOOM_STEP })}
                aria-label="Zoom out covers"
                className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => updatePrefs({ gridZoom: 100 })}
                title="Reset cover zoom to 100%"
                className="m3-display-num min-w-[44px] text-center font-medium text-[var(--m3-on-surface)] cursor-pointer"
              >
                {prefs.gridZoom}%
              </button>
              <button
                type="button"
                disabled={prefs.gridZoom >= MAX_ZOOM}
                onClick={() => updatePrefs({ gridZoom: prefs.gridZoom + ZOOM_STEP })}
                aria-label="Zoom in covers"
                className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Format filter"
          >
            {(
              [
                ["all", "All"],
                ["novel", "Novels"],
                ["manga", "Manga"],
              ] as Array<[FormatFilter, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => updatePrefs({ formatFilter: id })}
                className={`h-8 shrink-0 rounded-full px-3.5 font-medium transition cursor-pointer ${
                  prefs.formatFilter === id
                    ? "bg-[var(--m3-primary-container)] font-semibold text-[var(--m3-on-primary-container)]"
                    : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {hasRemoteBooks && (
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Bookshelf storage filter"
            >
              {(
                [
                  ["all", "All"],
                  ["on_device", "On Device"],
                ] as Array<["all" | "on_device", string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={storageFilter === id}
                  onClick={() => setStorageFilter(id)}
                  className={`h-8 shrink-0 rounded-full px-3.5 font-medium transition cursor-pointer ${
                    storageFilter === id
                      ? "bg-[var(--m3-primary-container)] font-semibold text-[var(--m3-on-primary-container)]"
                      : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Bookmark filter"
          >
            {(
              [
                ["all", "All"],
                ["reading", "In Progress"],
                ["unread", "Unread"],
                ["finished", "Finished"],
              ] as Array<[ProgressFilter, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => updatePrefs({ progressFilter: id })}
                className={`h-8 shrink-0 rounded-full px-3.5 font-medium transition cursor-pointer ${
                  prefs.progressFilter === id
                    ? "bg-[var(--m3-primary-container)] font-semibold text-[var(--m3-on-primary-container)]"
                    : "border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {selectionMode && (
        <div
          role="region"
          aria-label="Selection actions"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-semibold tabular-nums text-[var(--m3-on-surface)]">
              {selectedCount} selected
            </span>
            <button
              type="button"
              onClick={selectAllFiltered}
              disabled={filteredBooks.length === 0}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
            >
              Select All
            </button>
            {selectedCount > 0 && (
              <button
                type="button"
                onClick={clearSelection}
                className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={selectedCount < 1}
              onClick={() =>
                openSeriesModalFor(
                  books
                    .filter((b) => selectedWorkUids.has(b.uid))
                    .map((b) => b.uid),
                )
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              <Layers className="h-3.5 w-3.5" />
              <span>Link to Series</span>
            </button>
            <button
              type="button"
              disabled={selectedCount < 1}
              onClick={() =>
                openDeleteModalForBooks(
                  books.filter((b) => selectedWorkUids.has(b.uid)),
                )
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/15 px-3.5 font-semibold text-rose-300 transition hover:bg-rose-500/25 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete Selected ({selectedCount})</span>
            </button>
          </div>
        </div>
      )}

      {seriesNotice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 py-2.5 text-xs text-[var(--m3-on-surface)]"
        >
          <span className="font-medium">{seriesNotice.text}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                cancelRenameWork();
                setSelectedSeriesUid(seriesNotice.targetWorkUid);
                setSeriesNotice(null);
              }}
              className="rounded-full bg-[var(--m3-primary-container)] px-3 py-1 font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 cursor-pointer"
            >
              Open Series
            </button>
            <button
              type="button"
              onClick={() => setSeriesNotice(null)}
              aria-label="Dismiss notice"
              className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-2xl bg-[var(--m3-error)]/15 px-4 py-2.5 text-xs text-[var(--m3-error)]">
          {error}
        </div>
      )}

      {/* 2:3 Poster Bookshelf Grid */}
      <div className="flex-1 pt-1">
        {loading ? (
          <div className="py-12 text-center text-sm text-[var(--m3-on-surface-variant)]">
            Loading bookshelf...
          </div>
        ) : filteredBooks.length === 0 ? (
          <div className="m3-card-28 mx-auto mt-10 max-w-md space-y-3 p-8 text-center">
            <BookOpen className="mx-auto h-8 w-8 text-[var(--m3-primary)]" />
            <p className="text-sm font-semibold text-[var(--m3-on-surface)]">
              {books.length === 0
                ? "Your bookshelf is empty"
                : "No matching books on your shelf"}
            </p>
            <p className="text-xs text-[var(--m3-on-surface-variant)]">
              {books.length === 0
                ? "Use Import Novel or Import Manga above to add .epub novels or .cbz / .mokuro manga."
                : "Try clearing search terms or switching your format and bookmark filters."}
            </p>
            {books.length > 0 && (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery("");
                    setStorageFilter("all");
                    updatePrefs({ formatFilter: "all", progressFilter: "all" });
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary-container)] px-4 text-xs font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                  <span>Clear search &amp; filters</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div
            className="grid gap-5"
            style={{
              gridTemplateColumns: `repeat(auto-fill, minmax(min(44vw, ${posterMinWidth}px), 1fr))`,
            }}
          >
            {filteredBooks.map((book) => {
              const isSingle = book.units.length <= 1;
              const singleUnit = isSingle ? book.units[0] ?? null : null;
              const singleCloudAvailable = Boolean(
                isSingle && singleUnit && isUnitRemoteDownloadable(singleUnit),
              );
              const singleDownload = singleUnit
                ? downloadsByUnit[singleUnit.uid] ?? null
                : null;
              const isSelected = selectionMode && selectedWorkUids.has(book.uid);
              const isMenuOpen = !selectionMode && openMenuWorkUid === book.uid;
              const isSyncedUnbound =
                book.units.length > 0 &&
                book.units.every(
                  (u) =>
                    !u.isBound &&
                    !u.cloudAvailable &&
                    !u.connectHostAvailable &&
                    u.assetBadge === "Bind file",
                );
              const singleNeedsBind = Boolean(
                isSingle &&
                  singleUnit &&
                  !singleUnit.isBound &&
                  !isUnitRemoteDownloadable(singleUnit),
              );
              const effectivePct =
                isSingle && singleUnit
                  ? effectiveUnitPercent(singleUnit)
                  : effectiveWorkPercent(book);
              const downloadBarPct =
                singleDownload && singleDownload.totalBytes > 0
                  ? Math.max(
                      0,
                      Math.min(
                        100,
                        Math.round(
                          (singleDownload.bytesTransferred / singleDownload.totalBytes) * 100,
                        ),
                      ),
                    )
                  : null;
              const barPct =
                downloadBarPct !== null
                  ? downloadBarPct
                  : book.isFinished
                    ? 100
                    : Math.max(0, Math.min(100, Math.round(effectivePct)));
              const topBadge = book.isFinished
                ? "Finished"
                : isSingle
                  ? isSyncedUnbound
                    ? "Bind file"
                    : ""
                  : isMangaWork(book)
                    ? `${book.units.length} vols`
                    : `${book.units.length} books`;
              const hoverLabel = singleDownload
                ? formatDownloadProgress(singleDownload)
                : isSingle
                  ? singleCloudAvailable
                    ? "Download & Read"
                    : singleNeedsBind
                      ? "Bind file"
                      : book.isFinished
                        ? "Read again"
                        : effectivePct > 0
                          ? `Read · ${Math.max(1, Math.round(effectivePct))}%`
                          : "Read"
                  : "Read Series";
              const progressSummary = formatBookshelfSummary(book);
              const isRenamingCard = !selectionMode && renamingWorkUid === book.uid;

              const handleCardPrimaryAction = () => {
                if (selectionMode) {
                  toggleBookSelected(book.uid);
                  return;
                }
                cancelRenameWork();
                if (isSingle && singleUnit) {
                  const targetWorkUid = singleUnit.workUid || book.uid;
                  const targetWorkTitle =
                    singleUnit.workTitle?.trim() || book.title;
                  if (singleUnit.isBound) {
                    onOpenReader(targetWorkUid, singleUnit.uid);
                  } else if (isUnitRemoteDownloadable(singleUnit)) {
                    void handleDownloadAndRead(targetWorkUid, singleUnit);
                  } else {
                    setBindTarget({
                      work: { uid: targetWorkUid, title: targetWorkTitle },
                      unit: singleUnit,
                    });
                  }
                } else {
                  setSelectedSeriesUid(book.uid);
                }
              };

              return (
                <div
                  key={book.uid}
                  className="group flex min-w-0 flex-col"
                >
                  <div className="relative aspect-[2/3] w-full">
                    <div
                      className={`relative h-full w-full overflow-hidden rounded-[22px] bg-[var(--m3-surface)] shadow-md transition ${
                        isSelected
                          ? "ring-2 ring-[var(--m3-primary)] ring-offset-2 ring-offset-[var(--m3-bg)]"
                          : ""
                      }`}
                    >
                      <button
                        type="button"
                        disabled={!selectionMode && Boolean(singleDownload)}
                        aria-pressed={selectionMode ? isSelected : undefined}
                        aria-label={
                          selectionMode
                            ? `${isSelected ? "Deselect" : "Select"} ${book.title}`
                            : undefined
                        }
                        onClick={handleCardPrimaryAction}
                        className="block h-full w-full cursor-pointer text-left disabled:cursor-wait"
                      >
                        <CoverImage
                          services={services}
                          sha256={book.coverBlobSha256}
                          title={book.title}
                          className="h-full w-full rounded-none transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />
                        {topBadge && (
                          <span
                            className={`absolute left-2.5 top-2.5 rounded-full px-2.5 py-0.5 text-xs font-semibold backdrop-blur-md ${
                              book.isFinished
                                ? "bg-emerald-500/85 text-white"
                                : isSyncedUnbound && isSingle
                                  ? "bg-black/60 text-white/90"
                                  : "bg-black/65 text-white"
                            }`}
                          >
                            {topBadge}
                          </span>
                        )}
                        {selectionMode ? (
                          <span
                            aria-hidden="true"
                            className={`absolute right-2.5 top-2.5 flex h-6 w-6 items-center justify-center rounded-full border transition ${
                              isSelected
                                ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                                : "border-white/80 bg-black/55 text-transparent"
                            }`}
                          >
                            <Check className="h-3.5 w-3.5" />
                          </span>
                        ) : (
                          <div
                            className={`pointer-events-none absolute inset-x-3 bottom-5 flex items-center justify-center transition-all duration-200 ${
                              singleDownload
                                ? "translate-y-0 opacity-100"
                                : "translate-y-1.5 opacity-0 group-hover:translate-y-0 group-hover:opacity-100"
                            }`}
                          >
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-xs font-semibold tabular-nums text-[var(--m3-on-primary)] shadow-lg">
                              {singleDownload ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : singleCloudAvailable ? (
                                <CloudDownload className="h-3.5 w-3.5" />
                              ) : singleNeedsBind ? (
                                <Link2 className="h-3.5 w-3.5" />
                              ) : (
                                <Play className="h-3.5 w-3.5" />
                              )}
                              <span>{hoverLabel}</span>
                            </span>
                          </div>
                        )}
                        <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/25">
                          <div
                            className="h-full bg-[var(--m3-primary)] transition-all"
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                      </button>
                    </div>

                    {!selectionMode && (
                      <div
                        data-bookshelf-card-menu
                        className="absolute right-2.5 top-2.5 z-20"
                      >
                        <button
                          type="button"
                          aria-label={`More actions for ${book.title}`}
                          aria-haspopup="menu"
                          aria-expanded={isMenuOpen}
                          title={`More actions for ${book.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuWorkUid((prev) =>
                              prev === book.uid ? null : book.uid,
                            );
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-md transition hover:bg-black/85 cursor-pointer"
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </button>

                        {isMenuOpen && (
                          <div
                            role="menu"
                            aria-label={`Actions for ${book.title}`}
                            className="absolute right-0 top-9 z-30 min-w-[180px] rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-1 text-xs shadow-lg"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={(e) => {
                                e.stopPropagation();
                                startRenameWork(book);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                            >
                              <Pencil className="h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
                              <span>Rename Series</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={(e) => {
                                e.stopPropagation();
                                openSeriesModalFor([book.uid]);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                            >
                              <Layers className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                              <span>Add to Series...</span>
                            </button>
                            {isSingle && singleUnit && (
                              <>
                                {book.webnovelUrl && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOpenMenuWorkUid(null);
                                      cancelRenameWork();
                                      setSelectedSeriesUid(book.uid);
                                    }}
                                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                                  >
                                    <BookOpen className="h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
                                    <span>Details &amp; Chapters</span>
                                  </button>
                                )}
                                {(singleUnit.isBound || singleCloudAvailable) && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOpenMenuWorkUid(null);
                                      setBindTarget({
                                        work: {
                                          uid: singleUnit.workUid || book.uid,
                                          title:
                                            singleUnit.workTitle?.trim() ||
                                            book.title,
                                        },
                                        unit: singleUnit,
                                      });
                                    }}
                                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                                  >
                                    <Link2 className="h-3.5 w-3.5 text-[var(--m3-on-surface-variant)]" />
                                    <span>Bind media file</span>
                                  </button>
                                )}
                              </>
                            )}
                            <button
                              type="button"
                              role="menuitem"
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenMenuWorkUid(null);
                                openDeleteModalForBooks([book]);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-[var(--m3-error)] transition hover:bg-[var(--m3-error-container)]/40 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>Delete</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {isRenamingCard ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitRenameWork(book.uid, book.title);
                      }}
                      className="min-w-0 space-y-1.5 px-0.5 pt-2.5"
                    >
                      <input
                        ref={renameInputRef}
                        type="text"
                        aria-label="Series title"
                        value={renameDraft}
                        disabled={renameBusy}
                        onChange={(e) => {
                          setRenameDraft(e.target.value);
                          if (renameError) setRenameError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!renameBusy) cancelRenameWork();
                          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void submitRenameWork(book.uid, book.title);
                          }
                        }}
                        placeholder="Enter series title..."
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-xs font-semibold text-[var(--m3-on-surface)] placeholder:text-[var(--m3-on-surface-variant)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-60"
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="submit"
                          disabled={renameBusy}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-2.5 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                        >
                          {renameBusy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          <span>Save</span>
                        </button>
                        <button
                          type="button"
                          disabled={renameBusy}
                          onClick={cancelRenameWork}
                          className="inline-flex h-7 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                      {renameError && (
                        <p
                          role="alert"
                          className="text-[11px] leading-snug text-[var(--m3-error)]"
                        >
                          {renameError}
                        </p>
                      )}
                    </form>
                  ) : (
                    <button
                      type="button"
                      disabled={!selectionMode && Boolean(singleDownload)}
                      onClick={handleCardPrimaryAction}
                      className="min-w-0 space-y-1 px-0.5 pt-2.5 text-left cursor-pointer disabled:cursor-wait"
                    >
                      <h3 className="line-clamp-2 text-sm font-semibold leading-snug text-[var(--m3-on-surface)]">
                        {book.title}
                      </h3>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 font-medium text-[var(--m3-on-surface-variant)]">
                          {book.subcategory}
                        </span>
                        {singleDownload ? (
                          <span className="inline-flex items-center gap-1 font-medium tabular-nums text-[var(--m3-primary)]">
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                            <span>{formatDownloadProgress(singleDownload)}</span>
                          </span>
                        ) : singleCloudAvailable && singleUnit ? (
                          <span className="inline-flex items-center gap-1 font-medium tabular-nums text-[var(--m3-primary)]">
                            <CloudDownload className="h-3 w-3 shrink-0" />
                            <span>{formatRemoteSourceLabel(singleUnit)}</span>
                          </span>
                        ) : (
                          <span className="m3-display-num text-[var(--m3-on-surface-variant)]">
                            {progressSummary}
                          </span>
                        )}
                      </div>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {seriesLinkPayload.candidates.length > 0 && (
        <SeriesLinkModal
          services={services}
          open={seriesLinkPayload.candidates.length > 0}
          candidates={seriesLinkPayload.candidates}
          initialSeriesUid={seriesLinkPayload.initialSeriesUid}
          onClose={() => setSeriesModalWorkUids(null)}
          onSaved={handleSeriesSaved}
        />
      )}

      {sharedModals}
    </div>
  );
}
