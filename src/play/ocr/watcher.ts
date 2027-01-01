/**
 * Local watcher auto-selection and fallback policy ported from
 * KimochiApp/kimochi (`ui/watcher.ts`).
 *
 * - Fast local engines (`ppocr`, `livetext`, `oneocr`, `meikiocr`, `vocr`, `screenai`)
 *   watch for themselves when available.
 * - Online engines (`google_lens`) and slow local engines (`manga_ocr`) delegate
 *   watching to the best installed local watcher:
 *   PaddleOCR (GPU) > Apple Live Text > OneOCR > PaddleOCR (CPU) > MeikiOCR (Japanese only).
 * - If no local watcher is installed, falls back to perceptual image comparison (`image`).
 */
import type { OcrEngineId, OcrEngineInfo, OcrModelStatus } from "../../services/types";

export type WatcherEngine = "ppocr" | "livetext" | "oneocr" | "meikiocr";
export type SelfWatcherEngine = "vocr" | "screenai";
export type ObserverEngine = WatcherEngine | SelfWatcherEngine;
export type WatcherChoice = "auto" | WatcherEngine | "image";

export type Watcher =
  | { kind: "text"; engine: ObserverEngine; because: "selected" | "chosen" | "best" }
  | { kind: "image"; because: "chosen" | "none" };

export interface OcrEngineCapability {
  available: boolean;
  accelerator?: "cpu" | "cuda" | "directml" | "coreml" | "gpu" | string | null;
  languages?: string[] | null;
}

export type WatcherEngineKey =
  | ObserverEngine
  | "mangaocr"
  | "google_lens"
  | OcrEngineId;

export const WATCHER_ENGINES: readonly WatcherEngine[] = [
  "ppocr",
  "livetext",
  "oneocr",
  "meikiocr",
];

export const SELF_WATCHER_ENGINES: readonly SelfWatcherEngine[] = [
  "vocr",
  "screenai",
];

const DEFAULT_LANGUAGE = "ja";

/** Normalize Kyaru `OcrEngineId` or Kimochi engine keys into Kimochi's canonical watcher key. */
export function normalizeWatcherEngineKey(raw: string): string {
  switch (raw) {
    case "paddle_ocr":
    case "ppocr":
      return "ppocr";
    case "meiki_ocr":
    case "meikiocr":
      return "meikiocr";
    case "manga_ocr":
    case "mangaocr":
      return "mangaocr";
    case "vocr6":
    case "vocr":
      return "vocr";
    case "screen_ai":
    case "screenai":
      return "screenai";
    case "one_ocr":
    case "oneocr":
      return "oneocr";
    case "live_text":
    case "livetext":
      return "livetext";
    case "google_lens":
    case "lens":
      return "google_lens";
    default:
      return raw;
  }
}

export function isJapaneseLanguage(language: string = DEFAULT_LANGUAGE): boolean {
  const norm = language.trim().toLowerCase();
  return norm === "ja" || norm === "jp" || norm === "jpn" || norm.startsWith("ja-");
}

function engineReadsLanguage(
  cap: OcrEngineCapability | undefined,
  language: string,
): boolean {
  if (!cap?.available) return false;
  if (!cap.languages || cap.languages.length === 0) return true;
  const target = language.trim().toLowerCase();
  return cap.languages.some((lang) => {
    const l = lang.trim().toLowerCase();
    return l === "*" || l === target || target.startsWith(`${l}-`);
  });
}

type EngineCapabilitiesMap = Partial<Record<string, OcrEngineCapability>>;

const isWatcherEngine = (key: string): key is WatcherEngine =>
  (WATCHER_ENGINES as readonly string[]).includes(key);

const watchesItself = (key: string): key is ObserverEngine =>
  isWatcherEngine(key) || (SELF_WATCHER_ENGINES as readonly string[]).includes(key);

function available(
  engines: EngineCapabilitiesMap,
  key: ObserverEngine,
  language: string = DEFAULT_LANGUAGE,
): boolean {
  const cap = engines[key];
  return (
    cap?.available === true &&
    engineReadsLanguage(cap, language) &&
    (key !== "meikiocr" || isJapaneseLanguage(language))
  );
}

export function watcherOffered(
  engines: EngineCapabilitiesMap,
  engine: WatcherEngine,
  language: string = DEFAULT_LANGUAGE,
): boolean {
  return available(engines, engine, language);
}

function paddleOnGpu(
  engines: EngineCapabilitiesMap,
  language: string,
): boolean {
  return (
    available(engines, "ppocr", language) &&
    Boolean(engines.ppocr?.accelerator) &&
    engines.ppocr?.accelerator !== "cpu"
  );
}

/**
 * Best installed local watcher for `language`:
 * PaddleOCR (GPU) -> Apple Live Text -> OneOCR -> PaddleOCR (CPU) -> MeikiOCR (ja only).
 */
export function bestWatcher(
  engines: EngineCapabilitiesMap,
  language: string = DEFAULT_LANGUAGE,
): WatcherEngine | null {
  if (paddleOnGpu(engines, language)) return "ppocr";
  for (const engine of ["livetext", "oneocr", "ppocr", "meikiocr"] as const) {
    if (available(engines, engine, language)) return engine;
  }
  return null;
}

/** Resolve which watcher watches frames for `ocrMode` given installed `engines` and user `choice`. */
export function resolveWatcher(
  ocrMode: string,
  engines: EngineCapabilitiesMap,
  choice: WatcherChoice = "auto",
  language: string = DEFAULT_LANGUAGE,
): Watcher {
  const normalizedMode = normalizeWatcherEngineKey(ocrMode);
  if (watchesItself(normalizedMode) && available(engines, normalizedMode, language)) {
    return { kind: "text", engine: normalizedMode, because: "selected" };
  }
  if (choice === "image") {
    return { kind: "image", because: "chosen" };
  }
  const normalizedChoice =
    choice === "auto" ? "auto" : normalizeWatcherEngineKey(choice);
  if (
    normalizedChoice !== "auto" &&
    isWatcherEngine(normalizedChoice) &&
    available(engines, normalizedChoice, language)
  ) {
    return { kind: "text", engine: normalizedChoice, because: "chosen" };
  }
  const best = bestWatcher(engines, language);
  return best
    ? { kind: "text", engine: best, because: "best" }
    : { kind: "image", because: "none" };
}

/** Whether the Settings watcher choice applies to `ocrMode` (false when engine watches itself). */
export function watcherChoiceApplies(
  ocrMode: string,
  engines: EngineCapabilitiesMap,
  language: string = DEFAULT_LANGUAGE,
): boolean {
  return resolveWatcher(ocrMode, engines, "auto", language).because !== "selected";
}

export function observerModeOf(watcher: Watcher): "text" | "image" {
  return watcher.kind === "image" ? "image" : "text";
}

/** Build a Kimochi capability map from Kyaru's `OcrEngineInfo[]` and optional `OcrModelStatus[]`. */
export function capabilitiesFromOcrOverview(
  engines: OcrEngineInfo[],
  models?: OcrModelStatus[],
): EngineCapabilitiesMap {
  const modelReady = new Map<string, boolean>();
  for (const m of models ?? []) {
    modelReady.set(normalizeWatcherEngineKey(m.engine), m.state === "ready");
  }
  const out: EngineCapabilitiesMap = {};
  for (const eng of engines) {
    const key = normalizeWatcherEngineKey(eng.id);
    const readyByModel = modelReady.get(key);
    const isAvailable =
      eng.platformSupported &&
      (readyByModel !== undefined ? readyByModel : eng.installed);
    out[key] = {
      available: isAvailable,
      accelerator: "cpu",
      languages: key === "meikiocr" || key === "mangaocr" || key === "vocr" ? ["ja"] : null,
    };
  }
  return out;
}
