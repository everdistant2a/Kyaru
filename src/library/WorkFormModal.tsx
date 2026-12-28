import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  ImagePlus,
  Layers,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Tag as TagIcon,
  Trash2,
  X,
} from "lucide-react";
import { commitCachedCover } from "../importers/coverCache";
import {
  detectProviderFromUrl,
  getProvider,
  searchRecommendedProviders,
  type ImporterSearchHit,
  type ProposedMetadata,
} from "../importers/index";
import { extractSeriesStem } from "../reader/epub/bookshelfGrouping";
import type {
  AppServices,
  CreateWorkInput,
  MediaCategory,
  SeriesSummary,
  Tag,
  TrackingStatus,
  UpdateWorkInput,
  Work,
  WorkStatus,
} from "../services/types";
import { CoverImage } from "./CoverImage";
import { inferDefaultCategoryFromSubcategory } from "./mediaCategoryDefaults";
import { groupByTagNamespace } from "./tagGroups";

interface WorkFormModalProps {
  services: AppServices;
  existing?: { work: Work; tagUids: string[] } | null;
  tags: Tag[];
  seriesList?: SeriesSummary[];
  onSubmit: (payload: {
    create?: CreateWorkInput;
    update?: UpdateWorkInput;
  }) => Promise<void>;
  onClose: () => void;
}

const CATEGORIES: Array<{ value: MediaCategory; label: string; presets: string[] }> = [
  {
    value: "Watching",
    label: "Watching",
    presets: ["Anime", "Movie", "Drama", "YouTube", "Livestream"],
  },
  { value: "Listening", label: "Listening", presets: ["Podcast", "Audiobook", "Drama CD"] },
  {
    value: "Reading",
    label: "Reading",
    presets: ["Light Novel", "Novel", "Web Novel", "Manga", "Article"],
  },
  { value: "Playing", label: "Playing", presets: ["Visual Novel", "Video Game", "Game"] },
];
const ALL_SUBCATEGORY_PRESETS = new Set(
  CATEGORIES.flatMap((c) => c.presets),
);
const CUSTOM_SUBCATEGORY_VALUE = "__custom__";
const DEFAULT_VISIBLE_TAGS = 12;
const WORK_STATUSES: WorkStatus[] = ["Active", "Archived"];
const TRACKING_STATUSES: TrackingStatus[] = [
  "Ongoing",
  "Complete",
  "Paused",
  "Dropped",
  "Not Started",
  "Untracked",
];

export function WorkFormModal({
  services,
  existing,
  tags,
  seriesList: initialSeriesList,
  onSubmit,
  onClose,
}: WorkFormModalProps) {
  const [title, setTitle] = useState(existing?.work.title ?? "");
  const [variant, setVariant] = useState(existing?.work.variant ?? "");
  const [availableSeries, setAvailableSeries] = useState<SeriesSummary[]>(
    initialSeriesList ?? [],
  );
  const [seriesChoice, setSeriesChoice] = useState<string>(
    existing?.work.seriesUid ?? "",
  );
  const [newSeriesTitle, setNewSeriesTitle] = useState("");
  const [seriesOrderInput, setSeriesOrderInput] = useState(
    existing?.work.seriesOrder !== null && existing?.work.seriesOrder !== undefined
      ? String(existing.work.seriesOrder)
      : "",
  );
  const [seriesLabelInput, setSeriesLabelInput] = useState(
    existing?.work.seriesLabel ?? "",
  );
  const [coverBlobSha256, setCoverBlobSha256] = useState<string | null>(
    existing?.work.coverBlobSha256 ?? null,
  );
  const [coverUploading, setCoverUploading] = useState(false);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const [category, setCategory] = useState<MediaCategory>(
    existing?.work.category ?? "Reading",
  );
  const [subcategory, setSubcategory] = useState(
    existing?.work.subcategory ?? "Light Novel",
  );
  const [categoryManuallyOverridden, setCategoryManuallyOverridden] = useState<boolean>(
    () => {
      if (!existing) return false;
      const initialDefault = inferDefaultCategoryFromSubcategory(
        existing.work.subcategory,
      );
      return initialDefault !== null && existing.work.category !== initialDefault;
    },
  );
  const [subcategoryTouched, setSubcategoryTouched] = useState<boolean>(
    Boolean(existing),
  );
  const [status, setStatus] = useState<WorkStatus>(
    existing?.work.status ?? "Active",
  );
  const [trackingStatus, setTrackingStatus] = useState<TrackingStatus>(
    existing?.work.trackingStatus ?? "Ongoing",
  );
  const [language, setLanguage] = useState(
    existing?.work.language ?? "Japanese",
  );
  const [description, setDescription] = useState(
    existing?.work.description ?? "",
  );
  const [characterCountTarget, setCharacterCountTarget] = useState(
    String(existing?.work.characterCountTarget ?? 0),
  );
  const [unitCountTarget, setUnitCountTarget] = useState(
    String(existing?.work.unitCountTarget ?? 0),
  );
  const [selectedTagUids, setSelectedTagUids] = useState<string[]>(
    existing?.tagUids ?? [],
  );
  const [customSubcategoryMode, setCustomSubcategoryMode] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const [expandedTagNamespaces, setExpandedTagNamespaces] = useState<Set<string>>(
    () => new Set(),
  );
  const [collapsedTagNamespaces, setCollapsedTagNamespaces] = useState<Set<string>>(
    () => new Set(),
  );

  const toggleTagNamespaceCollapsed = (namespace: string) => {
    setCollapsedTagNamespaces((prev) => {
      const next = new Set(prev);
      if (next.has(namespace)) {
        next.delete(namespace);
      } else {
        next.add(namespace);
      }
      return next;
    });
  };

  const toggleTagNamespaceExpanded = (namespace: string) => {
    setExpandedTagNamespaces((prev) => {
      const next = new Set(prev);
      if (next.has(namespace)) {
        next.delete(namespace);
      } else {
        next.add(namespace);
      }
      return next;
    });
  };
  const [extraRows, setExtraRows] = useState<Array<{ key: string; value: string }>>(
    existing
      ? Object.entries(existing.work.extraData).map(([key, value]) => ({
          key,
          value,
        }))
      : [],
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Quick-fill from provider search or pasted URL (when creating a new work)
  const [quickQuery, setQuickQuery] = useState("");
  const [quickSearching, setQuickSearching] = useState(false);
  const [quickHits, setQuickHits] = useState<ImporterSearchHit[]>([]);
  const [quickLoadingDetails, setQuickLoadingDetails] = useState(false);
  const [quickAppliedLabel, setQuickAppliedLabel] = useState<string | null>(null);

  const applyProposedToForm = async (proposed: ProposedMetadata) => {
    if (proposed.title) setTitle(proposed.title);
    if (proposed.subcategory) {
      setSubcategory(proposed.subcategory);
      setSubcategoryTouched(true);
      const inferred = inferDefaultCategoryFromSubcategory(proposed.subcategory);
      if (inferred) {
        setCategory(inferred);
        setCategoryManuallyOverridden(false);
      } else if (proposed.category) {
        setCategory(proposed.category);
      }
    } else if (proposed.category) {
      setCategory(proposed.category);
    }
    if (proposed.language) setLanguage(proposed.language);
    if (proposed.description) setDescription(proposed.description);
    if (proposed.characterCountTarget && proposed.characterCountTarget > 0) {
      setCharacterCountTarget(String(proposed.characterCountTarget));
    }
    if (proposed.unitCountTarget && proposed.unitCountTarget > 0) {
      setUnitCountTarget(String(proposed.unitCountTarget));
    }
    if (Object.keys(proposed.extraData).length > 0) {
      setExtraRows((prev) => {
        const merged = new Map(prev.map((r) => [r.key, r.value]));
        for (const [k, v] of Object.entries(proposed.extraData)) {
          merged.set(k, v);
        }
        return Array.from(merged.entries()).map(([key, value]) => ({
          key,
          value,
        }));
      });
    }
    if (proposed.coverUrl) {
      try {
        const sha = await commitCachedCover(
          services,
          proposed.coverUrl,
          proposed.coverHeaders,
        );
        if (sha) setCoverBlobSha256(sha);
      } catch {
        // Non-fatal
      }
    }
    setQuickAppliedLabel(
      `Filled from ${proposed.providerLabel}${proposed.title ? ` (${proposed.title})` : ""}`,
    );
    setQuickHits([]);
  };

  const handleQuickSearchOrUrl = async () => {
    const trimmed = quickQuery.trim();
    if (!trimmed) return;
    setError(null);
    const detected = detectProviderFromUrl(trimmed);
    if (detected) {
      setQuickLoadingDetails(true);
      try {
        const details = await detected.fetchDetails(
          trimmed,
          services.fetchExternalText,
        );
        await applyProposedToForm(details);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setQuickLoadingDetails(false);
      }
      return;
    }
    setQuickSearching(true);
    try {
      const res = await searchRecommendedProviders(
        trimmed,
        services.fetchExternalText,
        { category, subcategory, maxProviders: 3 },
      );
      setQuickHits(res.hits);
      if (res.hits.length === 0 && res.errors.length > 0) {
        setError(res.errors[0].message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickSearching(false);
    }
  };

  const handleSelectQuickHit = async (hit: ImporterSearchHit) => {
    setQuickLoadingDetails(true);
    setError(null);
    try {
      const provider = getProvider(hit.provider);
      const details = await provider.fetchDetails(
        hit.externalId || hit.url,
        services.fetchExternalText,
      );
      await applyProposedToForm(details);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickLoadingDetails(false);
    }
  };

  useEffect(() => {
    if (initialSeriesList && initialSeriesList.length > 0) {
      setAvailableSeries(initialSeriesList);
      return;
    }
    let active = true;
    void services
      .listSeries()
      .then((list) => {
        if (active) setAvailableSeries(list);
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      active = false;
    };
  }, [services, initialSeriesList]);

  const titleStemSuggestion = useMemo(() => {
    if (seriesChoice) return null;
    const trimmed = title.trim();
    if (!trimmed) return null;
    const parsed = extractSeriesStem(trimmed);
    const stemNorm = parsed.stem.trim().toLowerCase();
    if (!stemNorm) return null;
    const matched = availableSeries.find(
      (s) => s.title.trim().toLowerCase() === stemNorm,
    );
    if (!matched) return null;
    return {
      series: matched,
      volumeLabel: parsed.volumeLabel,
    };
  }, [title, seriesChoice, availableSeries]);

  const defaultCategory = inferDefaultCategoryFromSubcategory(subcategory);

  const toggleTag = (uid: string) => {
    setSelectedTagUids((prev) =>
      prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid],
    );
  };

  const handleCoverFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setCoverUploading(true);
    try {
      const buf = await file.arrayBuffer();
      const sha = await services.uploadCoverBytes(new Uint8Array(buf));
      setCoverBlobSha256(sha);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCoverUploading(false);
    }
  };

  const handleCategoryChange = (next: MediaCategory) => {
    setCategory(next);
    setCategoryManuallyOverridden(true);
    if (!existing && !subcategoryTouched) {
      const found = CATEGORIES.find((c) => c.value === next);
      if (found && found.presets.length > 0) {
        setSubcategory(found.presets[0]);
      }
    }
  };

  const handleSubcategoryChange = (nextSub: string) => {
    setSubcategory(nextSub);
    setSubcategoryTouched(true);
    if (!categoryManuallyOverridden) {
      const inferred = inferDefaultCategoryFromSubcategory(nextSub);
      if (inferred) {
        setCategory(inferred);
      }
    }
  };

  const handleResetCategoryToDefault = () => {
    if (!defaultCategory) return;
    setCategory(defaultCategory);
    setCategoryManuallyOverridden(false);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("Title is required.");
      return;
    }

    const extraData: Record<string, string> = {};
    const seenLower = new Set<string>();
    for (const row of extraRows) {
      const k = row.key.trim();
      if (!k) continue;
      const lower = k.toLowerCase();
      if (seenLower.has(lower)) {
        setError(`Duplicate facet key "${k}" (keys are case-insensitive).`);
        return;
      }
      seenLower.add(lower);
      extraData[k] = row.value;
    }

    const charTarget = Math.max(0, Number.parseInt(characterCountTarget, 10) || 0);
    const unitTarget = Math.max(0, Number.parseInt(unitCountTarget, 10) || 0);

    if (seriesChoice === "__new__" && !newSeriesTitle.trim()) {
      setError("New series title is required.");
      return;
    }

    setSubmitting(true);
    try {
      let resolvedSeriesUid: string | null = null;
      if (seriesChoice === "__new__") {
        const createdSeries = await services.createSeries({
          title: newSeriesTitle.trim(),
          coverBlobSha256,
        });
        resolvedSeriesUid = createdSeries.uid;
      } else if (seriesChoice) {
        resolvedSeriesUid = seriesChoice;
      }

      const parsedOrder = seriesOrderInput.trim()
        ? Number(seriesOrderInput.trim())
        : null;
      const resolvedSeriesOrder =
        resolvedSeriesUid && parsedOrder !== null && Number.isFinite(parsedOrder)
          ? parsedOrder
          : null;
      const resolvedSeriesLabel = resolvedSeriesUid
        ? seriesLabelInput.trim()
        : "";

      if (existing) {
        await onSubmit({
          update: {
            uid: existing.work.uid,
            title: trimmedTitle,
            variant: variant.trim(),
            category,
            subcategory: subcategory.trim() || "Unknown",
            status,
            trackingStatus,
            language: language.trim() || "Japanese",
            description,
            coverBlobSha256,
            characterCountTarget: charTarget,
            unitCountTarget: unitTarget,
            extraData,
            tagUids: selectedTagUids,
            seriesUid: resolvedSeriesUid,
            seriesOrder: resolvedSeriesOrder,
            seriesLabel: resolvedSeriesLabel,
            expectedUpdatedAt: existing.work.updatedAt,
          },
        });
      } else {
        await onSubmit({
          create: {
            title: trimmedTitle,
            variant: variant.trim(),
            category,
            subcategory: subcategory.trim() || "Unknown",
            status,
            trackingStatus,
            language: language.trim() || "Japanese",
            description,
            coverBlobSha256,
            characterCountTarget: charTarget,
            unitCountTarget: unitTarget,
            extraData,
            tagUids: selectedTagUids,
            seriesUid: resolvedSeriesUid,
            seriesOrder: resolvedSeriesOrder,
            seriesLabel: resolvedSeriesLabel,
          },
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">
            {existing ? "Edit Work" : "Add Work"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!existing && (
          <div
            className="mb-4 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
            data-testid="work-form-quick-autofill"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                Quick Autofill (Search or Paste Provider URL)
              </span>
              {quickAppliedLabel && (
                <span className="text-[11px] font-medium text-emerald-400">
                  {quickAppliedLabel}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  aria-label="Search metadata or paste URL"
                  value={quickQuery}
                  onChange={(e) => setQuickQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleQuickSearchOrUrl();
                    }
                  }}
                  placeholder="Search Jiten / AniList / VNDB / Bookmeter or paste any provider URL…"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <button
                type="button"
                disabled={
                  quickSearching || quickLoadingDetails || !quickQuery.trim()
                }
                onClick={() => void handleQuickSearchOrUrl()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-contrast,white)] disabled:opacity-50 cursor-pointer"
              >
                {quickSearching || quickLoadingDetails ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : detectProviderFromUrl(quickQuery) ? (
                  `Fetch ${detectProviderFromUrl(quickQuery)?.label}`
                ) : (
                  "Search"
                )}
              </button>
            </div>
            {quickHits.length > 0 && (
              <div className="max-h-40 space-y-1 overflow-y-auto pt-1">
                {quickHits.slice(0, 6).map((hit) => (
                  <button
                    key={`${hit.provider}:${hit.externalId || hit.url}`}
                    type="button"
                    disabled={quickLoadingDetails}
                    onClick={() => void handleSelectQuickHit(hit)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-left text-xs transition hover:border-[var(--accent)] cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[var(--text-primary)]">
                        {hit.title}
                      </div>
                      {hit.subtitle && (
                        <div className="truncate text-[11px] text-[var(--text-muted)]">
                          {hit.subtitle}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                      {getProvider(hit.provider).label}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3 py-2 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3">
            <CoverImage
              services={services}
              sha256={coverBlobSha256}
              title={title || "Cover"}
              className="h-20 w-14"
            />
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--text-secondary)]">
                Cover Image
              </div>
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={(e) => void handleCoverFile(e)}
                className="hidden"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={coverUploading}
                  onClick={() => coverInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  {coverUploading ? "Uploading..." : "Upload Cover"}
                </button>
                {coverBlobSha256 && (
                  <button
                    type="button"
                    disabled={coverUploading}
                    onClick={() => setCoverBlobSha256(null)}
                    className="rounded-lg px-2 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--danger)]"
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="sm:col-span-2 block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Title *
              </span>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. 本好きの下剋上"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Variant
              </span>
              <input
                type="text"
                value={variant}
                onChange={(e) => setVariant(e.target.value)}
                placeholder="e.g. LN, WN, Manga"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </label>
          </div>

          {/* Inline Series Picker */}
          <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <Layers className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                Series Link (optional)
              </span>
              {titleStemSuggestion && (
                <button
                  type="button"
                  onClick={() => {
                    setSeriesChoice(titleStemSuggestion.series.uid);
                    if (titleStemSuggestion.volumeLabel) {
                      const num = Number(titleStemSuggestion.volumeLabel);
                      if (Number.isFinite(num) && !seriesOrderInput) {
                        setSeriesOrderInput(String(num));
                      }
                      if (!seriesLabelInput) {
                        setSeriesLabelInput(
                          /^\d+(\.\d+)?$/.test(titleStemSuggestion.volumeLabel)
                            ? `Vol. ${titleStemSuggestion.volumeLabel}`
                            : titleStemSuggestion.volumeLabel,
                        );
                      }
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--m3-on-primary-container)] hover:opacity-95 cursor-pointer"
                >
                  Link to &ldquo;{titleStemSuggestion.series.title}&rdquo;
                  {titleStemSuggestion.volumeLabel
                    ? ` (#${titleStemSuggestion.volumeLabel})`
                    : ""}
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
              <label className="block sm:col-span-2">
                <span className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  Series
                </span>
                <select
                  aria-label="Series"
                  value={seriesChoice}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSeriesChoice(next);
                    if (next === "__new__" && !newSeriesTitle.trim() && title.trim()) {
                      setNewSeriesTitle(extractSeriesStem(title).stem || title.trim());
                    }
                  }}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  <option value="">None (Standalone)</option>
                  {availableSeries.map((s) => (
                    <option key={s.uid} value={s.uid}>
                      {s.variant ? `${s.title} (${s.variant})` : s.title}
                    </option>
                  ))}
                  <option value="__new__">+ Create new series...</option>
                </select>
              </label>

              {seriesChoice && (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      Order
                    </span>
                    <input
                      type="number"
                      step="any"
                      value={seriesOrderInput}
                      onChange={(e) => setSeriesOrderInput(e.target.value)}
                      placeholder="1, 1.5, 2"
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      Label
                    </span>
                    <input
                      type="text"
                      value={seriesLabelInput}
                      onChange={(e) => setSeriesLabelInput(e.target.value)}
                      placeholder="Vol. 1, 外伝"
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                    />
                  </label>
                </>
              )}
            </div>

            {seriesChoice === "__new__" && (
              <label className="block">
                <span className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  New Series Title *
                </span>
                <input
                  type="text"
                  value={newSeriesTitle}
                  onChange={(e) => setNewSeriesTitle(e.target.value)}
                  placeholder="e.g. 本好きの下剋上"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </label>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="block">
              <div className="mb-1 flex items-center justify-between gap-2">
                <label
                  htmlFor="work-form-category"
                  className="text-xs font-medium text-[var(--text-secondary)]"
                >
                  Category
                </label>
                {defaultCategory && defaultCategory !== category && (
                  <button
                    type="button"
                    onClick={handleResetCategoryToDefault}
                    className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    Reset to default ({defaultCategory})
                  </button>
                )}
              </div>
              <select
                id="work-form-category"
                value={category}
                onChange={(e) => handleCategoryChange(e.target.value as MediaCategory)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              >
                {CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="block">
              <label
                htmlFor="work-form-subcategory"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                Subcategory
              </label>
              <select
                id="work-form-subcategory"
                value={
                  customSubcategoryMode
                    ? CUSTOM_SUBCATEGORY_VALUE
                    : subcategory
                }
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === CUSTOM_SUBCATEGORY_VALUE) {
                    setCustomSubcategoryMode(true);
                  } else {
                    setCustomSubcategoryMode(false);
                    handleSubcategoryChange(val);
                  }
                }}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              >
                {(() => {
                  const activeCat = CATEGORIES.find((c) => c.value === category);
                  const otherCats = CATEGORIES.filter((c) => c.value !== category);
                  const hasCustomCurrent =
                    subcategory.trim().length > 0 &&
                    !ALL_SUBCATEGORY_PRESETS.has(subcategory);
                  return (
                    <>
                      {hasCustomCurrent && (
                        <option value={subcategory}>{subcategory}</option>
                      )}
                      {activeCat && (
                        <optgroup label={activeCat.label}>
                          {activeCat.presets.map((preset) => (
                            <option key={preset} value={preset}>
                              {preset}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {otherCats.map((cat) => (
                        <optgroup key={cat.value} label={cat.label}>
                          {cat.presets.map((preset) => (
                            <option key={preset} value={preset}>
                              {preset}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                      <option value={CUSTOM_SUBCATEGORY_VALUE}>Custom...</option>
                    </>
                  );
                })()}
              </select>
              {customSubcategoryMode && (
                <input
                  type="text"
                  aria-label="Custom subcategory"
                  value={subcategory}
                  onChange={(e) => handleSubcategoryChange(e.target.value)}
                  placeholder="Enter custom subcategory..."
                  autoFocus
                  className="mt-1.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Tracking Status
              </span>
              <select
                value={trackingStatus}
                onChange={(e) =>
                  setTrackingStatus(e.target.value as TrackingStatus)
                }
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              >
                {TRACKING_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Archive Status
              </span>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as WorkStatus)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              >
                {WORK_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Language
              </span>
              <input
                type="text"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              />
            </label>
            <label className="sm:col-span-2 block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Description
              </span>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-primary)]"
              />
            </label>
          </div>

          {tags.length > 0 && (() => {
            const normalizedTagQuery = tagSearch.trim().toLowerCase();
            const showSearch = tags.length > DEFAULT_VISIBLE_TAGS;
            const groups = groupByTagNamespace(tags, (t) => t.namespace);

            return (
              <div className="space-y-2.5">
                {showSearch && (
                  <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[92px_minmax(0,1fr)]">
                    <div className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      <TagIcon className="h-3 w-3 shrink-0" />
                      <span>Tags</span>
                    </div>
                    <div className="relative flex items-center">
                      <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <input
                        type="search"
                        value={tagSearch}
                        onChange={(e) => setTagSearch(e.target.value)}
                        placeholder={`Search ${tags.length} tags...`}
                        aria-label="Search tags"
                        className="h-7 w-full rounded-full border border-[var(--border-subtle)] bg-[var(--surface-1)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--m3-primary)] focus:outline-none"
                      />
                      {tagSearch && (
                        <button
                          type="button"
                          onClick={() => setTagSearch("")}
                          aria-label="Clear tag search"
                          className="absolute right-2 rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {groups.map((group) => {
                  const selectedInGroup = group.items.filter((t) =>
                    selectedTagUids.includes(t.uid),
                  );
                  const hasSelectedInGroup = selectedInGroup.length > 0;
                  const filteredItems = normalizedTagQuery
                    ? group.items.filter((t) =>
                        t.name.toLowerCase().includes(normalizedTagQuery),
                      )
                    : group.items;

                  if (normalizedTagQuery && filteredItems.length === 0) {
                    return null;
                  }

                  const isCollapsed =
                    !normalizedTagQuery &&
                    collapsedTagNamespaces.has(group.namespace);
                  const isExpanded =
                    Boolean(normalizedTagQuery) ||
                    expandedTagNamespaces.has(group.namespace);

                  // Always keep selected tags visible at the front when compressed.
                  const orderedItems = isExpanded
                    ? filteredItems
                    : [
                        ...filteredItems.filter((t) =>
                          selectedTagUids.includes(t.uid),
                        ),
                        ...filteredItems.filter(
                          (t) => !selectedTagUids.includes(t.uid),
                        ),
                      ];
                  const visibleLimit = Math.max(
                    DEFAULT_VISIBLE_TAGS,
                    selectedInGroup.length,
                  );
                  const visibleItems = isExpanded
                    ? orderedItems
                    : orderedItems.slice(0, visibleLimit);
                  const hiddenCount = Math.max(
                    0,
                    orderedItems.length - visibleItems.length,
                  );

                  return (
                    <div
                      key={group.namespace}
                      className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[92px_minmax(0,1fr)]"
                    >
                      <button
                        type="button"
                        onClick={() => toggleTagNamespaceCollapsed(group.namespace)}
                        aria-expanded={!isCollapsed}
                        className="inline-flex items-center gap-1 pt-1 text-left text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">{group.label}</span>
                        <span className="m3-display-num text-[10px] font-medium opacity-75">
                          {group.items.length}
                        </span>
                        {hasSelectedInGroup && (
                          <span className="m3-display-num rounded-full bg-[var(--m3-primary)] px-1.5 text-[10px] font-bold text-[var(--m3-on-primary)]">
                            {selectedInGroup.length}
                          </span>
                        )}
                      </button>

                      {isCollapsed ? (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-[var(--text-muted)]">
                          {hasSelectedInGroup ? (
                            selectedInGroup.map((tag) => (
                              <button
                                key={tag.uid}
                                type="button"
                                onClick={() => toggleTag(tag.uid)}
                                className="rounded-full border border-[var(--accent)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)] cursor-pointer"
                              >
                                {tag.name}
                              </button>
                            ))
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                toggleTagNamespaceCollapsed(group.namespace)
                              }
                              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              Show {group.items.length} {group.label.toLowerCase()}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div
                          className="flex flex-wrap items-center gap-1.5"
                          role="group"
                          aria-label={group.label}
                        >
                          {visibleItems.map((tag) => {
                            const active = selectedTagUids.includes(tag.uid);
                            return (
                              <button
                                key={tag.uid}
                                type="button"
                                onClick={() => toggleTag(tag.uid)}
                                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                                  active
                                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                    : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                                }`}
                              >
                                {tag.name}
                              </button>
                            );
                          })}
                          {!normalizedTagQuery && hiddenCount > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                toggleTagNamespaceExpanded(group.namespace)
                              }
                              className="rounded-full border border-dashed border-[var(--border-strong)] bg-[var(--surface-1)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              +{hiddenCount} more
                            </button>
                          )}
                          {!normalizedTagQuery &&
                            isExpanded &&
                            group.items.length > DEFAULT_VISIBLE_TAGS && (
                              <button
                                type="button"
                                onClick={() =>
                                  toggleTagNamespaceExpanded(group.namespace)
                                }
                                className="rounded-full border border-dashed border-[var(--border-strong)] px-2.5 py-1 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                Show less
                              </button>
                            )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {normalizedTagQuery &&
                  groups.every(
                    (g) =>
                      !g.items.some((t) =>
                        t.name.toLowerCase().includes(normalizedTagQuery),
                      ),
                  ) && (
                    <p className="text-xs text-[var(--text-muted)] sm:pl-[100px]">
                      No tags match &ldquo;{tagSearch.trim()}&rdquo;.
                    </p>
                  )}
              </div>
            );
          })()}

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                extra_data Facets (leave value blank for boolean tag)
              </span>
              <button
                type="button"
                onClick={() =>
                  setExtraRows((prev) => [...prev, { key: "", value: "" }])
                }
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              >
                <Plus className="h-3.5 w-3.5" /> Add Facet
              </button>
            </div>
            <div className="space-y-1.5">
              {extraRows.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) =>
                      setExtraRows((prev) =>
                        prev.map((r, i) =>
                          i === idx ? { ...r, key: e.target.value } : r,
                        ),
                      )
                    }
                    placeholder="Key (e.g. Difficulty, NSFW)"
                    className="w-1/2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      setExtraRows((prev) =>
                        prev.map((r, i) =>
                          i === idx ? { ...r, value: e.target.value } : r,
                        ),
                      )
                    }
                    placeholder='Value ("" for boolean flag)'
                    className="w-1/2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setExtraRows((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)]"
                    aria-label="Remove facet row"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-sm text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {submitting ? "Saving..." : existing ? "Save Changes" : "Create Work"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
