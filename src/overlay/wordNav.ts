import { segmentJapaneseForOverlay, sliceOverlayLookupText } from "../play/hookAlign";

export interface NavRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type NavSource = "hook" | "ocr";

export type StepMode = "word" | "char";

export type NavDirection = "up" | "down" | "left" | "right";

export interface NavLine {
  id: string;
  text: string;
  rect: NavRect;
  vertical: boolean;
  source: NavSource;
  boxIndex?: number;
}

export interface NavUnit {
  lineIndex: number;
  unitIndex: number;
  charStart: number;
  charLength: number;
  text: string;
  rect: NavRect;
}

export interface WordNavDocument {
  lines: NavLine[];
  /** Line indices ordered in natural reading order (horizontal: top->bottom, vertical-rl: right->left). */
  readingOrder: number[];
  wordUnitsByLine: NavUnit[][];
  charUnitsByLine: NavUnit[][];
}

export interface WordNavState {
  lineIndex: number;
  charOffset: number;
  mode: StepMode;
  freeCursor: { x: number; y: number } | null;
}

export interface LookupQueryFromCursor {
  query: string;
  sentence: string;
  charOffset: number;
  matchedLength: number;
  lineIndex: number;
  boxIndex?: number;
  source: NavSource;
  unitRect: NavRect;
  lineRect: NavRect;
}

export interface NearestUnitHit {
  lineIndex: number;
  unit: NavUnit;
  distance: number;
}

const PUNCT_ONLY_RE =
  /^[\s\p{P}\p{S}、。，．・：；？！゛゜´｀¨＾￣＿〃〆〇―‐─━—–／＼～∥｜…‥‘’“”（）〔〕［］｛｝〈〉《》「」『』【】♪☆★○●◎◇◆□■△▲▽▼※→←↑↓〜｡｢｣､･]+$/u;

function isSkippableWordSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (trimmed.length === 0) return true;
  // Keep prolonged sound mark if attached to words, skip isolated punctuation/symbols.
  return PUNCT_ONLY_RE.test(trimmed);
}

function interpolateUnitRect(
  line: NavLine,
  charStart: number,
  charLength: number,
  totalChars: number,
): NavRect {
  const safeTotal = Math.max(1, totalChars);
  const startFrac = Math.max(0, Math.min(1, charStart / safeTotal));
  const lenFrac = Math.max(0, Math.min(1 - startFrac, charLength / safeTotal));
  if (line.vertical) {
    const height = Math.max(1, lenFrac * line.rect.height);
    return {
      x: line.rect.x,
      y: line.rect.y + startFrac * line.rect.height,
      width: Math.max(1, line.rect.width),
      height,
    };
  }
  const width = Math.max(1, lenFrac * line.rect.width);
  return {
    x: line.rect.x + startFrac * line.rect.width,
    y: line.rect.y,
    width,
    height: Math.max(1, line.rect.height),
  };
}

function buildWordUnitsForLine(line: NavLine, lineIndex: number): NavUnit[] {
  const chars = Array.from(line.text);
  const totalChars = chars.length;
  if (totalChars === 0) return [];

  type RawSegment = { text: string; charStart: number; charLength: number; isWordLike?: boolean };
  const rawSegments: RawSegment[] = [];

  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: "grapheme" | "word" | "sentence" },
    ) => {
      segment(input: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
    };
  };

  if (typeof IntlWithSegmenter.Segmenter === "function") {
    const segmenter = new IntlWithSegmenter.Segmenter("ja", {
      granularity: "word",
    });
    let cpOffset = 0;
    for (const part of segmenter.segment(line.text)) {
      const cpLen = Array.from(part.segment).length;
      rawSegments.push({
        text: part.segment,
        charStart: cpOffset,
        charLength: cpLen,
        isWordLike: part.isWordLike,
      });
      cpOffset += cpLen;
    }
  } else {
    for (const seg of segmentJapaneseForOverlay(line.text)) {
      const cpLen = Array.from(seg.text).length;
      rawSegments.push({
        text: seg.text,
        charStart: seg.charOffset,
        charLength: cpLen,
      });
    }
  }

  const wordSegments = rawSegments.filter(
    (seg) =>
      seg.charLength > 0 &&
      seg.text.trim().length > 0 &&
      seg.isWordLike !== false &&
      !isSkippableWordSegment(seg.text),
  );

  const chosen =
    wordSegments.length > 0
      ? wordSegments
      : rawSegments.filter((seg) => seg.charLength > 0 && seg.text.trim().length > 0);

  return chosen.map((seg, unitIndex) => ({
    lineIndex,
    unitIndex,
    charStart: seg.charStart,
    charLength: seg.charLength,
    text: seg.text,
    rect: interpolateUnitRect(line, seg.charStart, seg.charLength, totalChars),
  }));
}

function buildCharUnitsForLine(line: NavLine, lineIndex: number): NavUnit[] {
  const chars = Array.from(line.text);
  const totalChars = chars.length;
  if (totalChars === 0) return [];

  const nonWs: Array<{ text: string; charStart: number; charLength: number }> = [];
  for (let i = 0; i < totalChars; i += 1) {
    const ch = chars[i];
    if (!/\s/u.test(ch)) {
      nonWs.push({ text: ch, charStart: i, charLength: 1 });
    }
  }

  const chosen =
    nonWs.length > 0
      ? nonWs
      : chars.map((ch, i) => ({ text: ch, charStart: i, charLength: 1 }));

  return chosen.map((seg, unitIndex) => ({
    lineIndex,
    unitIndex,
    charStart: seg.charStart,
    charLength: seg.charLength,
    text: seg.text,
    rect: interpolateUnitRect(line, seg.charStart, seg.charLength, totalChars),
  }));
}

function rectCenter(r: NavRect): { x: number; y: number } {
  return {
    x: r.x + r.width / 2,
    y: r.y + r.height / 2,
  };
}

function computeReadingOrder(lines: NavLine[]): number[] {
  if (lines.length <= 1) return lines.map((_, i) => i);

  const verticalCount = lines.filter((l) => l.vertical).length;
  const mostlyVertical = verticalCount > lines.length / 2;

  const indices = lines.map((_, i) => i);
  if (mostlyVertical) {
    const avgW =
      lines.reduce((acc, l) => acc + Math.max(8, l.rect.width), 0) / lines.length;
    const colTolerance = Math.max(4, avgW * 0.5);
    return indices.sort((a, b) => {
      const ca = rectCenter(lines[a].rect);
      const cb = rectCenter(lines[b].rect);
      if (Math.abs(ca.x - cb.x) > colTolerance) {
        // vertical-rl: rightmost column first
        return cb.x - ca.x;
      }
      if (Math.abs(ca.y - cb.y) > 1) {
        return ca.y - cb.y;
      }
      return a - b;
    });
  }

  const avgH =
    lines.reduce((acc, l) => acc + Math.max(8, l.rect.height), 0) / lines.length;
  const rowTolerance = Math.max(4, avgH * 0.5);
  return indices.sort((a, b) => {
    const ca = rectCenter(lines[a].rect);
    const cb = rectCenter(lines[b].rect);
    if (Math.abs(ca.y - cb.y) > rowTolerance) {
      return ca.y - cb.y;
    }
    if (Math.abs(ca.x - cb.x) > 1) {
      return ca.x - cb.x;
    }
    return a - b;
  });
}

/**
 * Builds an immutable navigation document for Read-Along stepping over
 * horizontal and/or vertical (vertical-rl) hooked or OCR text lines.
 */
export function createWordNav(lines: readonly NavLine[]): WordNavDocument {
  const navigable = lines.filter((line) => line.text.trim().length > 0);
  const wordUnitsByLine = navigable.map((line, idx) =>
    buildWordUnitsForLine(line, idx),
  );
  const charUnitsByLine = navigable.map((line, idx) =>
    buildCharUnitsForLine(line, idx),
  );
  const readingOrder = computeReadingOrder(navigable);
  return {
    lines: navigable,
    readingOrder,
    wordUnitsByLine,
    charUnitsByLine,
  };
}

/**
 * Returns the segmented units for a line in the requested stepping mode.
 */
export function getLineUnits(
  nav: WordNavDocument,
  lineIndex: number,
  mode: StepMode,
): NavUnit[] {
  const list =
    mode === "word"
      ? nav.wordUnitsByLine[lineIndex]
      : nav.charUnitsByLine[lineIndex];
  return list ?? [];
}

/**
 * Creates the initial Read-Along cursor state positioned at the first unit
 * in natural reading order.
 */
export function createInitialWordNavState(
  nav: WordNavDocument,
  mode: StepMode = "word",
): WordNavState {
  if (nav.lines.length === 0) {
    return { lineIndex: 0, charOffset: 0, mode, freeCursor: null };
  }
  const firstLineIndex = nav.readingOrder[0] ?? 0;
  const units = getLineUnits(nav, firstLineIndex, mode);
  const charOffset = units[0]?.charStart ?? 0;
  return {
    lineIndex: firstLineIndex,
    charOffset,
    mode,
    freeCursor: null,
  };
}

/**
 * Resolves the active unit covering `state.charOffset` (or the nearest unit on
 * the current line if `charOffset` falls on skipped punctuation/whitespace).
 */
export function getActiveUnit(
  nav: WordNavDocument,
  state: WordNavState,
): NavUnit | null {
  const units = getLineUnits(nav, state.lineIndex, state.mode);
  if (units.length === 0) return null;

  for (const unit of units) {
    if (
      state.charOffset >= unit.charStart &&
      state.charOffset < unit.charStart + unit.charLength
    ) {
      return unit;
    }
  }

  let best = units[0];
  let bestDist = Infinity;
  for (const unit of units) {
    const dist =
      state.charOffset < unit.charStart
        ? unit.charStart - state.charOffset
        : state.charOffset - (unit.charStart + unit.charLength - 1);
    if (dist < bestDist) {
      bestDist = dist;
      best = unit;
    }
  }
  return best;
}

/**
 * Toggles between `"word"` and `"char"` stepping modes while keeping
 * `charOffset` anchored to the exact same character offset.
 */
export function toggleStepMode(
  nav: WordNavDocument,
  state: WordNavState,
): WordNavState {
  const nextMode: StepMode = state.mode === "word" ? "char" : "word";
  if (nav.lines.length === 0) {
    return { ...state, mode: nextMode };
  }
  const line = nav.lines[state.lineIndex];
  const maxOffset = line ? Math.max(0, Array.from(line.text).length - 1) : 0;
  return {
    ...state,
    mode: nextMode,
    charOffset: Math.max(0, Math.min(maxOffset, state.charOffset)),
  };
}

/**
 * Steps backward (`-1`) or forward (`+1`) by one unit (word or character) in
 * reading order, flowing seamlessly across line/column boundaries.
 */
export function stepUnit(
  nav: WordNavDocument,
  state: WordNavState,
  delta: -1 | 1,
): WordNavState {
  if (nav.lines.length === 0) return state;

  const currentLineUnits = getLineUnits(nav, state.lineIndex, state.mode);
  const active = getActiveUnit(nav, state);

  if (active && currentLineUnits.length > 0) {
    const nextUnitIdx = active.unitIndex + delta;
    if (nextUnitIdx >= 0 && nextUnitIdx < currentLineUnits.length) {
      return {
        ...state,
        charOffset: currentLineUnits[nextUnitIdx].charStart,
        freeCursor: null,
      };
    }
  }

  // Cross into the adjacent line/column in natural reading order.
  const orderPos = nav.readingOrder.indexOf(state.lineIndex);
  const currentPos = orderPos >= 0 ? orderPos : 0;
  const nextPos = currentPos + delta;
  if (nextPos < 0 || nextPos >= nav.readingOrder.length) {
    return state;
  }

  const nextLineIndex = nav.readingOrder[nextPos];
  const nextUnits = getLineUnits(nav, nextLineIndex, state.mode);
  if (nextUnits.length === 0) return state;

  const targetUnit =
    delta > 0 ? nextUnits[0] : nextUnits[nextUnits.length - 1];
  return {
    ...state,
    lineIndex: nextLineIndex,
    charOffset: targetUnit.charStart,
    freeCursor: null,
  };
}

function findUnitMatchingPosition(
  targetLine: NavLine,
  targetUnits: NavUnit[],
  sourceCenter: { x: number; y: number },
  relativeFraction: number,
): NavUnit {
  if (targetUnits.length === 1) return targetUnits[0];

  // Prefer spatial axis alignment (X for horizontal lines, Y for vertical columns)
  // when rects carry meaningful non-degenerate coordinates.
  const hasSpatialExtent = targetLine.vertical
    ? targetLine.rect.height > 1
    : targetLine.rect.width > 1;

  if (hasSpatialExtent) {
    let best = targetUnits[0];
    let bestDist = Infinity;
    for (const unit of targetUnits) {
      const c = rectCenter(unit.rect);
      const dist = targetLine.vertical
        ? Math.abs(c.y - sourceCenter.y)
        : Math.abs(c.x - sourceCenter.x);
      if (dist < bestDist) {
        bestDist = dist;
        best = unit;
      }
    }
    return best;
  }

  const approxIdx = Math.round(relativeFraction * (targetUnits.length - 1));
  return targetUnits[Math.max(0, Math.min(targetUnits.length - 1, approxIdx))];
}

/**
 * Moves to the adjacent line (horizontal: ▲/▼) or adjacent column
 * (vertical-rl: previous column right `-1`, next column left `+1`),
 * preserving nearest spatial/relative position along the line.
 */
export function stepLine(
  nav: WordNavDocument,
  state: WordNavState,
  delta: -1 | 1,
): WordNavState {
  if (nav.lines.length <= 1) return state;

  const currentLine = nav.lines[state.lineIndex];
  if (!currentLine) return state;

  const active = getActiveUnit(nav, state);
  const currentUnits = getLineUnits(nav, state.lineIndex, state.mode);
  const sourceCenter = active
    ? rectCenter(active.rect)
    : rectCenter(currentLine.rect);
  const relativeFraction =
    active && currentUnits.length > 1
      ? active.unitIndex / (currentUnits.length - 1)
      : 0;

  let nextLineIndex: number | null = null;
  const curCenter = rectCenter(currentLine.rect);

  // Try spatial neighbor along the cross-line axis first.
  let bestScore = Infinity;
  for (let i = 0; i < nav.lines.length; i += 1) {
    if (i === state.lineIndex) continue;
    const cand = nav.lines[i];
    const c = rectCenter(cand.rect);
    if (currentLine.vertical) {
      // vertical-rl: delta +1 = next column to the LEFT (smaller X), delta -1 = previous column to the RIGHT (larger X)
      const dx = delta > 0 ? curCenter.x - c.x : c.x - curCenter.x;
      if (dx <= 1) continue;
      const dy = Math.abs(c.y - curCenter.y);
      const score = dx + dy * 0.25;
      if (score < bestScore) {
        bestScore = score;
        nextLineIndex = i;
      }
    } else {
      // horizontal: delta +1 = line BELOW (larger Y), delta -1 = line ABOVE (smaller Y)
      const dy = delta > 0 ? c.y - curCenter.y : curCenter.y - c.y;
      if (dy <= 1) continue;
      const dx = Math.abs(c.x - curCenter.x);
      const score = dy + dx * 0.25;
      if (score < bestScore) {
        bestScore = score;
        nextLineIndex = i;
      }
    }
  }

  // Fallback to readingOrder index when rects overlap/are degenerate.
  if (nextLineIndex === null) {
    const orderPos = nav.readingOrder.indexOf(state.lineIndex);
    const nextPos = (orderPos >= 0 ? orderPos : 0) + delta;
    if (nextPos < 0 || nextPos >= nav.readingOrder.length) {
      return state;
    }
    nextLineIndex = nav.readingOrder[nextPos];
  }

  const targetLine = nav.lines[nextLineIndex];
  const targetUnits = getLineUnits(nav, nextLineIndex, state.mode);
  if (!targetLine || targetUnits.length === 0) return state;

  const matched = findUnitMatchingPosition(
    targetLine,
    targetUnits,
    sourceCenter,
    relativeFraction,
  );
  return {
    ...state,
    lineIndex: nextLineIndex,
    charOffset: matched.charStart,
    freeCursor: null,
  };
}

/**
 * Maps a 4-way D-pad direction directly to orientation-aware stepping:
 * - Horizontal lines: ◀/▶ step units, ▲/▼ step lines.
 * - Vertical (vertical-rl) columns: ▲/▼ step units along the column,
 *   ◀ moves to the next column (left) and ▶ moves to the previous column (right).
 */
export function stepDirection(
  nav: WordNavDocument,
  state: WordNavState,
  direction: NavDirection,
): WordNavState {
  const line = nav.lines[state.lineIndex];
  if (!line) return state;

  if (line.vertical) {
    switch (direction) {
      case "up":
        return stepUnit(nav, state, -1);
      case "down":
        return stepUnit(nav, state, 1);
      case "left":
        return stepLine(nav, state, 1);
      case "right":
        return stepLine(nav, state, -1);
    }
  }

  switch (direction) {
    case "left":
      return stepUnit(nav, state, -1);
    case "right":
      return stepUnit(nav, state, 1);
    case "up":
      return stepLine(nav, state, -1);
    case "down":
      return stepLine(nav, state, 1);
  }
}

function pointToRectDistance(px: number, py: number, r: NavRect): number {
  const clampedX = Math.max(r.x, Math.min(px, r.x + r.width));
  const clampedY = Math.max(r.y, Math.min(py, r.y + r.height));
  return Math.hypot(px - clampedX, py - clampedY);
}

/**
 * Finds the navigable unit closest to (or containing) viewport point `(x, y)`.
 */
export function findNearestUnitAtPoint(
  nav: WordNavDocument,
  x: number,
  y: number,
  mode: StepMode,
): NearestUnitHit | null {
  let bestHit: NearestUnitHit | null = null;
  let bestCenterDist = Infinity;

  for (let lineIndex = 0; lineIndex < nav.lines.length; lineIndex += 1) {
    const units = getLineUnits(nav, lineIndex, mode);
    for (const unit of units) {
      const dist = pointToRectDistance(x, y, unit.rect);
      const c = rectCenter(unit.rect);
      const centerDist = Math.hypot(x - c.x, y - c.y);
      if (
        bestHit === null ||
        dist < bestHit.distance - 1e-6 ||
        (Math.abs(dist - bestHit.distance) <= 1e-6 && centerDist < bestCenterDist)
      ) {
        bestHit = { lineIndex, unit, distance: dist };
        bestCenterDist = centerDist;
      }
    }
  }

  return bestHit;
}

/**
 * Advances the left-stick free cursor by `(dx, dy)` within `viewport` and snaps
 * the active line/word/char to the nearest unit under the cursor.
 */
export function moveFreeCursor(
  nav: WordNavDocument,
  state: WordNavState,
  dx: number,
  dy: number,
  viewport: { width: number; height: number },
): WordNavState {
  const vpW = Math.max(1, viewport.width);
  const vpH = Math.max(1, viewport.height);
  const active = getActiveUnit(nav, state);
  const origin =
    state.freeCursor ??
    (active
      ? rectCenter(active.rect)
      : nav.lines[state.lineIndex]
        ? rectCenter(nav.lines[state.lineIndex].rect)
        : { x: vpW / 2, y: vpH / 2 });

  const nextX = Math.max(0, Math.min(vpW, origin.x + dx));
  const nextY = Math.max(0, Math.min(vpH, origin.y + dy));
  const hit = findNearestUnitAtPoint(nav, nextX, nextY, state.mode);

  if (!hit) {
    return {
      ...state,
      freeCursor: { x: nextX, y: nextY },
    };
  }

  return {
    ...state,
    lineIndex: hit.lineIndex,
    charOffset: hit.unit.charStart,
    freeCursor: { x: nextX, y: nextY },
  };
}

/**
 * Builds the Hachidori lookup payload from the current Read-Along cursor.
 * Slices the line suffix starting at the active offset so Hachidori performs
 * longest-prefix matching just like mouse hover lookup.
 */
export function buildLookupQueryFromCursor(
  nav: WordNavDocument,
  state: WordNavState,
  maxChars = 24,
): LookupQueryFromCursor | null {
  const line = nav.lines[state.lineIndex];
  if (!line) return null;

  const activeUnit = getActiveUnit(nav, state);
  const effectiveOffset =
    state.mode === "char"
      ? state.charOffset
      : (activeUnit?.charStart ?? state.charOffset);

  const query = sliceOverlayLookupText(line.text, effectiveOffset, maxChars);
  if (!query) return null;

  return {
    query,
    sentence: line.text,
    charOffset: effectiveOffset,
    matchedLength: activeUnit?.charLength ?? 1,
    lineIndex: state.lineIndex,
    boxIndex: line.boxIndex,
    source: line.source,
    unitRect: activeUnit?.rect ?? line.rect,
    lineRect: line.rect,
  };
}
