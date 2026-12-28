import type { AppServices } from "../services/types";

const MAX_CACHE_ENTRIES = 96;

interface CachedCoverEntry {
  dataUrl: string;
}

const completedCache = new Map<string, CachedCoverEntry>();
const inflightCache = new Map<string, Promise<string>>();

function cacheKey(url: string, headers?: Record<string, string>): string {
  const trimmed = url.trim();
  if (!headers || Object.keys(headers).length === 0) {
    return trimmed;
  }
  const sorted = Object.entries(headers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return `${trimmed}::${sorted}`;
}

function setCompleted(key: string, dataUrl: string): void {
  if (completedCache.has(key)) {
    completedCache.delete(key);
  } else if (completedCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = completedCache.keys().next().value;
    if (oldest !== undefined) {
      completedCache.delete(oldest);
    }
  }
  completedCache.set(key, { dataUrl });
}

/**
 * Decodes a `data:image/...;base64,...` URL into raw bytes so a previously
 * previewed cover can be stored directly via `services.uploadCoverBytes`
 * without issuing a second external HTTP download.
 */
export function decodeDataUrlToBytes(dataUrl: string): Uint8Array | null {
  const trimmed = dataUrl.trim();
  const match = /^data:[^;,]+;base64,(.+)$/i.exec(trimmed);
  if (!match) return null;
  try {
    const binary = atob(match[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Fetches and caches a cover preview data URL via Rust's SSRF-hardened proxy,
 * deduplicating concurrent requests for the same URL + headers.
 */
export async function fetchPreviewCoverCached(
  services: Pick<AppServices, "previewCover">,
  url: string,
  headers?: Record<string, string>,
): Promise<string> {
  const key = cacheKey(url, headers);
  const existing = completedCache.get(key);
  if (existing) {
    return existing.dataUrl;
  }

  const inflight = inflightCache.get(key);
  if (inflight) {
    return inflight;
  }

  const promise = services
    .previewCover(url, headers)
    .then((dataUrl) => {
      if (dataUrl) {
        setCompleted(key, dataUrl);
      }
      return dataUrl;
    })
    .finally(() => {
      inflightCache.delete(key);
    });

  inflightCache.set(key, promise);
  return promise;
}

/**
 * Commits a remote cover image into Kyaru's content-addressed cover store.
 * Reuses the cached preview bytes via `uploadCoverBytes` when available,
 * eliminating duplicate HTTP fetches, and falls back to `downloadAndStoreCover`.
 */
export async function commitCachedCover(
  services: Pick<
    AppServices,
    "previewCover" | "uploadCoverBytes" | "downloadAndStoreCover"
  >,
  url: string,
  headers?: Record<string, string>,
): Promise<string | null> {
  const trimmed = url.trim();
  if (!trimmed) return null;

  const key = cacheKey(trimmed, headers);
  let dataUrl = completedCache.get(key)?.dataUrl ?? null;
  if (!dataUrl) {
    const inflight = inflightCache.get(key);
    if (inflight) {
      try {
        dataUrl = await inflight;
      } catch {
        dataUrl = null;
      }
    }
  }

  if (dataUrl) {
    const bytes = decodeDataUrlToBytes(dataUrl);
    if (bytes) {
      try {
        return await services.uploadCoverBytes(bytes);
      } catch {
        // Fall through to downloadAndStoreCover
      }
    }
  }

  return services.downloadAndStoreCover(trimmed, headers);
}

/** Test helper to clear the in-memory session cover cache. */
export function clearCoverPreviewCache(): void {
  completedCache.clear();
  inflightCache.clear();
}
