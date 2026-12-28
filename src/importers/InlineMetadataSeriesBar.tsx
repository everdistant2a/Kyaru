import {
  CheckCircle2,
  ExternalLink,
  Library,
  Link2,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppServices, MediaCategory } from "../services/types";
import { fetchPreviewCoverCached } from "./coverCache";
import {
  detectProviderFromUrl,
  getProvider,
  rankSearchableProvidersForCategory,
  searchRecommendedProviders,
  type ImporterSearchHit,
  type ProposedMetadata,
  type ProviderId,
} from "./index";
import {
  findSeriesMemorySource,
  pickHighConfidenceHit,
  type SeriesLike,
} from "./mediaImportEnricher";

export interface InlineMetadataSelection {
  proposed: ProposedMetadata | null;
  fromSeriesMemory: boolean;
  optedOut: boolean;
}

export interface InlineMetadataSeriesBarProps {
  services: AppServices;
  /** Cleaned title / stem used for automatic provider search. */
  query: string;
  /** Media category used to rank recommended providers. */
  category: MediaCategory;
  /** Media subcategory (e.g. "Light Novel", "Manga", "Anime"). */
  subcategory?: string;
  /**
   * When importing into an existing `Series`, pass it here so Series Memory
   * automatically loads its linked Jiten/AniList source without searching.
   */
  existingSeries?: SeriesLike | null;
  /** Optional explicit AniList ID hint (e.g. from Mokuro Catalog). */
  hintAnilistId?: number | null;
  /** Called whenever the resolved metadata selection changes. */
  onChange: (selection: InlineMetadataSelection) => void;
  /** Compact visual variant for tighter cards (e.g. per-show rows in VideoImportModal). */
  compact?: boolean;
  /** Optional label prefix shown on the bar. */
  label?: string;
}

/**
 * Compact embeddable metadata auto-matcher for media import modals
 * (`EpubImportModal`, `VideoImportModal`, `TorrentImportPanel`, `MediaServerImportPanel`).
 *
 * - When `existingSeries` has a saved `Source (Jiten)` / `Source (AniList)` URL,
 *   automatically loads it via **Series Memory** with zero manual search.
 * - Otherwise auto-searches the top category-ranked providers and pre-selects
 *   a high-confidence hit (with 1-click `Change / Paste URL` or `None` opt-out).
 */
export function InlineMetadataSeriesBar({
  services,
  query,
  category,
  subcategory,
  existingSeries,
  hintAnilistId,
  onChange,
  compact = false,
  label,
}: InlineMetadataSeriesBarProps) {
  const [status, setStatus] = useState<
    "idle" | "searching" | "loading_details" | "matched" | "no_match" | "error"
  >("idle");
  const [proposed, setProposed] = useState<ProposedMetadata | null>(null);
  const [fromSeriesMemory, setFromSeriesMemory] = useState(false);
  const [optedOut, setOptedOut] = useState(false);
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Inline "Change / Paste URL" picker state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchInput, setSearchInput] = useState(query);
  const [activeProvider, setActiveProvider] = useState<ProviderId | "auto">("auto");
  const [hits, setHits] = useState<ImporterSearchHit[]>([]);
  const [pickerSearching, setPickerSearching] = useState(false);

  const requestSeqRef = useRef(0);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const rankedProviders = rankSearchableProvidersForCategory(category, subcategory);

  // Keep parent informed whenever selection changes
  useEffect(() => {
    onChangeRef.current({
      proposed: optedOut ? null : proposed,
      fromSeriesMemory: optedOut ? false : fromSeriesMemory,
      optedOut,
    });
  }, [proposed, fromSeriesMemory, optedOut]);

  // Load cached cover preview whenever proposed coverUrl changes
  useEffect(() => {
    let cancelled = false;
    if (!proposed?.coverUrl || optedOut) {
      setCoverPreviewUrl(null);
      return;
    }
    void fetchPreviewCoverCached(
      services,
      proposed.coverUrl,
      proposed.coverHeaders,
    )
      .then((dataUrl) => {
        if (!cancelled) setCoverPreviewUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setCoverPreviewUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [proposed?.coverUrl, proposed?.coverHeaders, optedOut, services]);

  const loadDetailsFromHit = useCallback(
    async (
      providerId: ProviderId,
      idOrUrl: string,
      isMemory: boolean,
      seq: number,
    ) => {
      setStatus("loading_details");
      setErrorMsg(null);
      try {
        const provider = getProvider(providerId);
        const details = await provider.fetchDetails(
          idOrUrl,
          services.fetchExternalText,
        );
        if (requestSeqRef.current !== seq) return;
        setProposed(details);
        setFromSeriesMemory(isMemory);
        setOptedOut(false);
        setStatus("matched");
        setPickerOpen(false);
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setStatus("error");
      }
    },
    [services.fetchExternalText],
  );

  // Automatic resolution on mount / query / existingSeries change
  useEffect(() => {
    const trimmed = query.trim();
    setSearchInput(trimmed);

    const memory = findSeriesMemorySource(existingSeries);
    if (memory) {
      const seq = ++requestSeqRef.current;
      void loadDetailsFromHit(memory.provider.id, memory.url, true, seq);
      return;
    }

    if (hintAnilistId && hintAnilistId > 0) {
      const seq = ++requestSeqRef.current;
      void loadDetailsFromHit("anilist", String(hintAnilistId), false, seq);
      return;
    }

    if (!trimmed) {
      setProposed(null);
      setFromSeriesMemory(false);
      setStatus("idle");
      return;
    }

    const seq = ++requestSeqRef.current;
    const timer = window.setTimeout(() => {
      setStatus("searching");
      setErrorMsg(null);
      void searchRecommendedProviders(trimmed, services.fetchExternalText, {
        category,
        subcategory,
        maxProviders: 2,
      })
        .then(async (res) => {
          if (requestSeqRef.current !== seq) return;
          setHits(res.hits);
          const autoHit = pickHighConfidenceHit(
            trimmed,
            res.hits,
            category,
            subcategory,
          );
          if (autoHit) {
            await loadDetailsFromHit(
              autoHit.provider,
              autoHit.externalId || autoHit.url,
              false,
              seq,
            );
          } else {
            setProposed(null);
            setFromSeriesMemory(false);
            setStatus("no_match");
          }
        })
        .catch((err) => {
          if (requestSeqRef.current !== seq) return;
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setStatus("error");
        });
    }, 280);

    return () => window.clearTimeout(timer);
  }, [
    query,
    category,
    subcategory,
    existingSeries,
    hintAnilistId,
    loadDetailsFromHit,
    services.fetchExternalText,
  ]);

  const handleManualSearchOrUrl = async () => {
    const trimmed = searchInput.trim();
    if (!trimmed) return;
    const seq = ++requestSeqRef.current;
    setErrorMsg(null);

    const detected = detectProviderFromUrl(trimmed);
    if (detected) {
      await loadDetailsFromHit(detected.id, trimmed, false, seq);
      return;
    }

    setPickerSearching(true);
    try {
      const res = await searchRecommendedProviders(
        trimmed,
        services.fetchExternalText,
        {
          category,
          subcategory,
          providerIds:
            activeProvider === "auto" ? undefined : [activeProvider],
          maxProviders: activeProvider === "auto" ? 3 : 1,
        },
      );
      if (requestSeqRef.current !== seq) return;
      setHits(res.hits);
      if (res.hits.length === 0 && res.errors.length > 0) {
        setErrorMsg(res.errors[0].message);
      }
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestSeqRef.current === seq) {
        setPickerSearching(false);
      }
    }
  };

  const handleSelectHit = (hit: ImporterSearchHit) => {
    const seq = ++requestSeqRef.current;
    void loadDetailsFromHit(
      hit.provider,
      hit.externalId || hit.url,
      false,
      seq,
    );
  };

  const detectedUrlProvider = detectProviderFromUrl(searchInput);

  const summaryBadge = proposed
    ? proposed.provider === "jiten" && proposed.units.length > 0
      ? `${proposed.providerLabel} · ${proposed.units.length} vols`
      : proposed.unitCountTarget
        ? `${proposed.providerLabel} · ${proposed.unitCountTarget} ${category === "Watching" ? "eps" : "units"}`
        : proposed.providerLabel
    : null;

  return (
    <div
      className={`rounded-xl border border-(--color-border-subtle) bg-(--color-surface-card) ${
        compact ? "p-2.5" : "p-3"
      }`}
      data-testid="inline-metadata-series-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {coverPreviewUrl && !optedOut ? (
            <img
              src={coverPreviewUrl}
              alt=""
              className={`${
                compact ? "h-9 w-7" : "h-11 w-8"
              } shrink-0 rounded-md object-cover border border-(--color-border-subtle)`}
            />
          ) : (
            <div
              className={`${
                compact ? "h-9 w-7" : "h-11 w-8"
              } flex shrink-0 items-center justify-center rounded-md bg-(--color-surface-elevated) text-(--color-text-muted)`}
            >
              {status === "searching" || status === "loading_details" ? (
                <Loader2 className="h-4 w-4 animate-spin text-(--color-accent)" />
              ) : fromSeriesMemory ? (
                <Library className="h-4 w-4 text-(--color-accent)" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {label && (
                <span className="text-[11px] font-semibold uppercase tracking-wide text-(--color-text-muted)">
                  {label}
                </span>
              )}
              {optedOut ? (
                <span className="text-xs text-(--color-text-muted)">
                  Metadata linking skipped
                </span>
              ) : status === "searching" || status === "loading_details" ? (
                <span className="text-xs text-(--color-text-secondary)">
                  {existingSeries && findSeriesMemorySource(existingSeries)
                    ? `Loading Series Memory (${existingSeries.title})…`
                    : `Matching metadata for “${query.trim()}”…`}
                </span>
              ) : proposed ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  <span className="truncate text-xs font-semibold text-(--color-text-primary)">
                    {proposed.title || query}
                  </span>
                  {fromSeriesMemory && (
                    <span className="rounded-full bg-(--color-accent)/15 px-2 py-0.5 text-[10px] font-semibold text-(--color-accent)">
                      Series Memory
                    </span>
                  )}
                  {summaryBadge && (
                    <span className="rounded-full bg-(--color-surface-elevated) px-2 py-0.5 text-[10px] font-medium text-(--color-text-secondary)">
                      {summaryBadge}
                    </span>
                  )}
                </>
              ) : status === "error" ? (
                <span className="truncate text-xs text-amber-500">
                  Metadata lookup unavailable{errorMsg ? `: ${errorMsg}` : ""}
                </span>
              ) : (
                <span className="text-xs text-(--color-text-muted)">
                  No high-confidence metadata match found
                </span>
              )}
            </div>

            {!optedOut && proposed && (
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-(--color-text-muted)">
                {proposed.tags.length > 0 && (
                  <span>
                    {proposed.tags
                      .slice(0, 3)
                      .map((t) => t.name)
                      .join(" · ")}
                  </span>
                )}
                {proposed.extraData["Jiten Difficulty"] && (
                  <span>Difficulty {proposed.extraData["Jiten Difficulty"]}</span>
                )}
                {proposed.sourceUrl && (
                  <a
                    href={proposed.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-(--color-accent) hover:underline"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Source
                    <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setOptedOut(false);
              setPickerOpen((prev) => !prev);
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-(--color-border-subtle) bg-(--color-surface-elevated) px-2.5 py-1 text-xs font-medium text-(--color-text-secondary) transition hover:border-(--color-accent)/50 hover:text-(--color-text-primary)"
          >
            <Link2 className="h-3.5 w-3.5" />
            {proposed && !optedOut ? "Change / Paste URL" : "Search / Paste URL"}
          </button>

          {proposed && !optedOut && (
            <button
              type="button"
              onClick={() => {
                setOptedOut(true);
                setPickerOpen(false);
              }}
              title="Skip metadata linking"
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-(--color-text-muted) transition hover:bg-(--color-surface-elevated) hover:text-(--color-text-primary)"
            >
              <X className="h-3.5 w-3.5" />
              None
            </button>
          )}
        </div>
      </div>

      {pickerOpen && (
        <div className="mt-2.5 space-y-2 border-t border-(--color-border-subtle) pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveProvider("auto")}
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                activeProvider === "auto"
                  ? "bg-(--color-accent) text-(--color-on-accent)"
                  : "bg-(--color-surface-elevated) text-(--color-text-secondary) hover:text-(--color-text-primary)"
              }`}
            >
              Auto
            </button>
            {rankedProviders.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setActiveProvider(p.id)}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                  activeProvider === p.id
                    ? "bg-(--color-accent) text-(--color-on-accent)"
                    : "bg-(--color-surface-elevated) text-(--color-text-secondary) hover:text-(--color-text-primary)"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-(--color-text-muted)" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleManualSearchOrUrl();
                  }
                }}
                placeholder="Search title or paste Jiten / AniList / Bookmeter / IMDb URL…"
                className="w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-base) py-1.5 pl-8 pr-3 text-xs text-(--color-text-primary) placeholder:text-(--color-text-muted) focus:border-(--color-accent) focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void handleManualSearchOrUrl()}
              disabled={pickerSearching || !searchInput.trim()}
              className="inline-flex items-center gap-1 rounded-lg bg-(--color-accent) px-3 py-1.5 text-xs font-semibold text-(--color-on-accent) transition disabled:opacity-50"
            >
              {pickerSearching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : detectedUrlProvider ? (
                `Fetch ${detectedUrlProvider.label}`
              ) : (
                "Search"
              )}
            </button>
          </div>

          {errorMsg && (
            <p className="text-[11px] text-amber-500">{errorMsg}</p>
          )}

          {hits.length > 0 && (
            <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
              {hits.slice(0, 8).map((hit) => {
                const provider = getProvider(hit.provider);
                return (
                  <button
                    key={`${hit.provider}:${hit.externalId || hit.url}`}
                    type="button"
                    onClick={() => handleSelectHit(hit)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-(--color-border-subtle) bg-(--color-surface-base) px-2.5 py-1.5 text-left transition hover:border-(--color-accent)/60 hover:bg-(--color-surface-elevated)"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-(--color-text-primary)">
                        {hit.title}
                      </div>
                      {hit.subtitle && (
                        <div className="truncate text-[11px] text-(--color-text-muted)">
                          {hit.subtitle}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 rounded-full bg-(--color-surface-elevated) px-2 py-0.5 text-[10px] font-medium text-(--color-text-secondary)">
                      {provider.label}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
