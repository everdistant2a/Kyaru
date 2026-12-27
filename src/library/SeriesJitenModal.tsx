import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { ArrowRight, Download, ExternalLink, Loader2, Search, X } from "lucide-react";
import {
  applyJitenSeriesVolumeSync,
  matchJitenUnitsToWorks,
  type JitenRowAction,
  type JitenVolumeAlignmentRow,
  type JitenVolumeMatchReason,
} from "../importers/jitenVolumeMatcher";
import { extractJitenDeckId, jitenProvider } from "../importers/providers/jiten";
import type { ImporterSearchHit, ProposedMetadata } from "../importers/types";
import { extractSeriesStem } from "../reader/epub/bookshelfGrouping";
import type { AppServices, Series, WorkSummary } from "../services/types";
import { getExtraDataEntry } from "./extraData";
import { compareSeriesMembers } from "./sortEngine";

export interface SeriesJitenModalProps {
  services: AppServices;
  open: boolean;
  series: Series;
  allWorks: WorkSummary[];
  onClose: () => void;
  onSynced: (series: Series) => void | Promise<void>;
}

function normalizeStemKey(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /[\s\u3000\-–—−－:：〜~～・/／,、._!?！？「」『』()（）[\]【】〈〉《》]+/g,
      "",
    );
}

function formatMatchReasonShort(reason: JitenVolumeMatchReason | null): string {
  switch (reason) {
    case "linked_deck":
      return "Linked deck";
    case "volume_number":
      return "Vol. #";
    case "part_label":
      return "Part";
    case "title_match":
      return "Title";
    default:
      return "—";
  }
}

function encodeActionValue(action: JitenRowAction): string {
  if (action.kind === "existing") return `work:${action.workUid}`;
  return action.kind;
}

function decodeActionValue(raw: string): JitenRowAction {
  if (raw.startsWith("work:")) {
    return { kind: "existing", workUid: raw.slice("work:".length) };
  }
  if (raw === "create") return { kind: "create" };
  return { kind: "skip" };
}

export function SeriesJitenModal({
  services,
  open,
  series,
  allWorks,
  onClose,
  onSynced,
}: SeriesJitenModalProps) {
  const existingJitenUrl = useMemo(
    () => getExtraDataEntry(series.extraData, "Source (Jiten)")?.value?.trim() ?? "",
    [series.extraData],
  );

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [loadingDeck, setLoadingDeck] = useState(false);
  const [hits, setHits] = useState<ImporterSearchHit[]>([]);
  const [proposed, setProposed] = useState<ProposedMetadata | null>(null);
  const [actionsBySortIndex, setActionsBySortIndex] = useState<
    Record<number, JitenRowAction>
  >({});

  const [updateSeriesMetadata, setUpdateSeriesMetadata] = useState(true);
  const [syncCharacterCounts, setSyncCharacterCounts] = useState(true);
  const [downloadVolumeCovers, setDownloadVolumeCovers] = useState(true);
  const [overwriteExistingCovers, setOverwriteExistingCovers] = useState(false);
  const [overwriteVolumeTitles, setOverwriteVolumeTitles] = useState(false);

  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const memberWorks = useMemo(
    () =>
      allWorks
        .filter((w) => w.seriesUid === series.uid)
        .sort(compareSeriesMembers),
    [allWorks, series.uid],
  );

  const matchingUnlinkedWorks = useMemo(() => {
    const targetStems = new Set<string>();
    for (const candidate of [series.title, proposed?.title ?? ""]) {
      const k = normalizeStemKey(extractSeriesStem(candidate).stem || candidate);
      if (k.length >= 2) targetStems.add(k);
    }
    if (targetStems.size === 0) return [];
    return allWorks
      .filter((w) => {
        if (w.seriesUid) return false;
        const wStem = normalizeStemKey(extractSeriesStem(w.title).stem || w.title);
        if (!wStem) return false;
        for (const t of targetStems) {
          if (wStem === t || wStem.startsWith(t) || t.startsWith(wStem)) {
            return true;
          }
        }
        return false;
      })
      .sort((a, b) =>
        a.title.localeCompare(b.title, undefined, {
          numeric: true,
          sensitivity: "base",
        }),
      );
  }, [allWorks, proposed?.title, series.title]);

  const candidateWorks = useMemo(
    () => [...memberWorks, ...matchingUnlinkedWorks],
    [memberWorks, matchingUnlinkedWorks],
  );

  const alignments: JitenVolumeAlignmentRow[] = useMemo(() => {
    if (!proposed) return [];
    return matchJitenUnitsToWorks(proposed, candidateWorks, {
      seriesTitle: series.title,
      targetSeriesUid: series.uid,
    });
  }, [candidateWorks, proposed, series.title, series.uid]);

  const loadJitenDeck = useCallback(
    async (idOrUrl: string) => {
      const reqId = ++reqIdRef.current;
      setError(null);
      setLoadingDeck(true);
      setProposed(null);
      try {
        const meta = await jitenProvider.fetchDetails(
          idOrUrl,
          services.fetchExternalText,
        );
        if (reqIdRef.current !== reqId) return;
        setProposed(meta);

        // Compute initial per-row actions: matched works default to enrich-in-place;
        // unmatched Jiten volumes default to "create" only when the series currently
        // has 0 linked books, otherwise "skip" so users aren't surprised by extra cards.
        const initialCandidates = [
          ...allWorks.filter((w) => w.seriesUid === series.uid),
          ...allWorks.filter((w) => {
            if (w.seriesUid) return false;
            const sKey = normalizeStemKey(
              extractSeriesStem(series.title).stem || series.title,
            );
            const mKey = normalizeStemKey(
              extractSeriesStem(meta.title ?? "").stem || (meta.title ?? ""),
            );
            const wKey = normalizeStemKey(extractSeriesStem(w.title).stem || w.title);
            return (
              Boolean(wKey) &&
              ((sKey.length >= 2 && (wKey === sKey || wKey.startsWith(sKey))) ||
                (mKey.length >= 2 && (wKey === mKey || wKey.startsWith(mKey))))
            );
          }),
        ];
        const initialAlignments = matchJitenUnitsToWorks(meta, initialCandidates, {
          seriesTitle: series.title,
          targetSeriesUid: series.uid,
        });
        const defaultUnmatchedKind =
          initialCandidates.length === 0 ? "create" : "skip";
        const nextActions: Record<number, JitenRowAction> = {};
        for (const row of initialAlignments) {
          nextActions[row.unit.sortIndex] = row.matchedWorkUid
            ? { kind: "existing", workUid: row.matchedWorkUid }
            : { kind: defaultUnmatchedKind };
        }
        setActionsBySortIndex(nextActions);
      } catch (err) {
        if (reqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqIdRef.current === reqId) {
          setLoadingDeck(false);
        }
      }
    },
    [allWorks, series.title, series.uid, services.fetchExternalText],
  );

  const runSearch = useCallback(
    async (rawQuery: string) => {
      const trimmed = rawQuery.trim();
      if (!trimmed) return;
      const reqId = ++reqIdRef.current;
      setError(null);

      if (extractJitenDeckId(trimmed)) {
        await loadJitenDeck(trimmed);
        return;
      }

      setSearching(true);
      setHits([]);
      setProposed(null);
      try {
        const results = await jitenProvider.search(
          trimmed,
          services.fetchExternalText,
        );
        if (reqIdRef.current !== reqId) return;
        setHits(results);
        if (results.length === 0) {
          setError(`No Jiten.moe decks found for "${trimmed}".`);
        }
      } catch (err) {
        if (reqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqIdRef.current === reqId) {
          setSearching(false);
        }
      }
    },
    [loadJitenDeck, services.fetchExternalText],
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setHits([]);
    setProposed(null);
    setActionsBySortIndex({});
    setOverwriteExistingCovers(false);
    setOverwriteVolumeTitles(false);

    const startQuery = existingJitenUrl || series.title;
    setQuery(startQuery);
    if (existingJitenUrl && extractJitenDeckId(existingJitenUrl)) {
      void loadJitenDeck(existingJitenUrl);
    } else if (series.title.trim()) {
      void runSearch(series.title);
    }
  }, [open, existingJitenUrl, loadJitenDeck, runSearch, series.title]);

  const handleSubmitSearch = (e: FormEvent) => {
    e.preventDefault();
    void runSearch(query);
  };

  const handleRowActionChange = (sortIndex: number, next: JitenRowAction) => {
    setActionsBySortIndex((prev) => {
      const updated: Record<number, JitenRowAction> = { ...prev };
      // Enforce 1-to-1 volume assignment: if this workUid was mapped to another row, free that row
      if (next.kind === "existing") {
        for (const [k, act] of Object.entries(updated)) {
          const idx = Number(k);
          if (
            idx !== sortIndex &&
            act.kind === "existing" &&
            act.workUid === next.workUid
          ) {
            updated[idx] = { kind: "skip" };
          }
        }
      }
      updated[sortIndex] = next;
      return updated;
    });
  };

  const counts = useMemo(() => {
    let existing = 0;
    let create = 0;
    let skip = 0;
    let unmatched = 0;
    for (const row of alignments) {
      const act = actionsBySortIndex[row.unit.sortIndex] ?? { kind: "skip" };
      if (!row.matchedWorkUid) unmatched += 1;
      if (act.kind === "existing") existing += 1;
      else if (act.kind === "create") create += 1;
      else skip += 1;
    }
    return { existing, create, skip, unmatched };
  }, [actionsBySortIndex, alignments]);

  const allUnmatchedCreating = useMemo(() => {
    const unmatchedRows = alignments.filter((r) => !r.matchedWorkUid);
    if (unmatchedRows.length === 0) return false;
    return unmatchedRows.every(
      (r) => actionsBySortIndex[r.unit.sortIndex]?.kind === "create",
    );
  }, [actionsBySortIndex, alignments]);

  const toggleScaffoldUnmatched = (createUnmatched: boolean) => {
    setActionsBySortIndex((prev) => {
      const next = { ...prev };
      for (const row of alignments) {
        const cur = next[row.unit.sortIndex];
        if (!cur || cur.kind !== "existing") {
          next[row.unit.sortIndex] = {
            kind: createUnmatched ? "create" : "skip",
          };
        }
      }
      return next;
    });
  };

  const handleApply = async () => {
    if (!proposed) return;
    setApplying(true);
    setProgress(null);
    setError(null);
    try {
      // Single-deck Jiten entry with 0 child sub-decks: update series metadata
      // (and enrich the sole member volume if the series has exactly 1 linked book)
      if (alignments.length === 0) {
        let coverSha: string | null = null;
        if (
          proposed.coverUrl &&
          (!series.coverBlobSha256 || overwriteExistingCovers)
        ) {
          try {
            coverSha = await services.downloadAndStoreCover(
              proposed.coverUrl,
              proposed.coverHeaders,
            );
          } catch {
            coverSha = null;
          }
        }
        const savedSeries = await services.updateSeries({
          uid: series.uid,
          title: series.title,
          variant: series.variant,
          description:
            updateSeriesMetadata &&
            proposed.description &&
            !series.description.trim()
              ? proposed.description
              : series.description,
          coverBlobSha256: coverSha ?? series.coverBlobSha256,
          unitCountTarget: series.unitCountTarget,
          extraData: {
            ...series.extraData,
            "Source (Jiten)": proposed.sourceUrl,
            ...(proposed.extraData["Jiten Difficulty"]
              ? { "Jiten Difficulty": proposed.extraData["Jiten Difficulty"] }
              : {}),
          },
          expectedUpdatedAt: series.updatedAt,
        });
        if (memberWorks.length === 1) {
          const onlyDetail = await services.getWorkDetail(memberWorks[0].uid);
          await services.applyMetadataImport({
            workUid: onlyDetail.work.uid,
            expectedUpdatedAt: onlyDetail.work.updatedAt,
            description: !onlyDetail.work.description.trim()
              ? proposed.description
              : undefined,
            coverBlobSha256:
              coverSha &&
              (!onlyDetail.work.coverBlobSha256 || overwriteExistingCovers)
                ? coverSha
                : undefined,
            characterCountTarget:
              syncCharacterCounts && proposed.characterCountTarget
                ? proposed.characterCountTarget
                : undefined,
            extraDataPatch: {
              ...proposed.extraData,
              Series: series.title,
            },
            addTags: proposed.tags,
            scaffoldUnits: [],
          });
        }
        await onSynced(savedSeries);
        onClose();
        return;
      }

      const rows = alignments.map((alignment) => ({
        alignment,
        action: actionsBySortIndex[alignment.unit.sortIndex] ?? {
          kind: "skip" as const,
        },
      }));

      const res = await applyJitenSeriesVolumeSync({
        services,
        proposed,
        existingSeries: series,
        existingWorks: allWorks,
        rows,
        updateSeriesMetadata,
        syncCharacterCounts,
        downloadVolumeCovers,
        overwriteExistingCovers,
        overwriteVolumeTitles,
        onProgress: (done, total) => setProgress({ done, total }),
      });

      await onSynced(res.series);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
      setProgress(null);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Link Jiten Volumes — ${series.title}`}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              Link Jiten Volumes — {series.title}
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              Align Jiten.moe volume sub-decks to individual books in this series for per-volume character targets, covers, and difficulty stats.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Jiten volume link modal"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          <form onSubmit={handleSubmitSearch} className="flex gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search series title on Jiten.moe or paste https://jiten.moe/decks/media/<id>"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] py-2 pl-9 pr-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={searching || loadingDeck}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {searching || loadingDeck ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              {extractJitenDeckId(query) ? "Fetch Deck" : "Search Jiten"}
            </button>
          </form>

          {error && (
            <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-2.5 text-xs text-[var(--danger)]">
              {error}
            </div>
          )}

          {(searching || loadingDeck) && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              {loadingDeck
                ? "Loading Jiten series & volume sub-decks..."
                : "Searching Jiten.moe..."}
            </div>
          )}

          {/* Search hits */}
          {!proposed && !loadingDeck && !searching && hits.length > 0 && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {hits.map((hit) => (
                <button
                  key={hit.externalId}
                  type="button"
                  onClick={() => void loadJitenDeck(hit.url)}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3 text-left transition-colors hover:border-[var(--accent)]/60 hover:bg-[var(--surface-hover)] cursor-pointer"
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

          {/* Loaded Jiten Deck & Volume Alignment Matrix */}
          {proposed && !loadingDeck && (
            <div className="space-y-4">
              {/* Deck summary bar (unboxed middot metadata) */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">
                    {proposed.title}
                  </span>
                  <span aria-hidden="true">·</span>
                  <a
                    href={proposed.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      void services.openExternalUrl(proposed.sourceUrl).catch(() => {});
                    }}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                  >
                    {proposed.sourceUrl}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                  {alignments.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {alignments.length} Jiten volumes
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums text-[var(--text-primary)]">
                        {counts.existing} matched
                      </span>
                      {counts.create > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums text-[var(--accent)]">
                            {counts.create} to create
                          </span>
                        </>
                      )}
                      {counts.skip > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums text-[var(--text-muted)]">
                            {counts.skip} skipped
                          </span>
                        </>
                      )}
                    </>
                  )}
                </div>
                {hits.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setProposed(null)}
                    className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    Change Jiten deck
                  </button>
                )}
              </div>

              {/* Sync options */}
              <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5 text-xs sm:grid-cols-2">
                <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={updateSeriesMetadata}
                    onChange={(e) => setUpdateSeriesMetadata(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>Update series synopsis &amp; target book count</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={syncCharacterCounts}
                    onChange={(e) => setSyncCharacterCounts(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>Sync per-volume character counts &amp; Jiten difficulty</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={downloadVolumeCovers}
                    onChange={(e) => setDownloadVolumeCovers(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>Download missing volume covers</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    disabled={!downloadVolumeCovers}
                    checked={overwriteExistingCovers}
                    onChange={(e) => setOverwriteExistingCovers(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>Overwrite existing covers with Jiten covers</span>
                </label>
                {counts.unmatched > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)] sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={allUnmatchedCreating}
                      onChange={(e) => toggleScaffoldUnmatched(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    <span className="tabular-nums">
                      Create &ldquo;Not Started&rdquo; volume cards for{" "}
                      {counts.unmatched} unowned Jiten{" "}
                      {counts.unmatched === 1 ? "volume" : "volumes"}
                    </span>
                  </label>
                )}
                {counts.existing > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)] sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={overwriteVolumeTitles}
                      onChange={(e) => setOverwriteVolumeTitles(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    <span>Rename matched volume cards to Jiten volume titles</span>
                  </label>
                )}
              </div>

              {/* Alignment table */}
              {alignments.length > 0 ? (
                <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)]">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--border-subtle)] text-[11px] font-semibold text-[var(--text-muted)]">
                        <th className="px-3.5 py-2.5">Jiten Volume</th>
                        <th className="px-3 py-2.5 text-right">Jiten Stats</th>
                        <th className="px-3 py-2.5">Match</th>
                        <th className="px-3.5 py-2.5">Target Volume in Kyaru</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {alignments.map((row) => {
                        const action = actionsBySortIndex[
                          row.unit.sortIndex
                        ] ?? { kind: "skip" };
                        return (
                          <tr
                            key={row.unit.sortIndex}
                            className={
                              action.kind === "skip"
                                ? "opacity-60 hover:bg-[var(--surface-hover)]/40"
                                : "hover:bg-[var(--surface-hover)]/40"
                            }
                          >
                            <td className="px-3.5 py-2.5">
                              <div className="flex items-baseline gap-2">
                                <span className="shrink-0 font-semibold tabular-nums text-[var(--text-secondary)]">
                                  {row.suggestedSeriesLabel}
                                </span>
                                <span
                                  className="max-w-[240px] truncate font-medium text-[var(--text-primary)]"
                                  title={row.unit.title}
                                >
                                  {row.unit.title}
                                </span>
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums text-[var(--text-muted)] whitespace-nowrap">
                              {row.unit.characterCount > 0
                                ? `${row.unit.characterCount.toLocaleString()} ch`
                                : "—"}
                              {row.unit.extraData?.["Jiten Difficulty"]
                                ? ` · Diff ${row.unit.extraData["Jiten Difficulty"]}`
                                : ""}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap text-[var(--text-muted)]">
                              {formatMatchReasonShort(row.matchReason)}
                            </td>
                            <td className="px-3.5 py-2">
                              <select
                                aria-label={`Target volume for ${row.suggestedSeriesLabel}`}
                                value={encodeActionValue(action)}
                                onChange={(e) =>
                                  handleRowActionChange(
                                    row.unit.sortIndex,
                                    decodeActionValue(e.target.value),
                                  )
                                }
                                className="w-full max-w-[280px] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                              >
                                {memberWorks.length > 0 && (
                                  <optgroup label="Volumes in This Series">
                                    {memberWorks.map((w, wIdx) => {
                                      const prefix =
                                        w.seriesLabel?.trim() ||
                                        (typeof w.seriesOrder === "number"
                                          ? `#${w.seriesOrder}`
                                          : `#${wIdx + 1}`);
                                      return (
                                        <option
                                          key={w.uid}
                                          value={`work:${w.uid}`}
                                        >
                                          {prefix} — {w.title}
                                        </option>
                                      );
                                    })}
                                  </optgroup>
                                )}
                                {matchingUnlinkedWorks.length > 0 && (
                                  <optgroup label="Unlinked Library Works">
                                    {matchingUnlinkedWorks.map((w) => (
                                      <option key={w.uid} value={`work:${w.uid}`}>
                                        {w.title} (link to series)
                                      </option>
                                    ))}
                                  </optgroup>
                                )}
                                <option value="create">
                                  + Create new volume ({row.suggestedWorkTitle})
                                </option>
                                <option value="skip">Skip volume</option>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-4 py-3 text-xs text-[var(--text-secondary)]">
                  This Jiten deck has no separate child volume sub-decks. Applying will link{" "}
                  <strong className="text-[var(--text-primary)]">
                    {proposed.title}
                  </strong>{" "}
                  to this series{memberWorks.length === 1 ? " and enrich its single linked book" : ""}.
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] px-6 py-4">
          <div className="text-xs tabular-nums text-[var(--text-muted)]">
            {progress
              ? `Syncing volume ${progress.done} / ${progress.total}...`
              : ""}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={
                !proposed ||
                applying ||
                (alignments.length > 0 &&
                  counts.existing === 0 &&
                  counts.create === 0 &&
                  !updateSeriesMetadata)
              }
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {applying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Apply Jiten Mapping
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
