/**
 * Furigana (ruby) line filtering ported from KimochiApp/kimochi (`ui/text-layout.js`).
 *
 * Ruby annotations are set in pure kana at roughly half the primary glyph
 * thickness directly adjacent to a main text line (to the right of a vertical
 * column or above a horizontal row). Filtering them keeps OCR output and
 * overlay lookup spans clean without accidentally dropping short main-text lines.
 */
import type { OcrLine } from "../../services/types";

const PURE_KANA_OR_MARK = /^[\p{sc=Hiragana}\p{sc=Katakana}ー・\s]+$/u;

export interface FuriganaFilterOptions {
  /** Whether furigana filtering is enabled. */
  enabled: boolean;
  /**
   * Sensitivity from 0 (conservative) to 100 (aggressive). Default 50 maps to
   * Kimochi's ~0.62 thickness ratio threshold.
   */
  strength?: number;
  /** Override orientation instead of inferring per line. */
  orientation?: "horizontal" | "vertical" | "auto";
}

function isVerticalLine(line: OcrLine): boolean {
  const chars = Array.from(line.text.trim()).length;
  if (chars <= 1) return line.height > line.width * 1.4;
  return line.height > line.width * 1.25;
}

function lineThickness(line: OcrLine, vertical: boolean): number {
  return vertical ? line.width : line.height;
}

function overlapsAlongAxis(a: OcrLine, b: OcrLine, vertical: boolean): boolean {
  if (vertical) {
    const overlap =
      Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    const minSpan = Math.max(1, Math.min(a.height, b.height));
    return overlap / minSpan >= 0.25;
  }
  const overlap =
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const minSpan = Math.max(1, Math.min(a.width, b.width));
  return overlap / minSpan >= 0.25;
}

function isAdjacentRubyPosition(
  ruby: OcrLine,
  host: OcrLine,
  vertical: boolean,
): boolean {
  const hostThick = Math.max(1, lineThickness(host, vertical));
  if (vertical) {
    // Vertical ruby sits immediately to the right (or left) of the host column.
    const gapRight = ruby.x - (host.x + host.width);
    const gapLeft = host.x - (ruby.x + ruby.width);
    const gap = Math.min(Math.abs(gapRight), Math.abs(gapLeft));
    return gap <= hostThick * 0.9 && overlapsAlongAxis(ruby, host, true);
  }
  // Horizontal ruby sits immediately above (or slightly overlapping top of) the host line.
  const gapAbove = host.y - (ruby.y + ruby.height);
  return (
    gapAbove >= -hostThick * 0.35 &&
    gapAbove <= hostThick * 0.9 &&
    overlapsAlongAxis(ruby, host, false)
  );
}

/**
 * Determine whether `candidate` is likely furigana attached to any line in `allLines`.
 */
export function isLikelyFurigana(
  candidate: OcrLine,
  allLines: OcrLine[],
  options: Omit<FuriganaFilterOptions, "enabled"> = {},
): boolean {
  const text = candidate.text.trim();
  if (!text || !PURE_KANA_OR_MARK.test(text)) {
    return false;
  }
  const strength = Math.max(0, Math.min(100, options.strength ?? 50));
  // Strength 0 -> ratio 0.45, Strength 50 -> ratio 0.62, Strength 100 -> ratio 0.78
  const maxRatio = 0.45 + (strength / 100) * 0.33;

  const vertical =
    options.orientation === "vertical"
      ? true
      : options.orientation === "horizontal"
        ? false
        : isVerticalLine(candidate);

  const candThick = lineThickness(candidate, vertical);
  if (candThick <= 0) return false;

  for (const host of allLines) {
    if (host === candidate) continue;
    const hostThick = lineThickness(host, vertical);
    if (hostThick <= 0) continue;
    if (candThick / hostThick > maxRatio) continue;
    if (isAdjacentRubyPosition(candidate, host, vertical)) {
      return true;
    }
  }
  return false;
}

/**
 * Filter out likely furigana (ruby) lines from an OCR pass while preserving order.
 */
export function filterFuriganaLines(
  lines: OcrLine[],
  options: FuriganaFilterOptions,
): OcrLine[] {
  if (!options.enabled || lines.length <= 1) {
    return lines;
  }
  return lines.filter((line) => !isLikelyFurigana(line, lines, options));
}
