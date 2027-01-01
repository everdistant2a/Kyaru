/**
 * Incremental Hook+OCR glyph box alignment ported from KimochiApp/kimochi
 * (`ui/hook-glyphs.ts`).
 *
 * Fits hooked text characters onto OCR line/glyph boxes using LCS matching +
 * robust median pitch estimation so In-Place overlay spans sit directly over
 * the game's rendered glyphs, with clean fallback to proportional line-box
 * alignment (`computeAlignedSpans`) when per-glyph boxes are absent.
 */
import type { GlyphAlignmentSpan, OcrLine } from "../../services/types";
import { computeAlignedSpans } from "../hookAlign";
import { sortLinesInReadingOrder } from "./lineBoxes";

export interface GlyphPiece {
  text: string;
  /** `[left, top, right, bottom]` in capture pixels. */
  box: [number, number, number, number];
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
}

const WHOLE_CELL = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}ー々〆〇]/u;
const OFF_CENTRE = /[\s\p{P}\p{S}ー〜～]/u;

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

/**
 * Fit character pitch and row origins for `hookRows` against OCR `pieceRows`.
 */
export function fitHookGlyphGeometry(
  hookRows: string[],
  pieceRows: GlyphPiece[][],
): GlyphGeometry | null {
  if (hookRows.length === 0 || hookRows.length !== pieceRows.length) {
    return null;
  }

  const pitches: number[] = [];
  const rowMatches: Array<{
    chars: string[];
    found: Array<{ index: number; cx: number; cy: number }>;
  }> = [];

  for (let r = 0; r < hookRows.length; r += 1) {
    const chars = Array.from(hookRows[r]);
    const foldedHook = chars.map(foldWidth);
    const expanded: Array<{ ch: string; cx: number; cy: number }> = [];
    for (const piece of pieceRows[r] ?? []) {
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

    for (let a = 0; a < found.length; a += 1) {
      for (let b = a + 1; b < found.length; b += 1) {
        const di = found[b].index - found[a].index;
        const dx = found[b].cx - found[a].cx;
        if (di > 0 && dx > 0) {
          pitches.push(dx / di);
        }
      }
    }
  }

  if (pitches.length === 0) return null;
  const pitch = median(pitches);
  if (!Number.isFinite(pitch) || pitch <= 1) return null;

  const residuals: number[] = [];
  const rows: GlyphRow[] = rowMatches.map(({ chars, found }) => {
    const cells = chars.map((c) => (WHOLE_CELL.test(c) ? 1 : 0.75));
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
  };
}

/**
 * High-level Hook+OCR alignment entry point:
 * orders OCR lines in reading order (vertical or horizontal) and aligns
 * `hookText` onto them to produce selectable `GlyphAlignmentSpan[]`.
 */
export function alignHookToOcrBoxes(
  hookText: string,
  ocrLines: OcrLine[],
): GlyphAlignmentSpan[] {
  if (ocrLines.length === 0) return [];
  const ordered = sortLinesInReadingOrder(ocrLines);
  return computeAlignedSpans(hookText, ordered);
}
