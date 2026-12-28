import { getExtraDataEntry } from "../library/extraData";
import { extractSeriesStem } from "../reader/epub/bookshelfGrouping";
import type {
  AppServices,
  MediaCategory,
  Series,
  WorkDetail,
} from "../services/types";
import { commitCachedCover } from "./coverCache";
import {
  buildApplyImportInput,
  computeMetadataDiff,
  selectionForPreset,
} from "./diffEngine";
import {
  findRefreshableSource,
  getProvider,
  type ImporterSearchHit,
  type MetadataProvider,
  type ProposedMetadata,
} from "./index";
import {
  findBestJitenUnitForWork,
  projectJitenUnitAsVolumeMetadata,
} from "./jitenVolumeMatcher";
import { extractAniListId } from "./providers/anilist";

export interface CleanedMediaTitle {
  /** Cleaned display/search title with release/fansub tags removed. */
  cleanTitle: string;
  /** Series/franchise stem with trailing season or volume markers stripped. */
  seriesStem: string;
  /** Detected season number (e.g. 2 for `S02` / `Season 2` / `第2期`), if any. */
  seasonNumber: number | null;
  /** Human-readable season label (e.g. `Season 2`, `OVA`, `Movie`), if any. */
  seasonLabel: string | null;
  /** Detected volume label (e.g. `1`, `4.5`, `上`), if any. */
  volumeLabel: string | null;
  /** Numeric volume order if volumeLabel is numeric. */
  volumeOrder: number | null;
}

const RELEASE_BRACKET_RE = /\[[^\]]*\]/g;
const RELEASE_PAREN_NOISE_RE =
  /\((?:[^)]*(?:1080p|720p|480p|2160p|4k|bdrip|webrip|web-dl|bluray|blu-ray|hevc|x264|x265|h\.?264|h\.?265|av1|10bit|aac|flac|opus|dual[\s._-]?audio|multi[\s._-]?sub|raws?|batch|jpn|eng|sub|dub)[^)]*)\)/gi;
const RELEASE_TOKEN_NOISE_RE =
  /\b(?:1080p|720p|480p|2160p|4k|bdrip|webrip|web-dl|bluray|blu-ray|hevc|x264|x265|h\.?264|h\.?265|av1|10bit|8bit|aac|flac|opus|dual[\s._-]?audio|multi[\s._-]?sub|uncensored|repack|proper|v\d)\b/gi;

export function normalizeCompareKey(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /[\s\u3000\-–—−－:：〜~～・/／,、._!?！？「」『』()（）[\]【】〈〉《》]+/g,
      "",
    );
}

/**
 * Strips common anime/video fansub & codec release tags (`[SubsPlease]`, `(1080p)`,
 * `[HEVC]`, `x265`, etc.) and extracts season or volume markers to produce a
 * clean search query and franchise/series stem.
 */
export function cleanMediaReleaseTitle(rawInput: string): CleanedMediaTitle {
  let working = rawInput.trim();
  // Strip video/archive/ebook file extensions if passed a filename
  working = working.replace(
    /\.(?:mkv|mp4|webm|m4v|avi|mov|ts|m2ts|epub|cbz|cbr|zip|mokuro)$/i,
    "",
  );
  // Strip bracketed fansub/release groups & technical parentheticals
  working = working.replace(RELEASE_BRACKET_RE, " ");
  working = working.replace(RELEASE_PAREN_NOISE_RE, " ");
  working = working.replace(RELEASE_TOKEN_NOISE_RE, " ");
  // Replace underscores & isolated dots with spaces when Latin-heavy
  if (!/[\u3040-\u30ff\u4e00-\u9fff]/.test(working)) {
    working = working.replace(/[_]+/g, " ");
    working = working.replace(/\.(?=[A-Za-z0-9])/g, " ");
  } else {
    working = working.replace(/[_]+/g, " ");
  }
  working = working.replace(/\s+/g, " ").replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "");
  const cleanTitle = working || rawInput.trim();

  // Extract explicit season markers: S02, Season 2, 2nd Season, 第2期, 第2シーズン, Part 2
  let seasonNumber: number | null = null;
  let seasonLabel: string | null = null;
  let seriesStem = cleanTitle;

  const seasonPatterns: Array<{
    re: RegExp;
    labelFromMatch: (m: RegExpExecArray) => { num: number | null; label: string };
  }> = [
    {
      re: /^(.+?)[\s\u3000\-–—:]+(?:season|s)[\s._-]*0?(\d{1,2})(?:\b.*)?$/i,
      labelFromMatch: (m) => {
        const n = Number.parseInt(m[2], 10);
        return { num: n, label: `Season ${n}` };
      },
    },
    {
      re: /^(.+?)[\s\u3000\-–—:]+(\d{1,2})(?:st|nd|rd|th)\s+season(?:\b.*)?$/i,
      labelFromMatch: (m) => {
        const n = Number.parseInt(m[2], 10);
        return { num: n, label: `Season ${n}` };
      },
    },
    {
      re: /^(.+?)[\s\u3000\-–—:]*第\s*([0-9０-９]{1,2})\s*(?:期|シーズン)(?:.*)?$/u,
      labelFromMatch: (m) => {
        const ascii = m[2].replace(/[０-９]/g, (c) =>
          String.fromCharCode(c.charCodeAt(0) - 0xfee0),
        );
        const n = Number.parseInt(ascii, 10);
        return { num: n, label: `Season ${n}` };
      },
    },
    {
      re: /^(.+?)[\s\u3000\-–—:]+(ova|oad|movie|film|specials?|劇場版)(?:\b.*)?$/iu,
      labelFromMatch: (m) => {
        const raw = m[2].trim();
        const label =
          raw.toLowerCase() === "ova"
            ? "OVA"
            : raw.toLowerCase() === "oad"
              ? "OAD"
              : raw === "劇場版" || raw.toLowerCase() === "movie" || raw.toLowerCase() === "film"
                ? "Movie"
                : "Special";
        return { num: null, label };
      },
    },
  ];

  for (const { re, labelFromMatch } of seasonPatterns) {
    const match = re.exec(cleanTitle);
    if (match && match[1].trim()) {
      seriesStem = match[1].trim().replace(/[\s\-–—:：]+$/u, "");
      const parsed = labelFromMatch(match);
      seasonNumber = parsed.num;
      seasonLabel = parsed.label;
      break;
    }
  }

  // Also check volume markers via extractSeriesStem (for Reading imports)
  const stemResult = extractSeriesStem(seriesStem);
  const volumeLabel = seasonLabel ? null : stemResult.volumeLabel;
  if (!seasonLabel && stemResult.volumeLabel && stemResult.stem) {
    seriesStem = stemResult.stem;
  }
  const parsedVol =
    volumeLabel !== null && /^\d+(?:\.\d+)?$/.test(volumeLabel)
      ? Number(volumeLabel)
      : null;

  return {
    cleanTitle,
    seriesStem: seriesStem || cleanTitle,
    seasonNumber,
    seasonLabel,
    volumeLabel,
    volumeOrder: parsedVol !== null && Number.isFinite(parsedVol) ? parsedVol : null,
  };
}

export type SeriesLike = Pick<
  Series,
  | "uid"
  | "title"
  | "variant"
  | "description"
  | "coverBlobSha256"
  | "unitCountTarget"
  | "extraData"
  | "updatedAt"
>;

/**
 * Finds an existing `Series` whose title matches the given stem (exact normalized
 * match or prefix/stem match).
 */
export function findMatchingSeriesByStem<T extends Pick<Series, "title">>(
  seriesList: T[],
  rawStem: string,
): T | null {
  const normStem = normalizeCompareKey(rawStem);
  if (!normStem) return null;

  // 1. Exact normalized match
  for (const s of seriesList) {
    if (normalizeCompareKey(s.title) === normStem) {
      return s;
    }
  }

  // 2. Match against extracted stem of existing series title
  for (const s of seriesList) {
    const existingStem = normalizeCompareKey(extractSeriesStem(s.title).stem);
    if (existingStem && existingStem === normStem) {
      return s;
    }
  }

  // 3. Containment match for non-trivial stems (e.g. series title has subtitle `～...～`)
  if (normStem.length >= 4) {
    for (const s of seriesList) {
      const normSeries = normalizeCompareKey(s.title);
      if (
        normSeries.length >= 4 &&
        (normSeries.startsWith(normStem) || normStem.startsWith(normSeries))
      ) {
        return s;
      }
    }
  }

  return null;
}

/**
 * Checks an existing `Series` for a saved metadata provider URL (`Source (Jiten)`,
 * `Source (AniList)`, etc.) to enable zero-search "Series Memory" on subsequent
 * volume or season imports.
 */
export function findSeriesMemorySource(
  series: Pick<Series, "extraData"> | null | undefined,
): { provider: MetadataProvider; url: string } | null {
  if (!series?.extraData) return null;
  // Prefer Jiten first (supports per-volume sub-deck alignment), then AniList, then any provider
  const jitenUrl = getExtraDataEntry(series.extraData, "Source (Jiten)")?.value?.trim();
  if (jitenUrl && /^https?:\/\//i.test(jitenUrl)) {
    return { provider: getProvider("jiten"), url: jitenUrl };
  }
  const anilistUrl = getExtraDataEntry(series.extraData, "Source (AniList)")?.value?.trim();
  if (anilistUrl && /^https?:\/\//i.test(anilistUrl)) {
    return { provider: getProvider("anilist"), url: anilistUrl };
  }
  return findRefreshableSource(series.extraData);
}

/**
 * Scores a search hit against the user's import query (0..1) so high-confidence
 * matches can be auto-selected in `<InlineMetadataSeriesBar />` without falsely
 * linking unrelated titles.
 */
export function scoreMetadataHitConfidence(
  query: string,
  hit: ImporterSearchHit,
  expectedCategory?: MediaCategory | null,
  expectedSubcategory?: string | null,
): number {
  const normQuery = normalizeCompareKey(query);
  const normTitle = normalizeCompareKey(hit.title);
  const normSub = normalizeCompareKey(hit.subtitle ?? "");
  if (!normQuery || !normTitle) return 0;

  let score = 0;
  if (normTitle === normQuery || normSub === normQuery) {
    score = 0.96;
  } else if (
    normTitle.startsWith(normQuery) ||
    normQuery.startsWith(normTitle) ||
    (normSub && (normSub.startsWith(normQuery) || normQuery.startsWith(normSub)))
  ) {
    const ratio =
      Math.min(normQuery.length, normTitle.length) /
      Math.max(normQuery.length, normTitle.length);
    score = 0.72 + ratio * 0.2;
  } else if (normTitle.includes(normQuery) || normQuery.includes(normTitle)) {
    score = 0.65;
  } else {
    // Character bigram overlap (works for both CJK and Latin titles)
    const bigrams = (s: string) => {
      const set = new Set<string>();
      for (let i = 0; i < s.length - 1; i += 1) {
        set.add(s.slice(i, i + 2));
      }
      return set;
    };
    const a = bigrams(normQuery);
    const b = bigrams(normTitle);
    if (a.size > 0 && b.size > 0) {
      let overlap = 0;
      for (const bg of a) {
        if (b.has(bg)) overlap += 1;
      }
      const dice = (2 * overlap) / (a.size + b.size);
      score = dice * 0.85;
    }
  }

  // Category / subcategory consistency boost or penalty
  if (expectedCategory && hit.category) {
    if (hit.category === expectedCategory) {
      score = Math.min(1, score + 0.05);
    } else {
      score *= 0.65;
    }
  }
  if (expectedSubcategory && hit.subcategory) {
    const exp = expectedSubcategory.toLowerCase();
    const got = hit.subcategory.toLowerCase();
    const bothManga = exp.includes("manga") && got.includes("manga");
    const bothNovel = exp.includes("novel") && got.includes("novel");
    const bothAnime = exp.includes("anime") && got.includes("anime");
    if (bothManga || bothNovel || bothAnime) {
      score = Math.min(1, score + 0.04);
    }
  }

  return Math.max(0, Math.min(1, score));
}

export const AUTO_SELECT_CONFIDENCE_THRESHOLD = 0.75;

/**
 * Picks the single best high-confidence hit for auto-selection, or `null` when
 * no hit meets `AUTO_SELECT_CONFIDENCE_THRESHOLD`.
 */
export function pickHighConfidenceHit(
  query: string,
  hits: ImporterSearchHit[],
  expectedCategory?: MediaCategory | null,
  expectedSubcategory?: string | null,
): ImporterSearchHit | null {
  let best: { hit: ImporterSearchHit; score: number } | null = null;
  for (const hit of hits) {
    const score = scoreMetadataHitConfidence(
      query,
      hit,
      expectedCategory,
      expectedSubcategory,
    );
    if (score >= AUTO_SELECT_CONFIDENCE_THRESHOLD && (!best || score > best.score)) {
      best = { hit, score };
    }
  }
  return best?.hit ?? null;
}

export interface ApplyMediaImportMetadataOptions {
  services: AppServices;
  proposed: ProposedMetadata;
  /** Optional `Series` to enrich with series-level metadata & `Source (<Provider>)`. */
  series?: SeriesLike | null;
  /** Imported `Work` UIDs to enrich non-destructively. */
  workUids: string[];
  /**
   * Whether to scaffold unimported units (e.g. Jiten child volumes) onto works.
   * Defaults to `false` (per D3) so file imports never create empty unimported cards.
   */
  scaffoldUnimportedUnits?: boolean;
  /**
   * Whether to overwrite an existing cover if the work already has one (e.g. from EPUB/CBZ).
   * Defaults to `false` so embedded covers are preserved while missing covers are filled.
   */
  overwriteCover?: boolean;
}

export interface ApplyMediaImportMetadataResult {
  seriesUpdated: boolean;
  enrichedWorkUids: string[];
  matchedJitenVolumeCount: number;
}

function withProviderExtraIds(proposed: ProposedMetadata): ProposedMetadata {
  if (proposed.provider !== "anilist") {
    return proposed;
  }
  const anilistId = extractAniListId(proposed.sourceUrl);
  if (!anilistId || getExtraDataEntry(proposed.extraData, "AniList ID")) {
    return proposed;
  }
  return {
    ...proposed,
    extraData: {
      ...proposed.extraData,
      "AniList ID": String(anilistId),
    },
  };
}

/**
 * Non-destructively enriches a `Series` and its newly imported `Work`s from a
 * resolved `ProposedMetadata` payload.
 *
 * - Updates `Series` (description, cover if missing, `unitCountTarget`, and
 *   `extraData["Source (<Provider>)"]` / `"AniList ID"`).
 * - For Jiten multi-volume decks, aligns each imported volume `Work` to its
 *   matching Jiten sub-deck via `findBestJitenUnitForWork` +
 *   `projectJitenUnitAsVolumeMetadata` so per-volume character counts,
 *   difficulty, and sub-deck URLs are populated automatically.
 * - Uses `fill_empty` diff presets so user-entered data, embedded covers, and
 *   `gsm_sync` keys are never clobbered.
 */
export async function applyMediaImportMetadata(
  opts: ApplyMediaImportMetadataOptions,
): Promise<ApplyMediaImportMetadataResult> {
  const {
    services,
    series,
    workUids,
    scaffoldUnimportedUnits = false,
    overwriteCover = false,
  } = opts;
  const proposed = withProviderExtraIds(opts.proposed);

  let seriesUpdated = false;
  let cachedSeriesCoverSha: string | null = null;

  // 1. Enrich Series (non-destructive)
  if (series) {
    try {
      const mergedExtra: Record<string, string> = { ...series.extraData };
      if (!getExtraDataEntry(mergedExtra, proposed.sourceKey)) {
        mergedExtra[proposed.sourceKey] = proposed.sourceUrl;
      }
      if (proposed.provider === "anilist") {
        const aid = extractAniListId(proposed.sourceUrl);
        if (aid && !getExtraDataEntry(mergedExtra, "AniList ID")) {
          mergedExtra["AniList ID"] = String(aid);
        }
      }

      let coverSha = series.coverBlobSha256;
      if ((!coverSha || overwriteCover) && proposed.coverUrl) {
        try {
          cachedSeriesCoverSha = await commitCachedCover(
            services,
            proposed.coverUrl,
            proposed.coverHeaders,
          );
          if (cachedSeriesCoverSha) {
            coverSha = cachedSeriesCoverSha;
          }
        } catch {
          // Best-effort cover download
        }
      }

      const nextDescription =
        series.description.trim() || !proposed.description
          ? series.description
          : proposed.description;
      const nextUnitTarget =
        series.unitCountTarget > 0
          ? series.unitCountTarget
          : proposed.units.length > 0
            ? proposed.units.length
            : (proposed.unitCountTarget ?? 0);

      await services.updateSeries({
        uid: series.uid,
        title: series.title,
        variant: series.variant,
        expectedUpdatedAt: series.updatedAt,
        description: nextDescription,
        coverBlobSha256: coverSha,
        unitCountTarget: nextUnitTarget,
        extraData: mergedExtra,
      });
      seriesUpdated = true;
    } catch {
      // Non-fatal: continue enriching individual works
    }
  }

  // 2. Enrich each imported Work non-destructively
  const enrichedWorkUids: string[] = [];
  let matchedJitenVolumeCount = 0;

  for (const workUid of workUids) {
    let detail: WorkDetail;
    try {
      detail = await services.getWorkDetail(workUid);
    } catch {
      continue;
    }

    let workProposed: ProposedMetadata = proposed;
    if (proposed.provider === "jiten" && proposed.units.length >= 2) {
      const match = findBestJitenUnitForWork(proposed, detail);
      if (match) {
        workProposed = projectJitenUnitAsVolumeMetadata(
          proposed,
          match.unit,
          series?.title ?? proposed.title,
        );
        matchedJitenVolumeCount += 1;
      } else {
        // Don't copy the entire series' total character count onto a single unmatched volume
        workProposed = {
          ...proposed,
          characterCountTarget: undefined,
          units: [],
        };
      }
    }

    const plan = computeMetadataDiff(detail, workProposed);
    const selection = selectionForPreset(plan, "fill_empty", {
      includeUnits: scaffoldUnimportedUnits,
    });

    // Never overwrite an already-present title on file-imported works
    if (detail.work.title.trim()) {
      selection.selectedScalars.delete("title");
    }
    // Preserve embedded cover unless overwriteCover was explicitly requested
    if (detail.work.coverBlobSha256 && !overwriteCover) {
      selection.selectedScalars.delete("cover");
    }

    let coverSha: string | null = null;
    if (selection.selectedScalars.has("cover") && workProposed.coverUrl) {
      if (
        cachedSeriesCoverSha &&
        workProposed.coverUrl === proposed.coverUrl
      ) {
        coverSha = cachedSeriesCoverSha;
      } else {
        try {
          coverSha = await commitCachedCover(
            services,
            workProposed.coverUrl,
            workProposed.coverHeaders,
          );
        } catch {
          coverSha = null;
        }
      }
      if (!coverSha) {
        selection.selectedScalars.delete("cover");
      }
    }

    const input = buildApplyImportInput(
      detail,
      workProposed,
      selection,
      coverSha,
    );
    try {
      await services.applyMetadataImport(input);
      enrichedWorkUids.push(workUid);
    } catch {
      // Non-fatal: preserve imported media even if metadata apply fails
    }
  }

  return {
    seriesUpdated,
    enrichedWorkUids,
    matchedJitenVolumeCount,
  };
}
