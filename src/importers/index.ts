import { anilistProvider } from "./providers/anilist";
import { backloggdProvider } from "./providers/backloggd";
import { bookmeterProvider } from "./providers/bookmeter";
import { bookwalkerProvider } from "./providers/bookwalker";
import { cmoaProvider } from "./providers/cmoa";
import { dmmProvider } from "./providers/dmm";
import { imdbProvider } from "./providers/imdb";
import { jitenProvider } from "./providers/jiten";
import { shonenjumpplusProvider } from "./providers/shonenjumpplus";
import { vndbProvider } from "./providers/vndb";
import type { MediaCategory } from "../services/types";
import type {
  FetchTextFn,
  ImporterSearchHit,
  MetadataProvider,
  ProviderId,
} from "./types";

export type {
  FetchTextFn,
  FieldProvenance,
  ImporterSearchHit,
  MetadataProvider,
  ProposedMetadata,
  ProposedUnit,
  ProviderId,
} from "./types";

export const METADATA_PROVIDERS: MetadataProvider[] = [
  jitenProvider,
  anilistProvider,
  vndbProvider,
  bookmeterProvider,
  bookwalkerProvider,
  cmoaProvider,
  shonenjumpplusProvider,
  imdbProvider,
  backloggdProvider,
  dmmProvider,
];

export const SEARCHABLE_PROVIDERS: MetadataProvider[] =
  METADATA_PROVIDERS.filter((p) => p.supportsSearch);

export const URL_ONLY_PROVIDERS: MetadataProvider[] = METADATA_PROVIDERS.filter(
  (p) => !p.supportsSearch,
);

export function getProvider(id: ProviderId): MetadataProvider {
  const found = METADATA_PROVIDERS.find((p) => p.id === id);
  if (!found) {
    throw new Error(`Unknown metadata provider: ${id}`);
  }
  return found;
}

export function detectProviderFromUrl(url: string): MetadataProvider | null {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  return METADATA_PROVIDERS.find((p) => p.matchesUrl(trimmed)) ?? null;
}

export function findRefreshableSource(
  extraData: Record<string, string>,
): { provider: MetadataProvider; url: string } | null {
  for (const provider of METADATA_PROVIDERS) {
    const target = provider.sourceKey.toLowerCase();
    for (const [k, v] of Object.entries(extraData)) {
      if (k.toLowerCase() === target && /^https?:\/\//i.test(v.trim())) {
        return { provider, url: v.trim() };
      }
    }
  }
  return null;
}

/**
 * Ranks searchable metadata providers by relevance to the given media category
 * and subcategory so "Auto" search queries the best sources first.
 */
export function rankSearchableProvidersForCategory(
  category?: MediaCategory | null,
  subcategory?: string | null,
): MetadataProvider[] {
  const sub = (subcategory ?? "").trim().toLowerCase();
  let preferredOrder: ProviderId[];

  if (sub.includes("manga") || sub.includes("comic") || sub.includes("doujin")) {
    preferredOrder = ["anilist", "bookmeter", "jiten", "vndb", "backloggd"];
  } else if (
    sub.includes("visual novel") ||
    sub === "vn" ||
    sub.includes("eroge")
  ) {
    preferredOrder = ["vndb", "jiten", "backloggd", "anilist", "bookmeter"];
  } else if (
    category === "Watching" ||
    sub.includes("anime") ||
    sub.includes("drama") ||
    sub.includes("movie") ||
    sub.includes("show")
  ) {
    preferredOrder = ["anilist", "jiten", "bookmeter", "vndb", "backloggd"];
  } else if (category === "Playing" || sub.includes("game")) {
    preferredOrder = ["backloggd", "vndb", "jiten", "anilist", "bookmeter"];
  } else if (
    category === "Reading" ||
    sub.includes("novel") ||
    sub.includes("book") ||
    sub.includes("web")
  ) {
    preferredOrder = ["jiten", "bookmeter", "anilist", "vndb", "backloggd"];
  } else {
    preferredOrder = ["jiten", "anilist", "bookmeter", "vndb", "backloggd"];
  }

  const seen = new Set<ProviderId>();
  const ranked: MetadataProvider[] = [];
  for (const id of preferredOrder) {
    const provider = SEARCHABLE_PROVIDERS.find((p) => p.id === id);
    if (provider && !seen.has(id)) {
      seen.add(id);
      ranked.push(provider);
    }
  }
  for (const provider of SEARCHABLE_PROVIDERS) {
    if (!seen.has(provider.id)) {
      seen.add(provider.id);
      ranked.push(provider);
    }
  }
  return ranked;
}

export interface RecommendedSearchResult {
  hits: ImporterSearchHit[];
  queriedProviders: ProviderId[];
  errors: Array<{ provider: ProviderId; message: string }>;
}

/**
 * Queries the top N category-ranked searchable providers in parallel using
 * `Promise.allSettled`, interleaving results by rank while isolating errors.
 */
export async function searchRecommendedProviders(
  query: string,
  fetchText: FetchTextFn,
  options?: {
    category?: MediaCategory | null;
    subcategory?: string | null;
    providerIds?: ProviderId[];
    maxProviders?: number;
  },
): Promise<RecommendedSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { hits: [], queriedProviders: [], errors: [] };
  }

  const maxProviders = Math.max(1, options?.maxProviders ?? 2);
  const providers: MetadataProvider[] = options?.providerIds?.length
    ? options.providerIds
        .map((id) => getProvider(id))
        .filter((p) => p.supportsSearch)
    : rankSearchableProvidersForCategory(
        options?.category,
        options?.subcategory,
      ).slice(0, maxProviders);

  const settled = await Promise.allSettled(
    providers.map(async (provider) => ({
      provider: provider.id,
      hits: await provider.search(trimmed, fetchText),
    })),
  );

  const buckets: ImporterSearchHit[][] = [];
  const errors: Array<{ provider: ProviderId; message: string }> = [];

  settled.forEach((res, idx) => {
    const provider = providers[idx];
    if (res.status === "fulfilled") {
      buckets.push(res.value.hits);
    } else {
      errors.push({
        provider: provider.id,
        message:
          res.reason instanceof Error
            ? res.reason.message
            : String(res.reason),
      });
    }
  });

  // Interleave hits across providers so the top hits from each source appear early
  const hits: ImporterSearchHit[] = [];
  const seenUrls = new Set<string>();
  const maxLen = buckets.reduce((acc, b) => Math.max(acc, b.length), 0);
  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of buckets) {
      const hit = bucket[i];
      if (!hit) continue;
      const dedupeKey = `${hit.provider}:${hit.externalId || hit.url}`;
      if (seenUrls.has(dedupeKey)) continue;
      seenUrls.add(dedupeKey);
      hits.push(hit);
    }
  }

  return {
    hits,
    queriedProviders: providers.map((p) => p.id),
    errors,
  };
}

