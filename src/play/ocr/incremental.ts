/**
 * Incremental Hook+OCR glyph box alignment ported from KimochiApp/kimochi
 * (`ui/hook-glyphs.ts`).
 *
 * Fits hooked text characters onto OCR line/glyph boxes using LCS matching,
 * robust median pitch estimation, and a dynamic-programming cell-width solver
 * (`cellsOf`) with `OUTLIER` clamping so In-Place overlay spans sit directly
 * over the game's rendered glyphs without horizontal drift.
 */
import type { GlyphAlignmentSpan, OcrLine } from "../../services/types";
import { computeAlignedSpans, normalizeForMatch } from "../hookAlign";
import { sortLinesInReadingOrder } from "./lineBoxes";

/** Per-observation residual clamp (in cells) so OCR misreads don't corrupt DP cell fitting. */
export const OUTLIER = 0.5;

export interface GlyphPiece {
  text: string;
  /** `[left, top, right, bottom]` in capture pixels. */
  box: [number, number, number, number];
}

export interface GlyphAnchor {
  index: number;
  cx: number;
}

export interface GlyphRow {
  start: number | null;
  middle: number | null;
  used: number;
  cells: number[];
}

export interface GlyphGeometry {
  pitch: number;
  rows: GlyphRow[];
  error: number;
  speaker?: string | null;
}

export interface FitHookGlyphGeometryOptions {
  separateSpeakerNames?: boolean;
}

export interface AlignHookOptions {
  separateSpeakerNames?: boolean;
}

export interface SpeakerSplitResult {
  speaker: string | null;
  dialogue: string;
}

export interface PreparedHookDialogueRows {
  speaker: string | null;
  dialogue: string;
  rows: string[];
  droppedSpeakerRow: boolean;
}

export type CharAdvanceMeasurer = (ch: string, font: string) => number;

export interface CanvasMeasureContextLike {
  font: string;
  fontKerning?: "auto" | "normal" | "none";
  measureText(text: string): { width: number };
}

export interface MeasureCharAdvanceOptions {
  measureAdvance?: CharAdvanceMeasurer;
  context?: CanvasMeasureContextLike | null;
  bypassCache?: boolean;
}

export interface CellMargins {
  left: number;
  right: number;
}

const WHOLE_CELL = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}ー々〆〇]/u;
const HALF_WIDTH_KANA = /[\uFF61-\uFF9F]/u;
const OFF_CENTRE = /[\s\p{P}\p{S}ー〜～]/u;
const SPACE_RE = /\s/u;

/** Opening CJK brackets whose ink sits in the right half of a full-width em box. */
const OPEN_CJK_PUNCT = new Set(Array.from("「『（〔［｛〈《【〝‘“"));
/** Closing / trailing CJK punctuation whose ink sits in the left half of a full-width em box. */
const CLOSE_CJK_PUNCT = new Set(Array.from("」』）〕］｝〉》】〟’”、。，．"));

/** Tiny preference penalty so exact DP ties fall back to natural character widths. */
const DP_TIE_PENALTY = 1e-6;
const MAX_DP_ANCHORS = 48;
const MAX_ADVANCE_CACHE_ENTRIES = 4096;

function isWholeCellChar(ch: string): boolean {
  return WHOLE_CELL.test(ch) && !HALF_WIDTH_KANA.test(ch);
}

function isHalfWidthPreferred(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (code >= 0x21 && code <= 0x7e) || HALF_WIDTH_KANA.test(ch);
}

function preferredCellWidth(ch: string): number {
  if (SPACE_RE.test(ch)) return 0;
  if (isWholeCellChar(ch)) return 1;
  return isHalfWidthPreferred(ch) ? 0.5 : 1;
}

function cellWidthOptions(ch: string): readonly number[] {
  if (SPACE_RE.test(ch)) return [0];
  if (isWholeCellChar(ch)) return [1];
  return [0.5, 1];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function foldWidth(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  return code >= 0xff01 && code <= 0xff5e
    ? String.fromCodePoint(code - 0xfee0)
    : ch;
}

function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0 || n * m > 200_000) return [];
  const width = m + 1;
  const table = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** Cumulative cell widths before each character index in a row. */
export function cellsBefore(cells: number[]): number[] {
  const out: number[] = [];
  let at = 0;
  for (const w of cells) {
    out.push(at);
    at += w;
  }
  return out;
}

/** Pixel centre of character `i` on row `r`. */
export function cellCentre(
  geometry: GlyphGeometry,
  rowIndex: number,
  charIndex: number,
): number {
  const row = geometry.rows[rowIndex];
  if (!row) return 0;
  const before = cellsBefore(row.cells);
  return (
    (row.start ?? 0) +
    ((before[charIndex] ?? 0) + ((row.cells[charIndex] ?? 1) - 1) / 2) *
      geometry.pitch
  );
}

function solveHalfDirection(
  steps: number[],
  options: Array<readonly number[]>,
  preferred: number[],
  obsByIndex: Array<number[] | null>,
  pitch: number,
  anchorCx: number,
  anchorW: number,
  direction: 1 | -1,
): { cost: number; chosen: number[] } {
  const len = steps.length;
  if (len === 0) {
    return { cost: 0, chosen: [] };
  }

  const minH = new Int32Array(len + 1);
  const maxH = new Int32Array(len + 1);
  for (let s = 0; s < len; s += 1) {
    const opts = options[steps[s]];
    minH[s + 1] = minH[s] + Math.round(opts[0] * 2);
    maxH[s + 1] = maxH[s] + Math.round(opts[opts.length - 1] * 2);
  }

  let prevCosts = new Float64Array(1);
  prevCosts[0] = 0;
  const backPrev: Int32Array[] = new Array(len);
  const backDw: Uint8Array[] = new Array(len);

  for (let s = 0; s < len; s += 1) {
    const charIdx = steps[s];
    const opts = options[charIdx];
    const pref = preferred[charIdx];
    const obsList = obsByIndex[charIdx];

    const prevMin = minH[s];
    const prevSpan = maxH[s] - prevMin + 1;
    const nextMin = minH[s + 1];
    const nextSpan = maxH[s + 1] - nextMin + 1;

    const nextCosts = new Float64Array(nextSpan);
    nextCosts.fill(Number.POSITIVE_INFINITY);
    const bpPrev = new Int32Array(nextSpan);
    bpPrev.fill(-1);
    const bpDw = new Uint8Array(nextSpan);

    for (let pk = 0; pk < prevSpan; pk += 1) {
      const baseCost = prevCosts[pk];
      if (!Number.isFinite(baseCost)) continue;
      const h = prevMin + pk;

      for (let oi = 0; oi < opts.length; oi += 1) {
        const w = opts[oi];
        const dw = Math.round(w * 2);
        const nk = h + dw - nextMin;
        let stepCost = w !== pref ? DP_TIE_PENALTY : 0;

        if (obsList !== null) {
          // anchorW & w are in cells (half-widths are /2); h is in half-cells (full span is /2).
          const relCenter = direction * (anchorW / 2 + h / 2 + w / 2);
          for (let k = 0; k < obsList.length; k += 1) {
            const obsRel = (obsList[k] - anchorCx) / pitch;
            const err = Math.abs(obsRel - relCenter);
            stepCost += err < OUTLIER ? err : OUTLIER;
          }
        }

        const candCost = baseCost + stepCost;
        if (candCost < nextCosts[nk]) {
          nextCosts[nk] = candCost;
          bpPrev[nk] = pk;
          bpDw[nk] = dw;
        }
      }
    }

    prevCosts = nextCosts;
    backPrev[s] = bpPrev;
    backDw[s] = bpDw;
  }

  let bestK = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let k = 0; k < prevCosts.length; k += 1) {
    if (prevCosts[k] < bestCost) {
      bestCost = prevCosts[k];
      bestK = k;
    }
  }

  const chosen = new Array<number>(len);
  let curK = bestK;
  for (let s = len - 1; s >= 0; s -= 1) {
    chosen[s] = backDw[s][curK] / 2;
    curK = backPrev[s][curK];
  }

  return { cost: bestCost, chosen };
}

/**
 * Dynamic-programming cell-width solver ported from Kimochi (`ui/hook-glyphs.ts`).
 *
 * - Kana/kanji (`WHOLE_CELL`, excluding half-width katakana) are fixed to `1` cell.
 * - Whitespace (`\s`) is fixed to `0` cells.
 * - Punctuation, dashes, brackets, and ASCII digits/symbols choose between
 *   `0.5` and `1` cell widths to minimize clipped-L1 alignment error against
 *   matched OCR glyph centers, clamping each observation's error at `OUTLIER`.
 */
export function cellsOf(
  charsInput: string | ReadonlyArray<string>,
  found: ReadonlyArray<GlyphAnchor>,
  pitch: number,
): number[] {
  const chars =
    typeof charsInput === "string" ? Array.from(charsInput) : charsInput;
  const n = chars.length;
  if (n === 0) return [];

  const options = new Array<readonly number[]>(n);
  const preferred = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    options[i] = cellWidthOptions(chars[i]);
    preferred[i] = preferredCellWidth(chars[i]);
  }

  if (!Number.isFinite(pitch) || pitch <= 0) {
    return preferred;
  }

  const obsByIndex: Array<number[] | null> = new Array(n).fill(null);
  const validFound: GlyphAnchor[] = [];
  for (let i = 0; i < found.length; i += 1) {
    const f = found[i];
    if (
      Number.isInteger(f.index) &&
      f.index >= 0 &&
      f.index < n &&
      Number.isFinite(f.cx)
    ) {
      validFound.push(f);
      const existing = obsByIndex[f.index];
      if (existing === null) {
        obsByIndex[f.index] = [f.cx];
      } else {
        existing.push(f.cx);
      }
    }
  }

  if (validFound.length < 2) {
    return preferred;
  }

  // Pick candidate anchors (all observations for normal lines; evenly sampled for extreme lengths).
  let anchors = validFound;
  if (validFound.length > MAX_DP_ANCHORS) {
    anchors = [];
    const stride = (validFound.length - 1) / (MAX_DP_ANCHORS - 1);
    for (let k = 0; k < MAX_DP_ANCHORS; k += 1) {
      anchors.push(validFound[Math.round(k * stride)]);
    }
  }

  let bestTotalCost = Number.POSITIVE_INFINITY;
  let bestCells: number[] = preferred;

  for (let ai = 0; ai < anchors.length; ai += 1) {
    const anchor = anchors[ai];
    const anchorIdx = anchor.index;
    const anchorCx = anchor.cx;
    const anchorOpts = options[anchorIdx];
    const anchorPref = preferred[anchorIdx];

    const leftSteps: number[] = [];
    for (let i = anchorIdx - 1; i >= 0; i -= 1) leftSteps.push(i);
    const rightSteps: number[] = [];
    for (let i = anchorIdx + 1; i < n; i += 1) rightSteps.push(i);

    const sameIdxObs = obsByIndex[anchorIdx];
    let sameIdxCost = 0;
    if (sameIdxObs !== null && sameIdxObs.length > 1) {
      for (let k = 0; k < sameIdxObs.length; k += 1) {
        const err = Math.abs((sameIdxObs[k] - anchorCx) / pitch);
        sameIdxCost += err < OUTLIER ? err : OUTLIER;
      }
    }

    for (let oi = 0; oi < anchorOpts.length; oi += 1) {
      const anchorW = anchorOpts[oi];
      const anchorPen = anchorW !== anchorPref ? DP_TIE_PENALTY : 0;

      const left = solveHalfDirection(
        leftSteps,
        options,
        preferred,
        obsByIndex,
        pitch,
        anchorCx,
        anchorW,
        -1,
      );
      const right = solveHalfDirection(
        rightSteps,
        options,
        preferred,
        obsByIndex,
        pitch,
        anchorCx,
        anchorW,
        1,
      );

      const totalCost = anchorPen + sameIdxCost + left.cost + right.cost;
      if (totalCost < bestTotalCost) {
        bestTotalCost = totalCost;
        const solved = new Array<number>(n);
        solved[anchorIdx] = anchorW;
        for (let s = 0; s < leftSteps.length; s += 1) {
          solved[leftSteps[s]] = left.chosen[s];
        }
        for (let s = 0; s < rightSteps.length; s += 1) {
          solved[rightSteps[s]] = right.chosen[s];
        }
        bestCells = solved;
      }
    }
  }

  return bestCells;
}

// ---------------------------------------------------------------------------
// Character advance measurement, CJK punctuation margins & drift diagnostics
// ---------------------------------------------------------------------------

let defaultMeasureContext: CanvasMeasureContextLike | null | undefined;
const defaultAdvanceCache = new Map<string, number>();
const contextAdvanceCaches = new WeakMap<
  CanvasMeasureContextLike,
  Map<string, number>
>();

function parseFontSizePx(font: string): number {
  const match = /(\d+(?:\.\d+)?)px/i.exec(font);
  if (!match) return 16;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}

function fallbackCharAdvance(ch: string, font: string): number {
  const fontSize = parseFontSizePx(font);
  if (ch === "\u3000") return fontSize;
  if (SPACE_RE.test(ch)) return fontSize * 0.33;
  if (isHalfWidthPreferred(ch)) return fontSize * 0.5;
  return fontSize;
}

function getDefaultMeasureContext(): CanvasMeasureContextLike | null {
  if (defaultMeasureContext !== undefined) {
    return defaultMeasureContext;
  }
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const canvas = document.createElement("canvas");
      const ctx = canvas?.getContext?.("2d") as CanvasMeasureContextLike | null;
      if (ctx && typeof ctx.measureText === "function") {
        defaultMeasureContext = ctx;
        return ctx;
      }
    }
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(1, 1);
      const ctx = canvas.getContext("2d") as unknown as CanvasMeasureContextLike | null;
      if (ctx && typeof ctx.measureText === "function") {
        defaultMeasureContext = ctx;
        return ctx;
      }
    }
  } catch {
    // Canvas 2D unavailable (e.g. jsdom without canvas backend); use deterministic fallback.
  }
  defaultMeasureContext = null;
  return null;
}

/** Clears cached character advances and resets the lazy Canvas 2D measurement context. */
export function clearCharAdvanceCache(): void {
  defaultAdvanceCache.clear();
  defaultMeasureContext = undefined;
}

/**
 * Cached per-character horizontal advance measurer using Canvas 2D with
 * `ctx.font = font` and `ctx.fontKerning = "none"`.
 *
 * Falls back deterministically when Canvas 2D is unavailable (e.g. jsdom),
 * and supports an injectable measurer or fake context for pure unit tests.
 */
export function measureCharAdvance(
  ch: string,
  font: string,
  options?: MeasureCharAdvanceOptions,
): number {
  if (ch.length === 0) return 0;

  if (options?.measureAdvance) {
    return options.measureAdvance(ch, font);
  }

  const cacheKey = `${font}\0${ch}`;
  let ctx: CanvasMeasureContextLike | null;
  let cache: Map<string, number>;

  if (options?.context !== undefined) {
    ctx = options.context;
    if (ctx !== null) {
      let ctxCache = contextAdvanceCaches.get(ctx);
      if (!ctxCache) {
        ctxCache = new Map<string, number>();
        contextAdvanceCaches.set(ctx, ctxCache);
      }
      cache = ctxCache;
    } else {
      cache = defaultAdvanceCache;
    }
  } else {
    ctx = getDefaultMeasureContext();
    cache = defaultAdvanceCache;
  }

  if (!options?.bypassCache) {
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  let width: number;
  if (ctx !== null) {
    try {
      ctx.font = font;
      ctx.fontKerning = "none";
      const measured = ctx.measureText(ch)?.width;
      width =
        typeof measured === "number" && Number.isFinite(measured) && measured >= 0
          ? measured
          : fallbackCharAdvance(ch, font);
    } catch {
      width = fallbackCharAdvance(ch, font);
    }
  } else {
    width = fallbackCharAdvance(ch, font);
  }

  if (!options?.bypassCache) {
    if (cache.size >= MAX_ADVANCE_CACHE_ENTRIES) {
      cache.clear();
    }
    cache.set(cacheKey, width);
  }
  return width;
}

/**
 * Computes left/right pixel margins for a single character to compensate for
 * CJK punctuation trim and advance differences against the target DP cell width
 * (`cellWidthCells * pitchPx`).
 *
 * Guarantees `left + advance + right === cellWidthCells * pitchPx` while
 * trimming/padding opening CJK brackets on the left, closing/trailing CJK
 * punctuation on the right, and centered glyphs symmetrically.
 */
export function cellMargins(
  ch: string,
  cellWidthCells: number,
  pitchPx: number,
  font: string,
  measureAdvance?: CharAdvanceMeasurer,
): CellMargins {
  const targetWidth = cellWidthCells * pitchPx;
  const advance = measureAdvance
    ? measureAdvance(ch, font)
    : measureCharAdvance(ch, font);
  const delta = targetWidth - advance;

  if (OPEN_CJK_PUNCT.has(ch)) {
    return { left: delta, right: 0 };
  }
  if (CLOSE_CJK_PUNCT.has(ch)) {
    return { left: 0, right: delta };
  }
  const half = delta / 2;
  return { left: half, right: half };
}

/** Computes per-character left/right compensation margins for an entire row. */
export function computeRowCellMargins(
  charsInput: string | ReadonlyArray<string>,
  cells: ReadonlyArray<number>,
  pitchPx: number,
  font: string,
  measureAdvance?: CharAdvanceMeasurer,
): CellMargins[] {
  const chars =
    typeof charsInput === "string" ? Array.from(charsInput) : charsInput;
  return chars.map((ch, i) =>
    cellMargins(ch, cells[i] ?? 1, pitchPx, font, measureAdvance),
  );
}

/**
 * Computes per-character cumulative horizontal drift in pixels comparing raw
 * measured glyph advance centers against target DP cell centers.
 */
export function glyphDrift(
  charsInput: string | ReadonlyArray<string>,
  cells: ReadonlyArray<number>,
  pitchPx: number,
  font: string,
  measureAdvance?: CharAdvanceMeasurer,
): number[] {
  const chars =
    typeof charsInput === "string" ? Array.from(charsInput) : charsInput;
  const n = chars.length;
  if (n === 0) return [];

  const drift = new Array<number>(n);
  let rawCursor = 0;
  let targetCursor = 0;

  for (let i = 0; i < n; i += 1) {
    const ch = chars[i];
    const cellW = cells[i] ?? 1;
    const adv = measureAdvance
      ? measureAdvance(ch, font)
      : measureCharAdvance(ch, font);
    const targetW = cellW * pitchPx;

    const rawCenter = rawCursor + adv / 2;
    const targetCenter = targetCursor + targetW / 2;
    drift[i] = rawCenter - targetCenter;

    rawCursor += adv;
    targetCursor += targetW;
  }

  return drift;
}

// ---------------------------------------------------------------------------
// Speaker nameplate splitting (`separateSpeakerNames`)
// ---------------------------------------------------------------------------

const UNKNOWN_SPEAKER_RE = /^[？?]+$/u;
const PURE_DIGITS_RE = /^[0-9０-９]+$/u;
const DIALOGUE_LINE_OPENER_RE = /^[「『（(“"]/u;
const SPEAKER_FORBIDDEN_RE = /[。、！!…「」『』（）()【】\r\n]/u;

function isPlausibleSpeakerName(raw: string, maxLen = 20): boolean {
  const name = raw.trim();
  if (name.length === 0) return false;
  const chars = Array.from(name);
  if (chars.length > maxLen) return false;
  if (PURE_DIGITS_RE.test(name)) return false;
  if (SPEAKER_FORBIDDEN_RE.test(name)) return false;
  if (/[？?]/u.test(name) && !UNKNOWN_SPEAKER_RE.test(name)) return false;
  return true;
}

/**
 * Splits a VN/game speaker nameplate from dialogue text when present.
 *
 * Handles:
 * - `【Name】dialogue` (and `【Name】\ndialogue`)
 * - `Name\n「dialogue」` / `Name\n『dialogue』` / `Name\n（dialogue）` / `Name\n"dialogue"`
 * - `Name「dialogue」` / `Name『dialogue』` (only when not mid-sentence narration)
 * - `Name: dialogue` / `Name：dialogue` (excluding URLs, timestamps, and ratios)
 *
 * Returns `{ speaker: null, dialogue }` for normal dialogue/narration without a speaker.
 */
export function splitSpeakerName(text: string): SpeakerSplitResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { speaker: null, dialogue: "" };
  }

  // 1. 【Name】dialogue or 【Name】\ndialogue
  if (trimmed.startsWith("【")) {
    const closeIdx = trimmed.indexOf("】");
    if (closeIdx > 1) {
      const candidate = trimmed.slice(1, closeIdx).trim();
      const rest = trimmed.slice(closeIdx + 1).trim();
      if (rest.length > 0 && isPlausibleSpeakerName(candidate, 24)) {
        return { speaker: candidate, dialogue: rest };
      }
    }
    return { speaker: null, dialogue: trimmed };
  }

  // 2. Multi-line `Name\n「dialogue」` (line 2 begins with a dialogue quote)
  const newlineIdx = trimmed.search(/\r?\n/);
  if (newlineIdx > 0) {
    const firstLine = trimmed.slice(0, newlineIdx).trim();
    const rest = trimmed.slice(newlineIdx).replace(/^(?:\r?\n)+/, "").trim();
    if (
      rest.length > 0 &&
      DIALOGUE_LINE_OPENER_RE.test(rest) &&
      !firstLine.includes(":") &&
      !firstLine.includes("：") &&
      isPlausibleSpeakerName(firstLine, 24)
    ) {
      return { speaker: firstLine, dialogue: rest };
    }
  }

  // 3. Inline `Name「dialogue」` or `Name『dialogue』`
  const openQuoteIdx = trimmed.search(/[「『]/u);
  if (openQuoteIdx > 0) {
    const openChar = trimmed[openQuoteIdx];
    const closeChar = openChar === "「" ? "」" : "』";
    const candidate = trimmed.slice(0, openQuoteIdx).trim();
    const rest = trimmed.slice(openQuoteIdx).trim();
    const hasColon = candidate.includes(":") || candidate.includes("：");
    const closeIdx = rest.indexOf(closeChar);
    const quoteWrapsRest = closeIdx === -1 || rest.endsWith(closeChar);
    if (!hasColon && quoteWrapsRest && isPlausibleSpeakerName(candidate, 20)) {
      return { speaker: candidate, dialogue: rest };
    }
  }

  // 4. `Name：dialogue` (full-width colon) or `Name: dialogue` (ASCII colon)
  const firstLineOnly = newlineIdx > 0 ? trimmed.slice(0, newlineIdx) : trimmed;
  const fullColonIdx = firstLineOnly.indexOf("：");
  if (fullColonIdx > 0) {
    const candidate = trimmed.slice(0, fullColonIdx).trim();
    const rest = trimmed.slice(fullColonIdx + 1).trim();
    if (rest.length > 0 && isPlausibleSpeakerName(candidate, 20)) {
      return { speaker: candidate, dialogue: rest };
    }
  }

  const asciiColonIdx = firstLineOnly.indexOf(":");
  if (asciiColonIdx > 0) {
    const afterColon = trimmed.slice(asciiColonIdx + 1);
    const isUrl = afterColon.startsWith("//");
    const hasValidSeparator =
      !isUrl && (/^\s+\S/u.test(afterColon) || DIALOGUE_LINE_OPENER_RE.test(afterColon));
    if (hasValidSeparator) {
      const candidate = trimmed.slice(0, asciiColonIdx).trim();
      const rest = afterColon.trim();
      if (rest.length > 0 && isPlausibleSpeakerName(candidate, 20)) {
        return { speaker: candidate, dialogue: rest };
      }
    }
  }

  return { speaker: null, dialogue: trimmed };
}

/**
 * Prepares hooked dialogue text or row arrays for alignment, optionally
 * stripping speaker nameplates when `separateSpeakerNames` is enabled.
 */
export function prepareHookDialogueRows(
  hookTextOrRows: string | ReadonlyArray<string>,
  options?: { separateSpeakerNames?: boolean },
): PreparedHookDialogueRows {
  const rawRows =
    typeof hookTextOrRows === "string"
      ? hookTextOrRows
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : Array.from(hookTextOrRows);

  const joined =
    typeof hookTextOrRows === "string"
      ? hookTextOrRows.trim()
      : rawRows.join("\n");

  if (!options?.separateSpeakerNames) {
    return {
      speaker: null,
      dialogue: joined,
      rows: rawRows,
      droppedSpeakerRow: false,
    };
  }

  const { speaker, dialogue } = splitSpeakerName(joined);
  const dialogueRows = dialogue
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    speaker,
    dialogue,
    rows: dialogueRows,
    droppedSpeakerRow: speaker !== null && rawRows.length > dialogueRows.length,
  };
}

// ---------------------------------------------------------------------------
// Geometry fitting & Hook+OCR alignment
// ---------------------------------------------------------------------------

/**
 * Fit character pitch, DP cell widths, and row origins for `hookRows` against
 * OCR `pieceRows`.
 */
export function fitHookGlyphGeometry(
  hookRows: string[],
  pieceRows: GlyphPiece[][],
  options?: FitHookGlyphGeometryOptions,
): GlyphGeometry | null {
  let effectiveHookRows = hookRows;
  let effectivePieceRows = pieceRows;
  let speaker: string | null | undefined;

  if (options?.separateSpeakerNames) {
    const prepared = prepareHookDialogueRows(hookRows, {
      separateSpeakerNames: true,
    });
    speaker = prepared.speaker;
    effectiveHookRows = prepared.rows;
    if (prepared.droppedSpeakerRow && pieceRows.length === hookRows.length) {
      effectivePieceRows = pieceRows.slice(
        hookRows.length - prepared.rows.length,
      );
    }
  }

  if (
    effectiveHookRows.length === 0 ||
    effectiveHookRows.length !== effectivePieceRows.length
  ) {
    return null;
  }

  const strictPitches: number[] = [];
  const fallbackPitches: number[] = [];
  const rowMatches: Array<{
    chars: string[];
    found: Array<{ index: number; cx: number; cy: number }>;
  }> = [];

  for (let r = 0; r < effectiveHookRows.length; r += 1) {
    const chars = Array.from(effectiveHookRows[r]);
    const foldedHook = chars.map(foldWidth);
    const expanded: Array<{ ch: string; cx: number; cy: number }> = [];
    for (const piece of effectivePieceRows[r] ?? []) {
      const pChars = Array.from(piece.text);
      if (pChars.length === 0) continue;
      const [x1, y1, x2, y2] = piece.box;
      const span = Math.max(1, x2 - x1);
      const cy = (y1 + y2) / 2;
      for (let k = 0; k < pChars.length; k += 1) {
        expanded.push({
          ch: foldWidth(pChars[k]),
          cx: x1 + ((k + 0.5) * span) / pChars.length,
          cy,
        });
      }
    }

    const pairs = lcsPairs(
      foldedHook,
      expanded.map((e) => e.ch),
    );
    const found: Array<{ index: number; cx: number; cy: number }> = [];
    for (const [hi, oi] of pairs) {
      if (OFF_CENTRE.test(chars[hi])) continue;
      found.push({ index: hi, cx: expanded[oi].cx, cy: expanded[oi].cy });
    }
    rowMatches.push({ chars, found });

    const prefCells = chars.map(preferredCellWidth);
    const prefBefore = cellsBefore(prefCells);

    for (let a = 0; a < found.length; a += 1) {
      for (let b = a + 1; b < found.length; b += 1) {
        const ia = found[a].index;
        const ib = found[b].index;
        const dx = found[b].cx - found[a].cx;
        if (ib <= ia || dx <= 0) continue;

        let allWhole = true;
        for (let k = ia; k <= ib; k += 1) {
          if (!isWholeCellChar(chars[k])) {
            allWhole = false;
            break;
          }
        }
        if (allWhole) {
          strictPitches.push(dx / (ib - ia));
        }

        const estSpan =
          prefBefore[ib] +
          (prefCells[ib] - 1) / 2 -
          (prefBefore[ia] + (prefCells[ia] - 1) / 2);
        if (estSpan > 0) {
          fallbackPitches.push(dx / estSpan);
        }
      }
    }
  }

  const pitches = strictPitches.length > 0 ? strictPitches : fallbackPitches;
  if (pitches.length === 0) return null;
  const pitch = median(pitches);
  if (!Number.isFinite(pitch) || pitch <= 1) return null;

  const residuals: number[] = [];
  const rows: GlyphRow[] = rowMatches.map(({ chars, found }) => {
    const cells = cellsOf(chars, found, pitch);
    const before = cellsBefore(cells);
    if (found.length === 0) {
      return { start: null, middle: null, used: 0, cells };
    }
    const starts = found.map(
      (f) => f.cx - (before[f.index] + (cells[f.index] - 1) / 2) * pitch,
    );
    const start = median(starts);
    const middle = median(found.map((f) => f.cy));
    for (const f of found) {
      const predicted =
        start + (before[f.index] + (cells[f.index] - 1) / 2) * pitch;
      residuals.push(Math.abs(f.cx - predicted));
    }
    return { start, middle, used: found.length, cells };
  });

  return {
    pitch,
    rows,
    error: residuals.length > 0 ? median(residuals) : 0,
    ...(speaker !== undefined ? { speaker } : {}),
  };
}

/**
 * High-level Hook+OCR alignment entry point:
 * orders OCR lines in reading order (vertical or horizontal) and aligns
 * `hookText` onto them to produce selectable `GlyphAlignmentSpan[]`.
 *
 * When `options.separateSpeakerNames` is true, speaker nameplates are stripped
 * from the dialogue and matching nameplate OCR boxes are excluded from alignment.
 */
export function alignHookToOcrBoxes(
  hookText: string,
  ocrLines: OcrLine[],
  options?: AlignHookOptions,
): GlyphAlignmentSpan[] {
  if (ocrLines.length === 0) return [];
  const ordered = sortLinesInReadingOrder(ocrLines);

  if (!options?.separateSpeakerNames) {
    return computeAlignedSpans(hookText, ordered);
  }

  const { speaker, dialogue } = splitSpeakerName(hookText);
  if (speaker === null) {
    return computeAlignedSpans(dialogue, ordered);
  }

  const normSpeaker = normalizeForMatch(speaker);
  const withoutNameplate = ordered.filter((line) => {
    const trimmedLine = line.text.trim();
    if (trimmedLine === speaker || trimmedLine === `【${speaker}】`) {
      return false;
    }
    if (normSpeaker.length > 0 && normalizeForMatch(trimmedLine) === normSpeaker) {
      return false;
    }
    return true;
  });

  const targetLines = withoutNameplate.length > 0 ? withoutNameplate : ordered;
  return computeAlignedSpans(dialogue, targetLines);
}
