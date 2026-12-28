import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Info,
  Layers,
  Loader2,
  Plus,
  Search,
  Unlink,
  X,
} from "lucide-react";
import {
  detectBookshelfGrouping,
  extractSeriesStem,
} from "../reader/epub/bookshelfGrouping";
import { initServices } from "../services";
import type {
  AppServices,
  Series,
  SeriesSummary,
  WorkSummary,
} from "../services/types";
import { CoverImage } from "./CoverImage";

export interface SeriesLinkCandidate {
  workUid: string;
  title: string;
  variant?: string;
  coverBlobSha256?: string | null;
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface SeriesLinkModalProps {
  services?: AppServices;
  open: boolean;
  candidates: SeriesLinkCandidate[];
  initialSeriesUid?: string | null;
  lockedSeriesUid?: string | null;
  lockedSeriesTitle?: string;
  availableWorks?: WorkSummary[];
  onClose: () => void;
  onSaved: (series: Series) => void | Promise<void>;
}

interface EditableMemberRow {
  workUid: string;
  title: string;
  variant: string;
  coverBlobSha256: string | null;
  orderInput: string;
  labelInput: string;
}

function parseNumericOrder(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildInitialRows(candidates: SeriesLinkCandidate[]): {
  suggestedTitle: string;
  rows: EditableMemberRow[];
  defaultCoverSha: string | null;
} {
  if (candidates.length === 0) {
    return { suggestedTitle: "", rows: [], defaultCoverSha: null };
  }

  const grouping = detectBookshelfGrouping(
    candidates.map((c) => ({
      title: c.title,
      suggestedWorkTitle: c.title,
      suggestedNumberLabel: c.seriesLabel?.trim() ?? "",
      matchedWorkUid: null,
    })),
  );

  const suggestedTitle =
    grouping.suggestedBookshelfName.trim() ||
    extractSeriesStem(candidates[0].title).stem ||
    candidates[0].title.trim();

  const rows: EditableMemberRow[] = candidates.map((c, idx) => {
    const stem = extractSeriesStem(c.title);
    const inferredLabel =
      c.seriesLabel?.trim() ||
      (stem.volumeLabel
        ? /^\d+(\.\d+)?$/.test(stem.volumeLabel)
          ? `Vol. ${stem.volumeLabel}`
          : stem.volumeLabel
        : grouping.volumeLabels[idx]
          ? /^\d+(\.\d+)?$/.test(grouping.volumeLabels[idx])
            ? `Vol. ${grouping.volumeLabels[idx]}`
            : grouping.volumeLabels[idx]
          : `Vol. ${idx + 1}`);
    const inferredOrder =
      c.seriesOrder ??
      parseNumericOrder(stem.volumeLabel) ??
      parseNumericOrder(grouping.volumeLabels[idx]) ??
      idx + 1;

    return {
      workUid: c.workUid,
      title: c.title,
      variant: c.variant ?? "",
      coverBlobSha256: c.coverBlobSha256 ?? null,
      orderInput: String(inferredOrder),
      labelInput: inferredLabel,
    };
  });

  // Sort initial rows by inferred numeric order so volumes appear 1..N
  rows.sort((a, b) => {
    const na = parseNumericOrder(a.orderInput);
    const nb = parseNumericOrder(b.orderInput);
    if (na !== null && nb !== null && na !== nb) return na - nb;
    if (na !== null && nb === null) return -1;
    if (na === null && nb !== null) return 1;
    return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
  });

  const defaultCoverSha =
    rows.find((r) => Boolean(r.coverBlobSha256))?.coverBlobSha256 ?? null;

  return { suggestedTitle, rows, defaultCoverSha };
}

export function SeriesLinkModal({
  services,
  open,
  candidates,
  initialSeriesUid = null,
  lockedSeriesUid = null,
  lockedSeriesTitle,
  availableWorks,
  onClose,
  onSaved,
}: SeriesLinkModalProps) {
  const resolvedServices = useMemo(() => services ?? initServices(), [services]);
  const isLockedSeriesMode = Boolean(lockedSeriesUid);
  const [seriesList, setSeriesList] = useState<SeriesSummary[]>([]);
  const [loadingSeries, setLoadingSeries] = useState(false);

  const [tab, setTab] = useState<"new" | "existing">("new");
  const [newTitle, setNewTitle] = useState("");
  const [newVariant, setNewVariant] = useState("");
  const [selectedCoverSha, setSelectedCoverSha] = useState<string | null>(null);
  const [selectedSeriesUid, setSelectedSeriesUid] = useState<string>("");
  const [seriesSearch, setSeriesSearch] = useState("");
  const [addWorkSearch, setAddWorkSearch] = useState("");
  const [initialMemberUids, setInitialMemberUids] = useState<string[]>([]);
  const [rows, setRows] = useState<EditableMemberRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(null);
    setSeriesSearch("");
    setAddWorkSearch("");

    const init = buildInitialRows(candidates);
    setRows(init.rows);
    setInitialMemberUids(candidates.map((c) => c.workUid));
    setNewTitle(init.suggestedTitle);
    setNewVariant("");
    setSelectedCoverSha(init.defaultCoverSha);

    if (lockedSeriesUid) {
      setTab("existing");
      setSelectedSeriesUid(lockedSeriesUid);
      setLoadingSeries(false);
      return () => {
        active = false;
      };
    }

    const candidateSeriesUid =
      initialSeriesUid ??
      candidates.find((c) => Boolean(c.seriesUid))?.seriesUid ??
      null;

    if (candidateSeriesUid) {
      setTab("existing");
      setSelectedSeriesUid(candidateSeriesUid);
    } else {
      setTab("new");
      setSelectedSeriesUid("");
    }

    setLoadingSeries(true);
    void resolvedServices
      .listSeries()
      .then((list) => {
        if (!active) return;
        setSeriesList(list);
        if (!candidateSeriesUid && list.length > 0) {
          const normalizedStem = init.suggestedTitle.trim().toLowerCase();
          const exact = list.find(
            (s) => s.title.trim().toLowerCase() === normalizedStem,
          );
          if (exact) {
            setSelectedSeriesUid(exact.uid);
          }
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoadingSeries(false);
      });

    return () => {
      active = false;
    };
  }, [open, candidates, initialSeriesUid, lockedSeriesUid, resolvedServices]);

  const filteredSeries = useMemo(() => {
    const q = seriesSearch.trim().toLowerCase();
    if (!q) return seriesList;
    return seriesList.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.variant.toLowerCase().includes(q),
    );
  }, [seriesList, seriesSearch]);

  const coverChoices = useMemo(() => {
    const seen = new Set<string>();
    const choices: Array<{ sha: string; title: string }> = [];
    for (const r of rows) {
      if (r.coverBlobSha256 && !seen.has(r.coverBlobSha256)) {
        seen.add(r.coverBlobSha256);
        choices.push({ sha: r.coverBlobSha256, title: r.title });
      }
    }
    return choices;
  }, [rows]);

  const removedWorkUids = useMemo(() => {
    const currentSet = new Set(rows.map((r) => r.workUid));
    return initialMemberUids.filter((uid) => !currentSet.has(uid));
  }, [initialMemberUids, rows]);

  const addableWorks = useMemo(() => {
    if (!lockedSeriesUid || !availableWorks) return [];
    const currentUids = new Set(rows.map((r) => r.workUid));
    const q = addWorkSearch.trim().toLowerCase();
    const seriesStem = (lockedSeriesTitle ?? "").trim().toLowerCase();

    return availableWorks
      .filter((w) => {
        if (currentUids.has(w.uid)) return false;
        if (w.seriesUid && w.seriesUid !== lockedSeriesUid) return false;
        if (!q) return true;
        const haystack = [w.title, w.variant, w.category, w.subcategory]
          .join(" ")
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => {
        const aStemMatch =
          seriesStem && a.title.toLowerCase().includes(seriesStem) ? 0 : 1;
        const bStemMatch =
          seriesStem && b.title.toLowerCase().includes(seriesStem) ? 0 : 1;
        if (aStemMatch !== bStemMatch) return aStemMatch - bStemMatch;
        return a.title.localeCompare(b.title, undefined, {
          sensitivity: "base",
          numeric: true,
        });
      });
  }, [addWorkSearch, availableWorks, lockedSeriesTitle, lockedSeriesUid, rows]);

  if (!open) return null;

  const moveRow = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    setRows((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      // Re-index sequential numeric orders when moving rows
      return next.map((row, idx) => ({
        ...row,
        orderInput: String(idx + 1),
      }));
    });
  };

  const updateRow = (
    workUid: string,
    patch: Partial<Pick<EditableMemberRow, "orderInput" | "labelInput">>,
  ) => {
    setRows((prev) =>
      prev.map((r) => (r.workUid === workUid ? { ...r, ...patch } : r)),
    );
  };

  const handleRemoveRow = (workUid: string) => {
    setRows((prev) => prev.filter((r) => r.workUid !== workUid));
  };

  const handleAddAvailableWork = (work: WorkSummary) => {
    setRows((prev) => {
      if (prev.some((r) => r.workUid === work.uid)) return prev;
      const stem = extractSeriesStem(work.title);
      const parsedVol = parseNumericOrder(stem.volumeLabel);
      const maxExistingOrder = prev.reduce((max, r) => {
        const n = parseNumericOrder(r.orderInput);
        return n !== null && n > max ? n : max;
      }, 0);
      const nextOrder =
        work.seriesOrder ??
        (parsedVol !== null &&
        !prev.some((r) => parseNumericOrder(r.orderInput) === parsedVol)
          ? parsedVol
          : Math.floor(maxExistingOrder) + 1);
      const nextLabel =
        work.seriesLabel?.trim() ||
        (stem.volumeLabel
          ? /^\d+(\.\d+)?$/.test(stem.volumeLabel)
            ? `Vol. ${stem.volumeLabel}`
            : stem.volumeLabel
          : `Vol. ${nextOrder}`);
      const next = [
        ...prev,
        {
          workUid: work.uid,
          title: work.title,
          variant: work.variant,
          coverBlobSha256: work.coverBlobSha256,
          orderInput: String(nextOrder),
          labelInput: nextLabel,
        },
      ];
      return next;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isLockedSeriesMode && lockedSeriesUid) {
      if (rows.length === 0 && removedWorkUids.length === 0) {
        setError("Add at least one book to link to this series.");
        return;
      }
      setSaving(true);
      setError(null);
      try {
        if (removedWorkUids.length > 0) {
          await resolvedServices.unlinkWorksFromSeries({
            workUids: removedWorkUids,
          });
        }
        const members = rows.map((row) => ({
          workUid: row.workUid,
          seriesOrder: parseNumericOrder(row.orderInput),
          seriesLabel: row.labelInput.trim(),
        }));
        const saved =
          members.length > 0
            ? await resolvedServices.assignWorksToSeries({
                seriesUid: lockedSeriesUid,
                members,
              })
            : await resolvedServices.getSeries(lockedSeriesUid);
        await onSaved(saved);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
      return;
    }

    if (rows.length === 0) {
      setError("Select at least one work to link.");
      return;
    }
    if (tab === "new" && !newTitle.trim()) {
      setError("Series title is required.");
      return;
    }
    if (tab === "existing" && !selectedSeriesUid) {
      setError("Choose an existing series.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const members = rows.map((row) => ({
        workUid: row.workUid,
        seriesOrder: parseNumericOrder(row.orderInput),
        seriesLabel: row.labelInput.trim(),
      }));

      const saved = await resolvedServices.assignWorksToSeries(
        tab === "existing"
          ? {
              seriesUid: selectedSeriesUid,
              members,
            }
          : {
              newSeriesTitle: newTitle.trim(),
              newSeriesVariant: newVariant.trim() || null,
              newSeriesCoverBlobSha256: selectedCoverSha,
              members,
            },
      );
      await onSaved(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const canSubmit = isLockedSeriesMode
    ? !saving && (rows.length > 0 || removedWorkUids.length > 0)
    : !saving && rows.length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isLockedSeriesMode ? "Add / Reorder Books" : "Assign to Series"}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Layers className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                {isLockedSeriesMode ? "Add / Reorder Books" : "Assign to Series"}
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                {isLockedSeriesMode
                  ? `${lockedSeriesTitle ? `${lockedSeriesTitle} · ` : ""}${rows.length} ${rows.length === 1 ? "book" : "books"} in series`
                  : `Link ${rows.length} ${rows.length === 1 ? "entry" : "entries"} under a shared series`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close series modal"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--m3-primary)]/30 bg-[var(--m3-primary-container)]/35 px-3.5 py-2.5 text-xs text-[var(--m3-on-surface)]">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--m3-primary)]" />
              <span>
                Non-destructive: each entry keeps its own Media card, cover, sessions, speed, and vocabulary stats.
              </span>
            </div>

            {error && (
              <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3.5 py-2 text-xs text-[var(--danger)]">
                {error}
              </div>
            )}

            {!isLockedSeriesMode && (
              <>
                {/* Mode switcher */}
                <div className="m3-connected-group w-full text-xs" role="tablist" aria-label="Series target mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "new"}
                    data-active={tab === "new"}
                    onClick={() => setTab("new")}
                    className="m3-connected-btn flex-1 py-2 font-semibold cursor-pointer"
                  >
                    New Series
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "existing"}
                    data-active={tab === "existing"}
                    onClick={() => setTab("existing")}
                    className="m3-connected-btn flex-1 py-2 font-semibold cursor-pointer"
                  >
                    Existing Series ({seriesList.length})
                  </button>
                </div>

                {tab === "new" ? (
                  <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <label className="block sm:col-span-2">
                        <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                          Series Title *
                        </span>
                        <input
                          type="text"
                          value={newTitle}
                          onChange={(e) => setNewTitle(e.target.value)}
                          placeholder="e.g. 本好きの下剋上"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                          Variant (optional)
                        </span>
                        <input
                          type="text"
                          value={newVariant}
                          onChange={(e) => setNewVariant(e.target.value)}
                          placeholder="e.g. LN, Manga"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </label>
                    </div>

                    {coverChoices.length > 0 && (
                      <div>
                        <span className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
                          Series Cover
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          {coverChoices.map((choice) => {
                            const active = selectedCoverSha === choice.sha;
                            return (
                              <button
                                key={choice.sha}
                                type="button"
                                onClick={() => setSelectedCoverSha(choice.sha)}
                                title={choice.title}
                                className={`overflow-hidden rounded-lg p-0.5 transition cursor-pointer ${
                                  active
                                    ? "ring-2 ring-[var(--m3-primary)]"
                                    : "opacity-70 hover:opacity-100"
                                }`}
                              >
                                <CoverImage
                                  services={resolvedServices}
                                  sha256={choice.sha}
                                  title={choice.title}
                                  className="h-14 w-10 rounded-md"
                                />
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => setSelectedCoverSha(null)}
                            className={`rounded-lg border px-2.5 py-1.5 text-xs cursor-pointer ${
                              selectedCoverSha === null
                                ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                                : "border-[var(--border-subtle)] bg-[var(--surface-2)] text-[var(--text-secondary)]"
                            }`}
                          >
                            No Cover
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        type="search"
                        value={seriesSearch}
                        onChange={(e) => setSeriesSearch(e.target.value)}
                        placeholder="Search existing series..."
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>

                    {loadingSeries ? (
                      <div className="flex items-center justify-center gap-2 py-6 text-xs text-[var(--text-muted)]">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Loading series...
                      </div>
                    ) : filteredSeries.length === 0 ? (
                      <div className="py-5 text-center text-xs text-[var(--text-muted)]">
                        {seriesList.length === 0
                          ? "No series exist yet. Switch to New Series to create one."
                          : "No series match your search."}
                      </div>
                    ) : (
                      <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                        {filteredSeries.map((s) => {
                          const active = selectedSeriesUid === s.uid;
                          return (
                            <button
                              key={s.uid}
                              type="button"
                              onClick={() => setSelectedSeriesUid(s.uid)}
                              className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition cursor-pointer ${
                                active
                                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/50"
                                  : "border-[var(--border-subtle)] bg-[var(--surface-2)] hover:bg-[var(--surface-hover)]"
                              }`}
                            >
                              <CoverImage
                                services={resolvedServices}
                                sha256={s.coverBlobSha256}
                                title={s.title}
                                className="h-10 w-7 shrink-0 rounded-md"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                  {s.title}
                                  {s.variant ? ` (${s.variant})` : ""}
                                </div>
                                <div className="text-[11px] text-[var(--text-muted)]">
                                  {s.completedWorkCount}/{s.workCount} books complete
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Member list */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  Member Entries ({rows.length})
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Set numeric Order (e.g. 1, 1.5, 2) and Label (e.g. Vol. 1, 外伝)
                </span>
              </div>

              {rows.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--surface-1)] px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                  No books linked in this series yet. Pick books below to add them.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {rows.map((row, idx) => (
                    <div
                      key={row.workUid}
                      className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2"
                    >
                      <CoverImage
                        services={resolvedServices}
                        sha256={row.coverBlobSha256}
                        title={row.title}
                        className="h-10 w-7 shrink-0 rounded-md"
                      />
                      <div className="min-w-[140px] flex-1">
                        <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {row.title}
                        </div>
                        {row.variant && (
                          <div className="truncate text-[10px] text-[var(--text-muted)]">
                            {row.variant}
                          </div>
                        )}
                      </div>
                      <label className="flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                        <span>Order</span>
                        <input
                          type="number"
                          step="any"
                          aria-label={`Order for ${row.title}`}
                          value={row.orderInput}
                          onChange={(e) =>
                            updateRow(row.workUid, { orderInput: e.target.value })
                          }
                          className="w-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text-primary)]"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                        <span>Label</span>
                        <input
                          type="text"
                          aria-label={`Label for ${row.title}`}
                          value={row.labelInput}
                          onChange={(e) =>
                            updateRow(row.workUid, { labelInput: e.target.value })
                          }
                          placeholder="Vol. 1"
                          className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text-primary)]"
                        />
                      </label>
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveRow(idx, -1)}
                          aria-label={`Move ${row.title} up`}
                          className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-35 cursor-pointer"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === rows.length - 1}
                          onClick={() => moveRow(idx, 1)}
                          aria-label={`Move ${row.title} down`}
                          className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-35 cursor-pointer"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        {isLockedSeriesMode && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRow(row.workUid)}
                            aria-label={`Remove ${row.title} from series`}
                            title="Unlink from series"
                            className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--danger)]/15 hover:text-[var(--danger)] cursor-pointer"
                          >
                            <Unlink className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {isLockedSeriesMode && availableWorks && (
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Add Books from Library ({addableWorks.length})
                  </span>
                </div>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="search"
                    aria-label="Search unlinked library works"
                    value={addWorkSearch}
                    onChange={(e) => setAddWorkSearch(e.target.value)}
                    placeholder="Search unlinked books to add..."
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                {addableWorks.length === 0 ? (
                  <div className="py-4 text-center text-xs text-[var(--text-muted)]">
                    {addWorkSearch.trim()
                      ? "No unlinked works match your search."
                      : "No unlinked works available to add."}
                  </div>
                ) : (
                  <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                    {addableWorks.map((work) => (
                      <div
                        key={work.uid}
                        className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] px-3 py-2"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <CoverImage
                            services={resolvedServices}
                            sha256={work.coverBlobSha256}
                            title={work.title}
                            className="h-9 w-6 shrink-0 rounded"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {work.title}
                              {work.variant ? ` (${work.variant})` : ""}
                            </div>
                            <div className="truncate text-[11px] text-[var(--text-muted)]">
                              {work.subcategory && work.subcategory !== "Unknown"
                                ? `${work.category} · ${work.subcategory}`
                                : work.category}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleAddAvailableWork(work)}
                          aria-label={`Add ${work.title} to series`}
                          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 py-1 text-xs font-semibold text-[var(--m3-on-primary-container)] hover:opacity-90 cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>Add</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-full bg-[var(--m3-surface-high)] px-4 py-2 text-xs font-medium text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-highest)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 py-2 text-xs font-semibold text-[var(--m3-on-primary)] hover:opacity-95 disabled:opacity-50 cursor-pointer"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isLockedSeriesMode
                ? "Save Series Books"
                : tab === "existing"
                  ? "Link to Series"
                  : "Create & Link Series"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
