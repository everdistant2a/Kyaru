import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Layers,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { CoverImage } from "../library/CoverImage";
import {
  applyExclusiveJitenRowAction,
  JitenVolumeAlignmentTable,
} from "../library/JitenVolumeAlignmentTable";
import { groupByTagNamespace } from "../library/tagGroups";
import { extractSeriesStem } from "../reader/epub/bookshelfGrouping";
import type {
  AppServices,
  Tag,
  WorkDetail,
  WorkSummary,
} from "../services/types";
import { commitCachedCover, fetchPreviewCoverCached } from "./coverCache";
import {
  buildApplyImportInput,
  computeMetadataDiff,
  defaultDiffSelection,
  detectPresetFromSelection,
  selectionForPreset,
  summarizeDiffSelection,
  tagKey,
  type DiffSelectionState,
  type ScalarFieldId,
} from "./diffEngine";
import {
  detectProviderFromUrl,
  getProvider,
  METADATA_PROVIDERS,
  rankSearchableProvidersForCategory,
  searchRecommendedProviders,
  URL_ONLY_PROVIDERS,
  type ImporterSearchHit,
  type ProposedMetadata,
  type ProviderId,
} from "./index";
import {
  applyJitenSeriesVolumeSync,
  findBestJitenUnitForWork,
  formatVolumeSeriesLabel,
  matchJitenUnitsToWorks,
  projectJitenUnitAsVolumeMetadata,
  type JitenRowAction,
  type JitenVolumeMatchReason,
} from "./jitenVolumeMatcher";

interface DiffMergeModalProps {
  services: AppServices;
  existingDetail?: WorkDetail | null;
  initialSource?: { provider: ProviderId; url: string } | null;
  initialMode?: "jiten" | "url";
  onApplied: (detail: WorkDetail) => void;
  onSeriesImported?: (seriesUid: string) => void | Promise<void>;
  onClose: () => void;
}

function buildInitialSearchQuery(
  existingDetail: WorkDetail | null,
  initialSource: { provider: ProviderId; url: string } | null,
  initialMode?: "jiten" | "url",
): string {
  if (initialMode === "url") {
    return initialSource?.url ?? "";
  }
  if (initialSource?.url) {
    return initialSource.url;
  }
  if (!existingDetail) {
    return "";
  }
  const providerPref = initialMode === "jiten" ? "jiten" : (initialSource?.provider ?? "jiten");
  if (providerPref === "jiten") {
    const seriesTitle = existingDetail.work.seriesTitle?.trim();
    if (seriesTitle) return seriesTitle;
    const stem = extractSeriesStem(existingDetail.work.title);
    if (stem.volumeLabel !== null && stem.stem.trim()) {
      return stem.stem.trim();
    }
  }
  return existingDetail.work.title;
}

function describeMatchReason(reason: JitenVolumeMatchReason): string {
  switch (reason) {
    case "linked_deck":
      return "Linked Jiten sub-deck";
    case "volume_number":
      return "Auto-matched by volume number";
    case "part_label":
      return "Auto-matched by part label";
    case "title_match":
      return "Auto-matched by title";
  }
}

export function DiffMergeModal({
  services,
  existingDetail = null,
  initialSource = null,
  initialMode,
  onApplied,
  onSeriesImported,
  onClose,
}: DiffMergeModalProps) {
  const [providerId, setProviderId] = useState<ProviderId | "auto">(
    initialMode === "jiten"
      ? "jiten"
      : (initialSource?.provider ?? "auto"),
  );
  const [query, setQuery] = useState(() =>
    buildInitialSearchQuery(existingDetail, initialSource, initialMode),
  );
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<ImporterSearchHit[]>([]);
  const [showUnchanged, setShowUnchanged] = useState(false);

  const [loadingDetails, setLoadingDetails] = useState(false);
  const [rawProposed, setRawProposed] = useState<ProposedMetadata | null>(null);
  const [jitenUnitScope, setJitenUnitScope] = useState<number | "series">("series");
  const [autoMatchedReason, setAutoMatchedReason] =
    useState<JitenVolumeMatchReason | null>(null);
  const [newImportLayout, setNewImportLayout] = useState<
    "series_volumes" | "single_work"
  >("series_volumes");
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const [previewCoverDataUrl, setPreviewCoverDataUrl] = useState<string | null>(
    null,
  );
  const [coverDownloading, setCoverDownloading] = useState(false);
  const [selection, setSelection] = useState<DiffSelectionState | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const coverReqIdRef = useRef(0);

  const rankedSearchableProviders = useMemo(
    () =>
      rankSearchableProvidersForCategory(
        existingDetail?.work.category,
        existingDetail?.work.subcategory,
      ),
    [existingDetail?.work.category, existingDetail?.work.subcategory],
  );

  const provider = useMemo(
    () => (providerId === "auto" ? null : getProvider(providerId)),
    [providerId],
  );

  const refreshCoverPreview = useCallback(
    (coverUrl?: string, coverHeaders?: Record<string, string>) => {
      const cReq = ++coverReqIdRef.current;
      if (!coverUrl) {
        setPreviewCoverDataUrl(null);
        setCoverDownloading(false);
        return;
      }
      setCoverDownloading(true);
      void fetchPreviewCoverCached(services, coverUrl, coverHeaders)
        .then((dataUrl) => {
          if (coverReqIdRef.current === cReq) {
            setPreviewCoverDataUrl(dataUrl);
          }
        })
        .catch(() => {
          if (coverReqIdRef.current === cReq) {
            setPreviewCoverDataUrl(null);
          }
        })
        .finally(() => {
          if (coverReqIdRef.current === cReq) {
            setCoverDownloading(false);
          }
        });
    },
    [services],
  );

  const resolveScopedMetadata = useCallback(
    (
      meta: ProposedMetadata,
      scope: number | "series",
    ): ProposedMetadata => {
      if (
        existingDetail &&
        meta.provider === "jiten" &&
        meta.units.length >= 2 &&
        scope !== "series"
      ) {
        const targetUnit = meta.units.find((u) => u.sortIndex === scope);
        if (targetUnit) {
          return projectJitenUnitAsVolumeMetadata(
            meta,
            targetUnit,
            existingDetail.work.seriesTitle || meta.title,
          );
        }
      }
      return meta;
    },
    [existingDetail],
  );

  const proposed = useMemo(() => {
    if (!rawProposed) return null;
    return resolveScopedMetadata(rawProposed, jitenUnitScope);
  }, [rawProposed, jitenUnitScope, resolveScopedMetadata]);

  const handleChangeJitenUnitScope = useCallback(
    (nextScope: number | "series") => {
      if (!rawProposed) return;
      setJitenUnitScope(nextScope);
      const nextMeta = resolveScopedMetadata(rawProposed, nextScope);
      const nextPlan = computeMetadataDiff(existingDetail, nextMeta);
      setSelection(defaultDiffSelection(nextPlan));
      refreshCoverPreview(nextMeta.coverUrl, nextMeta.coverHeaders);
    },
    [existingDetail, rawProposed, refreshCoverPreview, resolveScopedMetadata],
  );

  const loadProposal = useCallback(
    async (targetProviderId: ProviderId, idOrUrl: string) => {
      const reqId = ++requestIdRef.current;
      setError(null);
      setLoadingDetails(true);
      setRawProposed(null);
      setJitenUnitScope("series");
      setAutoMatchedReason(null);
      setPreviewCoverDataUrl(null);
      setCoverDownloading(false);
      try {
        const prov = getProvider(targetProviderId);
        const meta = await prov.fetchDetails(idOrUrl, services.fetchExternalText);
        if (requestIdRef.current !== reqId) return;

        let initialScope: number | "series" = "series";
        let matchedReason: JitenVolumeMatchReason | null = null;
        if (existingDetail && meta.provider === "jiten" && meta.units.length >= 2) {
          const matched = findBestJitenUnitForWork(meta, existingDetail);
          if (matched) {
            initialScope = matched.unit.sortIndex;
            matchedReason = matched.matchReason;
          }
        }

        const defaultSeriesMode =
          !existingDetail &&
          meta.provider === "jiten" &&
          meta.units.length >= 2 &&
          meta.units[0]?.unitKind === "volume"
            ? "series_volumes"
            : "single_work";

        const effectiveMeta = resolveScopedMetadata(meta, initialScope);
        const plan = computeMetadataDiff(existingDetail, effectiveMeta);
        setRawProposed(meta);
        setJitenUnitScope(initialScope);
        setAutoMatchedReason(matchedReason);
        setNewImportLayout(defaultSeriesMode);
        setSelection(defaultDiffSelection(plan));
        refreshCoverPreview(effectiveMeta.coverUrl, effectiveMeta.coverHeaders);
      } catch (err) {
        if (requestIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (requestIdRef.current === reqId) {
          setLoadingDetails(false);
        }
      }
    },
    [services, existingDetail, refreshCoverPreview, resolveScopedMetadata],
  );

  useEffect(() => {
    if (initialSource) {
      void loadProposal(initialSource.provider, initialSource.url);
    }
  }, [initialSource, loadProposal]);

  const handleSearchOrFetch = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setError(null);

    const detected = detectProviderFromUrl(trimmed);
    if (detected) {
      setProviderId(detected.id);
      await loadProposal(detected.id, trimmed);
      return;
    }

    if (provider && !provider.supportsSearch) {
      await loadProposal(provider.id, trimmed);
      return;
    }

    setSearching(true);
    setHits([]);
    try {
      if (!provider) {
        const res = await searchRecommendedProviders(
          trimmed,
          services.fetchExternalText,
          {
            category: existingDetail?.work.category,
            subcategory: existingDetail?.work.subcategory,
            maxProviders: 2,
          },
        );
        setHits(res.hits);
        if (res.hits.length === 0) {
          setError(
            res.errors[0]?.message ??
              `No results found for "${trimmed}". Try pasting a provider URL.`,
          );
        }
      } else {
        const results = await provider.search(
          trimmed,
          services.fetchExternalText,
        );
        setHits(results);
        if (results.length === 0) {
          setError(`No results found on ${provider.label} for "${trimmed}".`);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  const diffPlan = useMemo(() => {
    if (!proposed) return null;
    return computeMetadataDiff(existingDetail, proposed);
  }, [existingDetail, proposed]);

  const showJitenVolumeScopeBar = Boolean(
    existingDetail &&
      rawProposed?.provider === "jiten" &&
      rawProposed.units.length >= 2,
  );

  const showJitenSeriesLayoutChoice = Boolean(
    !existingDetail &&
      rawProposed?.provider === "jiten" &&
      rawProposed.units.length >= 2 &&
      rawProposed.units[0]?.unitKind === "volume",
  );

  const [seriesLibraryWorks, setSeriesLibraryWorks] = useState<WorkSummary[]>([]);
  const [seriesLibraryTags, setSeriesLibraryTags] = useState<Tag[]>([]);
  const [seriesActionsBySortIndex, setSeriesActionsBySortIndex] = useState<
    Record<number, JitenRowAction>
  >({});

  useEffect(() => {
    if (!showJitenSeriesLayoutChoice || !rawProposed) {
      setSeriesActionsBySortIndex({});
      return;
    }
    let active = true;
    void services
      .getLibrarySnapshot({ includeArchived: true })
      .then((snap) => {
        if (!active) return;
        setSeriesLibraryWorks(snap.works);
        setSeriesLibraryTags(snap.tags);
        const aligned = matchJitenUnitsToWorks(rawProposed, snap.works);
        const nextActions: Record<number, JitenRowAction> = {};
        for (const row of aligned) {
          nextActions[row.unit.sortIndex] = row.matchedWorkUid
            ? { kind: "existing", workUid: row.matchedWorkUid }
            : { kind: "create" };
        }
        setSeriesActionsBySortIndex(nextActions);
      })
      .catch(() => {
        if (!active) return;
        const aligned = matchJitenUnitsToWorks(rawProposed, []);
        const nextActions: Record<number, JitenRowAction> = {};
        for (const row of aligned) {
          nextActions[row.unit.sortIndex] = { kind: "create" };
        }
        setSeriesActionsBySortIndex(nextActions);
      });
    return () => {
      active = false;
    };
  }, [rawProposed, services, showJitenSeriesLayoutChoice]);

  const seriesAlignments = useMemo(() => {
    if (!showJitenSeriesLayoutChoice || !rawProposed) return [];
    return matchJitenUnitsToWorks(rawProposed, seriesLibraryWorks);
  }, [rawProposed, seriesLibraryWorks, showJitenSeriesLayoutChoice]);

  const seriesUnlinkedCandidates = useMemo(
    () =>
      seriesLibraryWorks
        .filter((w) => !w.seriesUid)
        .sort((a, b) =>
          a.title.localeCompare(b.title, undefined, {
            numeric: true,
            sensitivity: "base",
          }),
        ),
    [seriesLibraryWorks],
  );

  const activeSeriesVolumeCount = useMemo(() => {
    if (!showJitenSeriesLayoutChoice) return 0;
    return seriesAlignments.filter((row) => {
      const act = seriesActionsBySortIndex[row.unit.sortIndex];
      return act ? act.kind !== "skip" : true;
    }).length;
  }, [seriesActionsBySortIndex, seriesAlignments, showJitenSeriesLayoutChoice]);

  const handleSeriesRowActionChange = (
    sortIndex: number,
    next: JitenRowAction,
  ) => {
    setSeriesActionsBySortIndex((prev) =>
      applyExclusiveJitenRowAction(prev, sortIndex, next),
    );
  };

  const toggleScalar = (id: ScalarFieldId) => {
    setSelection((prev) => {
      if (!prev) return prev;
      const next = new Set(prev.selectedScalars);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...prev, selectedScalars: next };
    });
  };

  const toggleExtra = (key: string) => {
    setSelection((prev) => {
      if (!prev) return prev;
      const next = new Set(prev.selectedExtraKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...prev, selectedExtraKeys: next };
    });
  };

  const toggleTag = (key: string) => {
    setSelection((prev) => {
      if (!prev) return prev;
      const next = new Set(prev.selectedTagKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...prev, selectedTagKeys: next };
    });
  };

  const toggleUnit = (sortIndex: number) => {
    setSelection((prev) => {
      if (!prev) return prev;
      const next = new Set(prev.selectedUnitIndices);
      if (next.has(sortIndex)) next.delete(sortIndex);
      else next.add(sortIndex);
      return { ...prev, selectedUnitIndices: next };
    });
  };

  const setAllUnits = (selectAll: boolean) => {
    if (!proposed) return;
    if (showJitenSeriesLayoutChoice && newImportLayout === "series_volumes") {
      const nextActions: Record<number, JitenRowAction> = {};
      for (const row of seriesAlignments) {
        if (!selectAll) {
          nextActions[row.unit.sortIndex] = { kind: "skip" };
        } else if (row.matchedWorkUid) {
          nextActions[row.unit.sortIndex] = {
            kind: "existing",
            workUid: row.matchedWorkUid,
          };
        } else {
          nextActions[row.unit.sortIndex] = { kind: "create" };
        }
      }
      setSeriesActionsBySortIndex(nextActions);
      return;
    }
    setSelection((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        selectedUnitIndices: selectAll
          ? new Set(proposed.units.map((u) => u.sortIndex))
          : new Set(),
      };
    });
  };

  const handleApply = async () => {
    if (!proposed || !rawProposed || !selection) return;
    setApplying(true);
    setBatchProgress(null);
    setError(null);
    try {
      // Multi-volume Jiten Series + Individual Volume Works import mode
      if (showJitenSeriesLayoutChoice && newImportLayout === "series_volumes") {
        const snap =
          seriesLibraryWorks.length > 0
            ? { works: seriesLibraryWorks, tags: seriesLibraryTags }
            : await services.getLibrarySnapshot({ includeArchived: true });
        const alignments =
          seriesAlignments.length > 0
            ? seriesAlignments
            : matchJitenUnitsToWorks(rawProposed, snap.works);
        const rows = alignments.map((alignment) => {
          const explicit = seriesActionsBySortIndex[alignment.unit.sortIndex];
          if (explicit) {
            return { alignment, action: explicit };
          }
          if (alignment.matchedWorkUid) {
            return {
              alignment,
              action: {
                kind: "existing" as const,
                workUid: alignment.matchedWorkUid,
              },
            };
          }
          return { alignment, action: { kind: "create" as const } };
        });
        if (rows.every((r) => r.action.kind === "skip")) {
          setError("Select at least one Jiten volume to import into the series.");
          setApplying(false);
          return;
        }

        const syncRes = await applyJitenSeriesVolumeSync({
          services,
          proposed: rawProposed,
          existingWorks: snap.works,
          existingTags: snap.tags,
          rows,
          updateSeriesMetadata: true,
          syncCharacterCounts: selection.selectedScalars.has("characterCountTarget"),
          downloadVolumeCovers: selection.selectedScalars.has("cover"),
          overwriteExistingCovers: false,
          overwriteVolumeTitles: false,
          onProgress: (done, total) => setBatchProgress({ done, total }),
        });

        if (onSeriesImported) {
          await onSeriesImported(syncRes.series.uid);
        } else {
          const firstUid =
            syncRes.createdWorkUids[0] ?? syncRes.updatedWorkUids[0];
          if (firstUid) {
            const firstDetail = await services.getWorkDetail(firstUid);
            onApplied(firstDetail);
          }
        }
        onClose();
        return;
      }

      let mainCoverSha: string | null = null;
      if (selection.selectedScalars.has("cover") && proposed.coverUrl) {
        try {
          mainCoverSha = await commitCachedCover(
            services,
            proposed.coverUrl,
            proposed.coverHeaders,
          );
        } catch {
          mainCoverSha = null;
        }
      }

      const unitCoverShaBySortIndex = new Map<number, string>();
      const unitCoverTargets = proposed.units.filter(
        (u) => selection.selectedUnitIndices.has(u.sortIndex) && Boolean(u.coverUrl),
      );
      const BATCH_SIZE = 4;
      for (let i = 0; i < unitCoverTargets.length; i += BATCH_SIZE) {
        const batch = unitCoverTargets.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (u) => {
            if (!u.coverUrl) return;
            try {
              const sha = await services.downloadAndStoreCover(
                u.coverUrl,
                proposed.coverHeaders,
              );
              unitCoverShaBySortIndex.set(u.sortIndex, sha);
            } catch {
              // Ignore individual unit cover failures so metadata scaffolding still succeeds.
            }
          }),
        );
      }

      const payload = buildApplyImportInput(
        existingDetail,
        proposed,
        selection,
        mainCoverSha,
        unitCoverShaBySortIndex,
      );
      let finalDetail = await services.applyMetadataImport(payload);

      // When applying a scoped Jiten child volume to a single-volume work, also backfill
      // its primary unit's characterCount (when 0) and missing cover without creating extra units.
      if (
        existingDetail &&
        jitenUnitScope !== "series" &&
        rawProposed.provider === "jiten"
      ) {
        const scopedUnit = rawProposed.units.find(
          (u) => u.sortIndex === jitenUnitScope,
        );
        if (scopedUnit && finalDetail.units.length === 1) {
          const primary = finalDetail.units[0];
          const needsChars =
            selection.selectedScalars.has("characterCountTarget") &&
            primary.characterCount === 0 &&
            scopedUnit.characterCount > 0;
          const needsCover = Boolean(mainCoverSha) && !primary.coverBlobSha256;
          if (needsChars || needsCover) {
            await services.upsertUnit({
              uid: primary.uid,
              workUid: finalDetail.work.uid,
              unitKind: primary.unitKind,
              sortIndex: primary.sortIndex,
              numberLabel: primary.numberLabel,
              title: primary.title,
              characterCount: needsChars
                ? scopedUnit.characterCount
                : primary.characterCount,
              pageCount: primary.pageCount,
              durationSeconds: primary.durationSeconds,
              coverBlobSha256: needsCover ? mainCoverSha : primary.coverBlobSha256,
              trackingStatus: primary.trackingStatus,
            });
            finalDetail = await services.getWorkDetail(finalDetail.work.uid);
          }
        }
      }

      if (diffPlan?.seriesProposal && selection.linkToSeries) {
        const proposal = diffPlan.seriesProposal;
        const scopedUnit =
          jitenUnitScope !== "series"
            ? rawProposed.units.find((u) => u.sortIndex === jitenUnitScope)
            : undefined;
        const resolvedOrder =
          scopedUnit?.inferredVolumeOrder ??
          proposal.suggestedOrder ??
          (scopedUnit ? scopedUnit.sortIndex : null);
        const resolvedLabel = scopedUnit
          ? formatVolumeSeriesLabel(
              scopedUnit.inferredVolumeLabel ?? scopedUnit.numberLabel,
              scopedUnit.sortIndex,
              scopedUnit.unitKind,
            )
          : proposal.suggestedLabel;
        try {
          const allSeries = await services.listSeries();
          const matchedSeries = allSeries.find(
            (s) =>
              s.title.trim().toLowerCase() ===
              proposal.seriesTitle.trim().toLowerCase(),
          );
          await services.assignWorksToSeries(
            matchedSeries
              ? {
                  seriesUid: matchedSeries.uid,
                  members: [
                    {
                      workUid: finalDetail.work.uid,
                      seriesOrder: resolvedOrder,
                      seriesLabel: resolvedLabel,
                    },
                  ],
                }
              : {
                  newSeriesTitle: proposal.seriesTitle,
                  newSeriesCoverBlobSha256: finalDetail.work.coverBlobSha256,
                  members: [
                    {
                      workUid: finalDetail.work.uid,
                      seriesOrder: resolvedOrder,
                      seriesLabel: resolvedLabel,
                    },
                  ],
                },
          );
          finalDetail = await services.getWorkDetail(finalDetail.work.uid);
        } catch {
          // Best-effort series link; metadata import already succeeded
        }
      }
      onApplied(finalDetail);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
      setBatchProgress(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              {existingDetail
                ? `Enrich Metadata — ${existingDetail.work.title}`
                : "Import Work Metadata"}
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              Fetch from {METADATA_PROVIDERS.length} providers through Kyaru's SSRF-hardened proxy and review changes before applying.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {/* Smart Omnibox: Auto + Searchable providers + URL auto-detection */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setProviderId("auto");
                  setHits([]);
                  setError(null);
                }}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  providerId === "auto"
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                Auto
              </button>
              {rankedSearchableProviders.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setProviderId(p.id);
                    setHits([]);
                    setError(null);
                  }}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    providerId === p.id
                      ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <form onSubmit={handleSearchOrFetch} className="flex gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={
                    provider
                      ? provider.placeholder
                      : "Search title across recommended providers or paste any provider URL…"
                  }
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] py-2 pl-9 pr-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={searching || loadingDetails}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                {searching || loadingDetails ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                {detectProviderFromUrl(query)
                  ? `Fetch ${detectProviderFromUrl(query)?.label}`
                  : !provider || provider.supportsSearch
                    ? "Search"
                    : "Fetch"}
              </button>
            </form>

            <p className="text-[11px] text-[var(--text-muted)]">
              Also paste any URL directly from{" "}
              {URL_ONLY_PROVIDERS.map((p) => p.label).join(", ")} — provider is
              auto-detected.
            </p>
          </div>

          {error && (
            <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-2.5 text-xs text-[var(--danger)]">
              {error}
            </div>
          )}

          {loadingDetails && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Fetching metadata{provider ? ` from ${provider.label}` : ""}...
            </div>
          )}

          {/* Search results picker */}
          {!proposed && !loadingDetails && hits.length > 0 && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {hits.map((hit) => (
                <button
                  key={`${hit.provider}:${hit.externalId}`}
                  type="button"
                  onClick={() => void loadProposal(hit.provider, hit.url)}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3 text-left transition-colors hover:border-[var(--accent)]/60 hover:bg-[var(--surface-hover)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      {hit.title}
                    </div>
                    {hit.subtitle && (
                      <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                        {hit.subtitle}
                      </div>
                    )}
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                </button>
              ))}
            </div>
          )}

          {/* Interactive Diff-Merge View */}
          {proposed && rawProposed && diffPlan && selection && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-4 py-3">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-semibold text-[var(--accent)]">
                    {proposed.providerLabel}
                  </span>
                  <span aria-hidden="true" className="text-[var(--text-muted)]">
                    ·
                  </span>
                  <a
                    href={proposed.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      void services.openExternalUrl(proposed.sourceUrl).catch((err) => {
                        setError(err instanceof Error ? err.message : String(err));
                      });
                    }}
                    className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                  >
                    {proposed.sourceUrl}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
                {hits.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setRawProposed(null)}
                    className="text-xs text-[var(--accent)] hover:underline"
                  >
                    Back to search results
                  </button>
                )}
              </div>

              {/* Jiten Volume Scope Selector when enriching a single volume against a multi-volume Jiten deck */}
              {showJitenVolumeScopeBar && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[var(--text-primary)]">
                      Target Jiten Volume
                    </span>
                    {autoMatchedReason && jitenUnitScope !== "series" && (
                      <span className="text-[var(--text-muted)]">
                        {describeMatchReason(autoMatchedReason)}
                      </span>
                    )}
                  </div>
                  <select
                    aria-label="Target Jiten Volume"
                    value={
                      jitenUnitScope === "series"
                        ? "series"
                        : String(jitenUnitScope)
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      handleChangeJitenUnitScope(
                        val === "series" ? "series" : Number(val),
                      );
                    }}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    {rawProposed.units.map((u) => {
                      const charsLabel =
                        u.characterCount > 0
                          ? ` · ${u.characterCount.toLocaleString()} chars`
                          : "";
                      const subLabel = u.subtitle ? ` · ${u.subtitle}` : "";
                      return (
                        <option key={u.sortIndex} value={String(u.sortIndex)}>
                          {formatVolumeSeriesLabel(
                            u.inferredVolumeLabel ?? u.numberLabel,
                            u.sortIndex,
                            u.unitKind,
                          )}{" "}
                          — {u.title}
                          {charsLabel}
                          {subLabel}
                        </option>
                      );
                    })}
                    <option value="series">
                      Entire Series Deck ({rawProposed.units.length} child units)
                    </option>
                  </select>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {jitenUnitScope === "series"
                      ? "Applies series-wide totals and scaffolds child volume units directly inside this work."
                      : "Applies only this specific Jiten sub-deck's character count, difficulty, cover, and sub-deck URL to this volume."}
                  </p>
                </div>
              )}

              {/* New Multi-Volume Jiten Series Layout Choice */}
              {showJitenSeriesLayoutChoice && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[var(--text-primary)]">
                      Multi-Volume Import Structure
                    </span>
                    <span className="tabular-nums text-[var(--text-muted)]">
                      {newImportLayout === "series_volumes"
                        ? activeSeriesVolumeCount
                        : selection.selectedUnitIndices.size}{" "}
                      of {rawProposed.units.length} volumes selected
                    </span>
                  </div>
                  <div
                    className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                    role="radiogroup"
                    aria-label="Multi-Volume Import Structure"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={newImportLayout === "series_volumes"}
                      onClick={() => setNewImportLayout("series_volumes")}
                      className={`rounded-lg border p-3 text-left text-xs transition-colors cursor-pointer ${
                        newImportLayout === "series_volumes"
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <div className="font-semibold">
                        Series + Individual Volume Cards
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        Creates a Series and links each volume with its own cover, Jiten difficulty, character count, and sub-deck URL.
                      </div>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={newImportLayout === "single_work"}
                      onClick={() => setNewImportLayout("single_work")}
                      className={`rounded-lg border p-3 text-left text-xs transition-colors cursor-pointer ${
                        newImportLayout === "single_work"
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <div className="font-semibold">
                        Single Work with Child Units
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        Keeps all {rawProposed.units.length} volumes inside one combined Media card.
                      </div>
                    </button>
                  </div>
                </div>
              )}

              {/* Side-by-side cover preview */}
              {proposed.coverUrl && (
                <div className="flex items-center gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
                  <div className="flex items-center gap-3">
                    {existingDetail && (
                      <>
                        <div className="text-center">
                          <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                            Old
                          </div>
                          <CoverImage
                            services={services}
                            sha256={existingDetail.work.coverBlobSha256}
                            title={existingDetail.work.title}
                            className="h-24 w-16"
                          />
                        </div>
                        <ArrowRight className="h-4 w-4 text-[var(--text-muted)]" />
                      </>
                    )}
                    <div className="text-center">
                      <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--accent)]">
                        New
                      </div>
                      {coverDownloading ? (
                        <div className="flex h-24 w-16 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)]">
                          <Loader2 className="h-4 w-4 animate-spin text-[var(--text-muted)]" />
                        </div>
                      ) : previewCoverDataUrl ? (
                        <img
                          src={previewCoverDataUrl}
                          alt={proposed.title ?? "Cover"}
                          className="h-24 w-16 rounded-lg border border-[var(--border-subtle)] object-cover"
                        />
                      ) : (
                        <CoverImage
                          services={services}
                          sha256={null}
                          title={proposed.title ?? "Cover"}
                          className="h-24 w-16"
                        />
                      )}
                    </div>
                  </div>
                  <div className="text-xs text-[var(--text-secondary)]">
                    {previewCoverDataUrl
                      ? "Cover preview verified (persisted to store only when applied)."
                      : coverDownloading
                        ? "Downloading & validating cover..."
                        : "Cover preview unavailable; download failed or unsupported format."}
                  </div>
                </div>
              )}

              {/* Merge Presets & Summary Bar */}
              {(() => {
                const activePreset = detectPresetFromSelection(diffPlan, selection);
                const summary = summarizeDiffSelection(diffPlan, selection);
                const hiddenUnchangedCount =
                  diffPlan.scalars.filter((s) => !s.changed).length +
                  diffPlan.extraData.filter((e) => !e.changed).length;
                return (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3.5 py-2.5"
                    data-testid="diff-merge-presets-bar"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setSelection(selectionForPreset(diffPlan, "fill_empty"))
                        }
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                          activePreset === "fill_empty"
                            ? "bg-[var(--accent)] text-white"
                            : "border border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        Fill Empty Only
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setSelection(selectionForPreset(diffPlan, "overwrite_all"))
                        }
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                          activePreset === "overwrite_all"
                            ? "bg-[var(--accent)] text-white"
                            : "border border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        Overwrite Changed
                      </button>
                      <span className="ml-1 text-[11px] tabular-nums text-[var(--text-muted)]">
                        {summary.totalSelected} field
                        {summary.totalSelected === 1 ? "" : "s"} selected
                      </span>
                    </div>
                    {hiddenUnchangedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowUnchanged((prev) => !prev)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {showUnchanged ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                        {showUnchanged
                          ? `Hide unchanged (${hiddenUnchangedCount})`
                          : `Show unchanged (${hiddenUnchangedCount})`}
                      </button>
                    )}
                  </div>
                );
              })()}

              {/* Scalar field diffs */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Core Fields
                </h3>
                {diffPlan.scalars
                  .filter(
                    (row) =>
                      showUnchanged ||
                      row.changed ||
                      selection.selectedScalars.has(row.id),
                  )
                  .map((row) => (
                  <label
                    key={row.id}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3 hover:bg-[var(--surface-hover)]/40"
                  >
                    <input
                      type="checkbox"
                      checked={selection.selectedScalars.has(row.id)}
                      onChange={() => toggleScalar(row.id)}
                      className="mt-1 accent-[var(--accent)]"
                    />
                    <div className="min-w-0 flex-1 space-y-1 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {row.label}
                        </span>
                        {row.provenance === "entireSeries" && (
                          <span className="text-[11px] font-medium text-[var(--warning)]">
                            · From Entire Series
                          </span>
                        )}
                      </div>
                      {row.oldDisplay && (
                        <div className="line-through text-[var(--text-muted)]">
                          {row.oldDisplay}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap text-[var(--success)]">
                        {row.newDisplay}
                      </div>
                    </div>
                  </label>
                ))}
              </div>

              {/* extra_data diffs */}
              {diffPlan.extraData.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    extra_data Facets
                  </h3>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {diffPlan.extraData.map((row) => (
                      <label
                        key={row.key}
                        className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2.5 text-xs"
                      >
                        <input
                          type="checkbox"
                          checked={selection.selectedExtraKeys.has(row.key)}
                          onChange={() => toggleExtra(row.key)}
                          className="mt-0.5 accent-[var(--accent)]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                            <span className="truncate">{row.key}</span>
                            {row.provenance === "entireSeries" && (
                              <span className="text-[10px] text-[var(--warning)]">
                                · Series
                              </span>
                            )}
                          </div>
                          {row.oldValue !== undefined && row.changed && (
                            <div className="truncate line-through text-[var(--text-muted)]">
                              {row.oldValue}
                            </div>
                          )}
                          <div className="truncate text-[var(--text-secondary)]">
                            {row.newValue}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {/* Tags grouped by category */}
              {diffPlan.tags.length > 0 && (
                <div className="space-y-3">
                  {groupByTagNamespace(
                    diffPlan.tags,
                    (row) => row.tag.namespace,
                  ).map((group) => (
                    <div key={group.namespace} className="space-y-1.5">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {group.label}
                      </h3>
                      <div className="flex flex-wrap gap-1.5">
                        {group.items.map((row) => {
                          const k = tagKey(row.tag);
                          const checked = selection.selectedTagKeys.has(k);
                          return (
                            <button
                              key={k}
                              type="button"
                              onClick={() => toggleTag(k)}
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs cursor-pointer ${
                                checked
                                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                  : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-muted)]"
                              }`}
                            >
                              {checked && <Check className="h-3 w-3" />}
                              {row.tag.name}
                              {row.alreadyPresent && " (linked)"}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Unit Scaffolder (Jiten child volumes/episodes) */}
              {diffPlan.units.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {showJitenSeriesLayoutChoice &&
                      newImportLayout === "series_volumes"
                        ? `Jiten Volumes to Import (${diffPlan.units.length})`
                        : `Child Units Scaffolder (${diffPlan.units.length})`}
                    </h3>
                    <div className="flex gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setAllUnits(true)}
                        className="text-[var(--accent)] hover:underline"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setAllUnits(false)}
                        className="text-[var(--text-muted)] hover:underline"
                      >
                        Deselect all
                      </button>
                    </div>
                  </div>
                  {showJitenSeriesLayoutChoice &&
                  newImportLayout === "series_volumes" ? (
                    <JitenVolumeAlignmentTable
                      alignments={seriesAlignments}
                      actionsBySortIndex={seriesActionsBySortIndex}
                      unlinkedWorks={seriesUnlinkedCandidates}
                      onRowActionChange={handleSeriesRowActionChange}
                    />
                  ) : (
                    <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2">
                      {diffPlan.units.map((row) => (
                        <label
                          key={`${row.unit.unitKind}-${row.unit.sortIndex}`}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--surface-hover)]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={selection.selectedUnitIndices.has(
                                row.unit.sortIndex,
                              )}
                              onChange={() => toggleUnit(row.unit.sortIndex)}
                              className="accent-[var(--accent)]"
                            />
                            <span className="shrink-0 font-medium tabular-nums text-[var(--text-secondary)]">
                              {row.unit.unitKind} {row.unit.numberLabel}
                            </span>
                            <span className="truncate text-[var(--text-primary)]">
                              {row.unit.title}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-[var(--text-muted)]">
                            {row.unit.characterCount > 0 && (
                              <span className="tabular-nums">
                                {row.unit.characterCount.toLocaleString()} chars
                              </span>
                            )}
                            {row.unit.subtitle && (
                              <span className="tabular-nums text-[11px]">
                                · {row.unit.subtitle}
                              </span>
                            )}
                            <span className="text-[11px]">
                              · {row.alreadyExists ? "Existing" : "New"}
                            </span>
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Optional Link to Series Proposal */}
              {diffPlan.seriesProposal && (
                <div className="rounded-xl border border-[var(--m3-primary)]/35 bg-[var(--m3-primary-container)]/25 p-3.5">
                  <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                    <input
                      type="checkbox"
                      checked={selection.linkToSeries}
                      onChange={(e) =>
                        setSelection((prev) =>
                          prev ? { ...prev, linkToSeries: e.target.checked } : prev,
                        )
                      }
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                        <Layers className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                        <span>
                          Link to Series: &ldquo;{diffPlan.seriesProposal.seriesTitle}&rdquo;
                          {diffPlan.seriesProposal.suggestedLabel
                            ? ` (${diffPlan.seriesProposal.suggestedLabel})`
                            : ""}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        Non-destructive: links this entry into the series while keeping its own Media card and stats.
                      </p>
                    </div>
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-6 py-4">
          <div className="text-xs tabular-nums text-[var(--text-muted)]">
            {batchProgress
              ? `Syncing volume ${batchProgress.done} / ${batchProgress.total}...`
              : ""}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-sm text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!proposed || applying}
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {applying && <Loader2 className="h-4 w-4 animate-spin" />}
              {existingDetail
                ? "Apply Selected Changes"
                : showJitenSeriesLayoutChoice &&
                    newImportLayout === "series_volumes"
                  ? "Import Series & Volumes"
                  : "Import Work"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
