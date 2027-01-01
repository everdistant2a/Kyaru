/**
 * Line bounding-box grouping and Japanese reading-order layout ported from
 * KimochiApp/kimochi (`ui/text-layout.js`).
 *
 * - Detects horizontal vs vertical Japanese orientation from line aspect ratios.
 * - Sorts horizontal lines top-to-bottom (ties left-to-right).
 * - Sorts vertical columns right-to-left (ties top-to-bottom).
 * - Groups spatially proximate lines into reading blocks and optionally filters
 *   furigana ruby lines before ordering.
 */
import type { OcrLine } from "../../services/types";
import type { Rect } from "./boxes";
import { filterFuriganaLines, type FuriganaFilterOptions } from "./furigana";

export type OcrOrientation = "horizontal" | "vertical";

export interface LineBoxGroup {
  orientation: OcrOrientation;
  lines: OcrLine[];
  text: string;
  bounds: Rect;
}

/** Detect whether a line is vertical (`tategaki`) or horizontal (`yokogaki`). */
export function detectLineOrientation(line: OcrLine): OcrOrientation {
  const charCount = Array.from(line.text.trim()).length;
  if (charCount <= 1) {
    return line.height > line.width * 1.45 ? "vertical" : "horizontal";
  }
  return line.height > line.width * 1.25 ? "vertical" : "horizontal";
}

/** Detect dominant orientation across a list of OCR lines. */
export function detectBlockOrientation(lines: OcrLine[]): OcrOrientation {
  if (lines.length === 0) return "horizontal";
  let verticalVotes = 0;
  for (const line of lines) {
    if (detectLineOrientation(line) === "vertical") {
      verticalVotes += 1;
    }
  }
  return verticalVotes > lines.length / 2 ? "vertical" : "horizontal";
}

/**
 * Sort OCR lines in Japanese reading order:
 * - `horizontal`: top-to-bottom rows, left-to-right within the same row.
 * - `vertical`: right-to-left columns, top-to-bottom within the same column.
 */
export function sortLinesInReadingOrder(
  lines: OcrLine[],
  orientation?: OcrOrientation,
): OcrLine[] {
  if (lines.length <= 1) return [...lines];
  const mode = orientation ?? detectBlockOrientation(lines);
  const copy = [...lines];

  if (mode === "vertical") {
    const medianWidth =
      [...copy].sort((a, b) => a.width - b.width)[Math.floor(copy.length / 2)]
        .width || 16;
    const colSnap = Math.max(4, medianWidth * 0.6);
    copy.sort((a, b) => {
      const aCx = a.x + a.width / 2;
      const bCx = b.x + b.width / 2;
      if (Math.abs(bCx - aCx) > colSnap) {
        return bCx - aCx; // Right-to-left columns
      }
      return a.y - b.y; // Top-to-bottom within a column
    });
    return copy;
  }

  const medianHeight =
    [...copy].sort((a, b) => a.height - b.height)[Math.floor(copy.length / 2)]
      .height || 16;
  const rowSnap = Math.max(4, medianHeight * 0.6);
  copy.sort((a, b) => {
    const aCy = a.y + a.height / 2;
    const bCy = b.y + b.height / 2;
    if (Math.abs(aCy - bCy) > rowSnap) {
      return aCy - bCy; // Top-to-bottom rows
    }
    return a.x - b.x; // Left-to-right within a row
  });
  return copy;
}

function unionRect(lines: OcrLine[]): Rect {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const line of lines) {
    left = Math.min(left, line.x);
    top = Math.min(top, line.y);
    right = Math.max(right, line.x + line.width);
    bottom = Math.max(bottom, line.y + line.height);
  }
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function linesBelongToSameBlock(
  a: OcrLine,
  b: OcrLine,
  orientation: OcrOrientation,
): boolean {
  if (orientation === "vertical") {
    const refW = Math.max(8, (a.width + b.width) / 2);
    const dx = Math.max(0, Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width)));
    const dy = Math.max(0, Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height)));
    return dx <= refW * 1.8 && dy <= refW * 2.5;
  }
  const refH = Math.max(8, (a.height + b.height) / 2);
  const dx = Math.max(0, Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height)));
  return dy <= refH * 1.8 && dx <= refH * 2.5;
}

/**
 * Group OCR lines into spatially coherent reading blocks ordered in Japanese
 * reading order, optionally filtering furigana first.
 */
export function groupLinesIntoBlocks(
  rawLines: OcrLine[],
  options?: {
    orientation?: OcrOrientation;
    furigana?: FuriganaFilterOptions;
  },
): LineBoxGroup[] {
  const valid = rawLines.filter(
    (l) => l.text.trim().length > 0 && l.width > 0 && l.height > 0,
  );
  if (valid.length === 0) return [];

  const filtered = options?.furigana?.enabled
    ? filterFuriganaLines(valid, options.furigana)
    : valid;

  const orientation = options?.orientation ?? detectBlockOrientation(filtered);
  const visited = new Set<number>();
  const clusters: OcrLine[][] = [];

  for (let i = 0; i < filtered.length; i += 1) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const cluster: OcrLine[] = [];
    while (queue.length > 0) {
      const idx = queue.shift()!;
      const cur = filtered[idx];
      cluster.push(cur);
      for (let j = 0; j < filtered.length; j += 1) {
        if (visited.has(j)) continue;
        if (linesBelongToSameBlock(cur, filtered[j], orientation)) {
          visited.add(j);
          queue.push(j);
        }
      }
    }
    clusters.push(cluster);
  }

  const groups: LineBoxGroup[] = clusters.map((cluster) => {
    const ordered = sortLinesInReadingOrder(cluster, orientation);
    return {
      orientation,
      lines: ordered,
      text: ordered.map((l) => l.text.trim()).join("\n"),
      bounds: unionRect(ordered),
    };
  });

  // Order blocks themselves in reading order.
  groups.sort((a, b) => {
    if (orientation === "vertical") {
      const aCx = a.bounds.x + a.bounds.width / 2;
      const bCx = b.bounds.x + b.bounds.width / 2;
      if (Math.abs(bCx - aCx) > 24) return bCx - aCx;
      return a.bounds.y - b.bounds.y;
    }
    const aCy = a.bounds.y + a.bounds.height / 2;
    const bCy = b.bounds.y + b.bounds.height / 2;
    if (Math.abs(aCy - bCy) > 24) return aCy - bCy;
    return a.bounds.x - b.bounds.x;
  });

  return groups;
}

/**
 * Proportionally distribute `text` across ordered line rectangles (`horizontal` or `vertical`).
 */
export function distributeTextAcrossLines(
  text: string,
  lineRects: Rect[],
  orientation: OcrOrientation,
): Array<{ text: string; rect: Rect }> {
  if (!text || lineRects.length === 0) return [];
  const chars = Array.from(text.replace(/\r?\n/g, ""));
  if (chars.length === 0) return [];
  if (lineRects.length === 1) {
    return [{ text: chars.join(""), rect: lineRects[0] }];
  }

  const extents = lineRects.map((r) =>
    Math.max(1, orientation === "vertical" ? r.height : r.width),
  );
  const totalExtent = extents.reduce((acc, v) => acc + v, 0);

  const out: Array<{ text: string; rect: Rect }> = [];
  let cursor = 0;
  for (let i = 0; i < lineRects.length; i += 1) {
    const isLast = i + 1 === lineRects.length;
    const take = isLast
      ? Math.max(0, chars.length - cursor)
      : Math.round((chars.length * extents[i]) / totalExtent);
    const piece = chars.slice(cursor, cursor + take).join("");
    cursor += take;
    if (piece.length > 0) {
      out.push({ text: piece, rect: lineRects[i] });
    }
  }
  return out;
}
