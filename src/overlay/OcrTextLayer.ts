import { normalizeForMatch } from "../play/hookAlign";
import {
  computeLetterboxViewport,
  mapNormalizedRectToViewport,
  mapOcrLineToViewport,
  type LetterboxViewport,
  type Rect,
} from "../play/ocr/boxes";
import { groupLinesIntoBlocks } from "../play/ocr/lineBoxes";
import type {
  BoxSurface,
  CardLook,
  GlyphAlignmentSpan,
  NormalizedRect,
  OcrBlock,
  OcrEngineId,
  OcrLine,
  OverlayConfig,
  OverlayStateSnapshot,
} from "../services/types";

export const OCR_LOOKAHEAD_BOX_COUNT = 10;
export const DEFAULT_OCR_SCAN_SLICE_CHARS = 32;
export const HOOK_CARD_OVERLAP_THRESHOLD = 0.35;

export type OcrBoxOrientation = "horizontal" | "vertical";

export interface OcrAppliedMatch {
  boxIndex: number;
  charOffset: number;
  matchLength: number;
  matchedText: string;
  swallowedBoxIndices: number[];
}

export interface OcrHitTestResult {
  boxIndex: number;
  targetId: string;
  charOffset: number;
  query: string;
  sentence: string;
  range: Range | null;
}

export interface OcrReconcileBoxInput {
  text: string;
  rect?: Rect;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  sourceLineIndex?: number | null;
  sourceLineIndices?: number[];
}

export interface ReconcileOcrBoxesInput<
  T extends OcrReconcileBoxInput = OcrReconcileBoxInput,
> {
  boxes: T[];
  hookText: string;
  hookSessionActive: boolean;
  ocrOtherText: boolean;
  autoAlign: boolean;
  cardVisible: boolean;
  hookCardRect?: Rect | null;
  alignedSpans?: GlyphAlignmentSpan[];
}

export interface ReconciledOcrBox<
  T extends OcrReconcileBoxInput = OcrReconcileBoxInput,
> {
  item: T;
  text: string;
  rect: Rect;
  hookEnhanced: boolean;
  isDialogue: boolean;
}

export interface OcrTextLayerUpdateInput {
  snapshot: OverlayStateSnapshot;
  /** Whether to fall back to `snapshot.alignedSpans` when `ocrLines` is empty. */
  allowAlignedFallback?: boolean;
  /** Optional explicit container dimensions (useful for tests & resize observers). */
  viewportWidth?: number;
  viewportHeight?: number;
  /** Whether a texthooker/clipboard/websocket hook session is active (not pure OCR). */
  hookSessionActive?: boolean;
  /** Whether OCR of non-dialogue on-screen text (menus, choices, HUDs) is enabled alongside hooking. */
  ocrOtherText?: boolean;
  /** Exact hooked dialogue text (defaults to `snapshot.currentText`). */
  hookText?: string;
  /** Whether the Hook Card is currently visible on screen. */
  hookCardVisible?: boolean;
  /** Current Hook Card rect in viewport pixels (for overlap suppression vs enhancement). */
  hookCardRect?: Rect | null;
}

export interface OcrTextLayerCallbacks {
  onAutoOcrPauseChange?: (paused: boolean) => void;
  onPointerTargetChange?: (
    targetId: string | null,
    hit: OcrHitTestResult | null,
  ) => void;
  onBoxLookup?: (hit: OcrHitTestResult, event: MouseEvent) => void;
  onDomMutated?: () => void;
}

interface CandidateOcrItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  surface: BoxSurface | null;
  constituentLines?: OcrLine[];
  sourceLineIndices?: number[];
}

interface RenderedOcrBox {
  boxIndex: number;
  targetId: string;
  text: string;
  chars: string[];
  baseLookaheadText: string;
  rect: Rect;
  orientation: OcrBoxOrientation;
  fontSizePx: number;
  autoBold: boolean;
  surface: BoxSurface | null;
  tone: "light" | "dark";
  boxEl: HTMLDivElement;
  textSpanEl: HTMLSpanElement;
  lookaheadSpanEl: HTMLSpanElement;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function computeLowerMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

export function detectOcrBoxOrientation(
  rect: Pick<Rect, "width" | "height">,
  text: string,
  constituentLines?: OcrLine[],
): OcrBoxOrientation {
  if (constituentLines && constituentLines.length > 1) {
    let verticalVotes = 0;
    for (const line of constituentLines) {
      const len = Array.from(line.text.trim()).length;
      const ratio = len >= 2 ? 1.35 : 1.6;
      if (line.height > line.width * ratio) {
        verticalVotes += 1;
      }
    }
    if (verticalVotes > constituentLines.length / 2) {
      return "vertical";
    }
  }
  const charCount = Array.from(text.trim()).length;
  if (charCount >= 2) {
    return rect.height > rect.width * 1.35 ? "vertical" : "horizontal";
  }
  return rect.height > rect.width * 1.6 ? "vertical" : "horizontal";
}

function sortCandidatesInReadingOrder<
  T extends { rect: Rect; orientation: OcrBoxOrientation },
>(items: T[]): T[] {
  if (items.length <= 1) return [...items];

  let verticalVotes = 0;
  for (const item of items) {
    if (item.orientation === "vertical") {
      verticalVotes += 1;
    }
  }
  const dominant: OcrBoxOrientation =
    verticalVotes > items.length / 2 ? "vertical" : "horizontal";
  const copy = [...items];

  if (dominant === "vertical") {
    const medianWidth = computeLowerMedian(copy.map((i) => i.rect.width)) || 16;
    const colSnap = Math.max(4, medianWidth * 0.6);
    copy.sort((a, b) => {
      const aCx = a.rect.x + a.rect.width / 2;
      const bCx = b.rect.x + b.rect.width / 2;
      if (Math.abs(bCx - aCx) > colSnap) {
        return bCx - aCx; // Right-to-left columns
      }
      return a.rect.y - b.rect.y; // Top-to-bottom within column
    });
    return copy;
  }

  const medianHeight = computeLowerMedian(copy.map((i) => i.rect.height)) || 16;
  const rowSnap = Math.max(4, medianHeight * 0.6);
  copy.sort((a, b) => {
    const aCy = a.rect.y + a.rect.height / 2;
    const bCy = b.rect.y + b.rect.height / 2;
    if (Math.abs(aCy - bCy) > rowSnap) {
      return aCy - bCy; // Top-to-bottom rows
    }
    return a.rect.x - b.rect.x; // Left-to-right within row
  });
  return copy;
}

function unionLinesRect(lines: OcrLine[]): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const line of lines) {
    minX = Math.min(minX, line.x);
    minY = Math.min(minY, line.y);
    maxX = Math.max(maxX, line.x + line.width);
    maxY = Math.max(maxY, line.y + line.height);
  }
  return {
    x: Number.isFinite(minX) ? minX : 0,
    y: Number.isFinite(minY) ? minY : 0,
    width: Number.isFinite(maxX - minX) ? Math.max(0, maxX - minX) : 0,
    height: Number.isFinite(maxY - minY) ? Math.max(0, maxY - minY) : 0,
  };
}

function blockToCandidate(
  block: OcrBlock,
  lineIndexLookup?: Map<OcrLine, number>,
): CandidateOcrItem | null {
  const cleanText = block.text.replace(/\r?\n/g, "").trim();
  if (!cleanText) return null;

  let x = block.bbox[0];
  let y = block.bbox[1];
  let width = Math.max(0, block.bbox[2] - block.bbox[0]);
  let height = Math.max(0, block.bbox[3] - block.bbox[1]);

  if ((width <= 0 || height <= 0) && block.lines.length > 0) {
    const u = unionLinesRect(block.lines);
    x = u.x;
    y = u.y;
    width = u.width;
    height = u.height;
  }
  if (width <= 0 || height <= 0) return null;

  const surface =
    block.surface ?? block.lines.find((l) => l.surface)?.surface ?? null;

  const sourceLineIndices: number[] = [];
  if (lineIndexLookup) {
    for (const line of block.lines) {
      const idx = lineIndexLookup.get(line);
      if (idx !== undefined) sourceLineIndices.push(idx);
    }
  }

  return {
    text: cleanText,
    x,
    y,
    width,
    height,
    confidence:
      block.lines.length > 0
        ? block.lines.reduce((acc, l) => acc + l.confidence, 0) /
          block.lines.length
        : 1,
    surface,
    constituentLines: block.lines.length > 0 ? block.lines : undefined,
    sourceLineIndices:
      sourceLineIndices.length > 0 ? sourceLineIndices : undefined,
  };
}

function lineToCandidate(
  line: OcrLine | GlyphAlignmentSpan,
  fallbackIndex?: number,
): CandidateOcrItem | null {
  const cleanText = line.text.replace(/\r?\n/g, "").trim();
  if (!cleanText || line.width <= 0 || line.height <= 0) return null;
  const sourceIdx =
    "sourceLineIndex" in line && typeof line.sourceLineIndex === "number"
      ? line.sourceLineIndex
      : fallbackIndex;
  return {
    text: cleanText,
    x: line.x,
    y: line.y,
    width: line.width,
    height: line.height,
    confidence: line.confidence,
    surface: line.surface ?? null,
    sourceLineIndices: sourceIdx !== undefined ? [sourceIdx] : undefined,
  };
}

function extractCandidates(
  snapshot: OverlayStateSnapshot,
  allowAlignedFallback: boolean,
): CandidateOcrItem[] {
  if (!snapshot.visible) return [];

  const lineIndexLookup = new Map<OcrLine, number>();
  if (snapshot.ocrLines) {
    snapshot.ocrLines.forEach((line, idx) => {
      lineIndexLookup.set(line, idx);
    });
  }

  if (snapshot.config.groupTextRegions) {
    if (snapshot.ocrBlocks && snapshot.ocrBlocks.length > 0) {
      return snapshot.ocrBlocks
        .map((block) => blockToCandidate(block, lineIndexLookup))
        .filter((b): b is CandidateOcrItem => b !== null);
    }
    if (snapshot.ocrLines && snapshot.ocrLines.length > 0) {
      const grouped = groupLinesIntoBlocks(snapshot.ocrLines);
      return grouped
        .map((g): CandidateOcrItem | null => {
          const cleanText = g.text.replace(/\r?\n/g, "").trim();
          if (!cleanText || g.bounds.width <= 0 || g.bounds.height <= 0) {
            return null;
          }
          const surface = g.lines.find((l) => l.surface)?.surface ?? null;
          const sourceLineIndices = g.lines
            .map((l) => lineIndexLookup.get(l))
            .filter((idx): idx is number => idx !== undefined);
          return {
            text: cleanText,
            x: g.bounds.x,
            y: g.bounds.y,
            width: g.bounds.width,
            height: g.bounds.height,
            confidence: 1,
            surface,
            constituentLines: g.lines,
            sourceLineIndices:
              sourceLineIndices.length > 0 ? sourceLineIndices : undefined,
          };
        })
        .filter((b): b is CandidateOcrItem => b !== null);
    }
  }

  if (snapshot.ocrLines && snapshot.ocrLines.length > 0) {
    return snapshot.ocrLines
      .map((line, idx) => lineToCandidate(line, idx))
      .filter((b): b is CandidateOcrItem => b !== null);
  }

  if (allowAlignedFallback && snapshot.alignedSpans.length > 0) {
    return snapshot.alignedSpans
      .map((span) => lineToCandidate(span))
      .filter((b): b is CandidateOcrItem => b !== null);
  }

  return [];
}

function getReconcileBoxRect(box: OcrReconcileBoxInput): Rect {
  if (box.rect) {
    return box.rect;
  }
  return {
    x: box.x ?? 0,
    y: box.y ?? 0,
    width: box.width ?? 0,
    height: box.height ?? 0,
  };
}

function computeIntersectionArea(a: Rect, b: Rect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function computeBoxOverlapFraction(box: Rect, cover: Rect): number {
  const area = box.width * box.height;
  if (area <= 0 || cover.width <= 0 || cover.height <= 0) return 0;
  return computeIntersectionArea(box, cover) / area;
}

function computeLcsLength(a: string[], b: string[]): number {
  const n = Math.min(a.length, 400);
  const m = Math.min(b.length, 400);
  if (n === 0 || m === 0) return 0;
  let prev = new Uint16Array(m + 1);
  let curr = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    const ch = a[i - 1];
    for (let j = 1; j <= m; j += 1) {
      if (ch === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[m];
}

function hasHighDialogueTextOverlap(
  ocrText: string,
  normHook: string,
  hookChars: string[],
): boolean {
  if (!normHook) return false;
  const normBox = normalizeForMatch(ocrText);
  if (!normBox) return false;
  if (normBox === normHook) return true;

  const boxChars = Array.from(normBox);
  if (boxChars.length >= 2) {
    if (normHook.includes(normBox) || normBox.includes(normHook)) {
      return true;
    }
  } else {
    return false;
  }

  if (boxChars.length < 3) {
    return false;
  }

  const lcs = computeLcsLength(boxChars, hookChars);
  if (lcs >= 3 && lcs / boxChars.length >= 0.6) {
    return true;
  }
  if (boxChars.length === 3 && lcs === 2 && hookChars.length <= 5) {
    return true;
  }
  return false;
}

function matchAlignedSpan(
  box: OcrReconcileBoxInput,
  rect: Rect,
  alignedSpans: GlyphAlignmentSpan[],
): GlyphAlignmentSpan | null {
  if (alignedSpans.length === 0) return null;

  const indices = new Set<number>();
  if (typeof box.sourceLineIndex === "number") {
    indices.add(box.sourceLineIndex);
  }
  if (box.sourceLineIndices) {
    for (const idx of box.sourceLineIndices) {
      indices.add(idx);
    }
  }

  if (indices.size > 0) {
    for (const span of alignedSpans) {
      if (indices.has(span.sourceLineIndex)) {
        return span;
      }
    }
  }

  for (const span of alignedSpans) {
    if (span.width <= 0 || span.height <= 0) continue;
    const spanRect: Rect = {
      x: span.x,
      y: span.y,
      width: span.width,
      height: span.height,
    };
    const boxRatio = computeBoxOverlapFraction(rect, spanRect);
    const spanRatio = computeBoxOverlapFraction(spanRect, rect);
    if (boxRatio >= 0.45 || spanRatio >= 0.45) {
      return span;
    }
  }

  return null;
}

function distributeHookTextAcrossBoxes(
  hookText: string,
  dialogueEntries: Array<{
    text: string;
    matchedSpan: GlyphAlignmentSpan | null;
  }>,
): string[] {
  const count = dialogueEntries.length;
  if (count === 0) return [];

  const trimmedHook = hookText.trim();
  const compactHook = trimmedHook.replace(/\r?\n/g, "");
  if (!compactHook) {
    return dialogueEntries.map((entry) => entry.text);
  }

  if (count === 1) {
    return [compactHook];
  }

  const explicitLines = trimmedHook
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (explicitLines.length === count) {
    return explicitLines;
  }

  // If every dialogue box mapped cleanly to an aligned span whose combined text
  // matches the exact hooked text, preserve those exact aligned line splits.
  const allMatchedSpans = dialogueEntries.every(
    (entry) => entry.matchedSpan !== null && entry.matchedSpan.text.length > 0,
  );
  if (allMatchedSpans) {
    const spanTexts = dialogueEntries.map((entry) =>
      entry.matchedSpan!.text.replace(/\r?\n/g, "").trim(),
    );
    if (spanTexts.join("") === compactHook) {
      return spanTexts;
    }
  }

  const hookChars = Array.from(compactHook);
  const totalChars = hookChars.length;
  const weights = dialogueEntries.map((entry) =>
    Math.max(1, Array.from(entry.text.trim()).length),
  );
  const totalWeight = Math.max(
    1,
    weights.reduce((acc, w) => acc + w, 0),
  );

  const distributed: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const isLast = i + 1 === count;
    const remaining = Math.max(0, totalChars - cursor);
    let take: number;
    if (isLast) {
      take = remaining;
    } else if (remaining === 0) {
      take = 0;
    } else {
      take = Math.min(
        remaining,
        Math.max(1, Math.round((totalChars * weights[i]) / totalWeight)),
      );
    }
    distributed.push(hookChars.slice(cursor, cursor + take).join(""));
    cursor += take;
  }
  return distributed;
}

/**
 * Pure reconciliation helper for "OCR Other Text" layering & hooked dialogue substitution.
 *
 * - Pure OCR (`!hookSessionActive`): returns all boxes untouched (`hookEnhanced: false`).
 * - Hook session with `!ocrOtherText`: suppresses all OCR boxes (`[]`) so only the Hook Card renders.
 * - Hook session with `ocrOtherText`:
 *   - Keeps non-dialogue OCR boxes (menus, choices, HUDs) visible beneath the Hook Card.
 *   - Identifies dialogue OCR boxes via `alignedSpans` (`sourceLineIndex` or geometric overlap)
 *     or high normalized text overlap with `hookText`.
 *   - Suppresses duplicate dialogue OCR boxes covered by a visible Hook Card (`autoAlign` ON or
 *     overlapping `hookCardRect`).
 *   - When `autoAlign` is OFF (or the Hook Card is hidden / moved away so `hookCardRect` does not
 *     substantially overlap the dialogue OCR boxes), substitutes exact `hookText` characters
 *     across those dialogue OCR boxes while preserving their original screen rects and marking
 *     `hookEnhanced: true`.
 */
export function reconcileOcrBoxesWithHook<
  T extends OcrReconcileBoxInput = OcrReconcileBoxInput,
>(input: ReconcileOcrBoxesInput<T>): ReconciledOcrBox<T>[] {
  const {
    boxes,
    hookText,
    hookSessionActive,
    ocrOtherText,
    autoAlign,
    cardVisible,
    hookCardRect = null,
    alignedSpans = [],
  } = input;

  if (!hookSessionActive) {
    return boxes.map((item) => ({
      item,
      text: item.text,
      rect: getReconcileBoxRect(item),
      hookEnhanced: false,
      isDialogue: false,
    }));
  }

  if (!ocrOtherText) {
    return [];
  }

  if (boxes.length === 0) {
    return [];
  }

  const trimmedHook = hookText.trim();
  const normHook = normalizeForMatch(trimmedHook);
  const hookChars = Array.from(normHook);

  const annotated = boxes.map((item) => {
    const rect = getReconcileBoxRect(item);
    const matchedSpan = matchAlignedSpan(item, rect, alignedSpans);
    const textMatches = hasHighDialogueTextOverlap(
      item.text,
      normHook,
      hookChars,
    );
    const isDialogue = matchedSpan !== null || textMatches;

    let coveredByCard = false;
    if (isDialogue && cardVisible) {
      if (hookCardRect && hookCardRect.width > 0 && hookCardRect.height > 0) {
        coveredByCard =
          computeBoxOverlapFraction(rect, hookCardRect) >=
          HOOK_CARD_OVERLAP_THRESHOLD;
      } else {
        // When card rect is not explicitly supplied, autoAlign ON means the visible
        // Hook Card sits directly over the dialogue boxes; autoAlign OFF means it is
        // parked elsewhere by the user.
        coveredByCard = autoAlign;
      }
    }

    return {
      item,
      rect,
      matchedSpan,
      isDialogue,
      coveredByCard,
    };
  });

  const dialogueIndices: number[] = [];
  let anyDialogueCovered = false;
  for (let i = 0; i < annotated.length; i += 1) {
    if (annotated[i].isDialogue) {
      dialogueIndices.push(i);
      if (annotated[i].coveredByCard) {
        anyDialogueCovered = true;
      }
    }
  }

  const shouldEnhanceDialogue =
    dialogueIndices.length > 0 &&
    !anyDialogueCovered &&
    trimmedHook.length > 0 &&
    (!autoAlign || !cardVisible);

  const enhancedTextByIndex = new Map<number, string>();
  if (shouldEnhanceDialogue) {
    const distributed = distributeHookTextAcrossBoxes(
      trimmedHook,
      dialogueIndices.map((idx) => ({
        text: annotated[idx].item.text,
        matchedSpan: annotated[idx].matchedSpan,
      })),
    );
    dialogueIndices.forEach((boxIdx, i) => {
      enhancedTextByIndex.set(boxIdx, distributed[i] ?? "");
    });
  }

  const out: ReconciledOcrBox<T>[] = [];
  for (let i = 0; i < annotated.length; i += 1) {
    const entry = annotated[i];
    if (entry.isDialogue && entry.coveredByCard) {
      continue;
    }

    if (shouldEnhanceDialogue && enhancedTextByIndex.has(i)) {
      const enhancedText = enhancedTextByIndex.get(i) ?? "";
      if (!enhancedText) {
        continue;
      }
      out.push({
        item: entry.item,
        text: enhancedText,
        rect: entry.rect,
        hookEnhanced: true,
        isDialogue: true,
      });
      continue;
    }

    out.push({
      item: entry.item,
      text: entry.item.text,
      rect: entry.rect,
      hookEnhanced: false,
      isDialogue: entry.isDialogue,
    });
  }

  return out;
}

function utf16OffsetToCodePointOffset(str: string, utf16Offset: number): number {
  const clamped = clamp(Math.floor(utf16Offset), 0, str.length);
  return Array.from(str.slice(0, clamped)).length;
}

function codePointOffsetToUtf16Offset(
  chars: string[],
  codePointOffset: number,
): number {
  const clamped = clamp(Math.floor(codePointOffset), 0, chars.length);
  let utf16 = 0;
  for (let i = 0; i < clamped; i += 1) {
    utf16 += chars[i].length;
  }
  return utf16;
}

/**
 * Imperative plain-DOM OCR text renderer mounted at `#kyaru-ocr-words.kyaru-ocr-stage`.
 *
 * Keeps live DOM `Text` nodes and selection `Range`s completely isolated from
 * unrelated React re-renders and buffers incoming Auto-OCR snapshots while the
 * pointer is hovering an OCR box or a dictionary lookup popup is open.
 */
export class OcrTextLayer {
  readonly stageEl: HTMLElement;
  private readonly callbacks: OcrTextLayerCallbacks;

  private boxes: RenderedOcrBox[] = [];
  private activeMatch: OcrAppliedMatch | null = null;
  private shimmerEl: HTMLDivElement | null = null;
  private regionOutlineEl: HTMLDivElement | null = null;

  private domHoveredBoxIndex: number | null = null;
  private syntheticHoveredBoxIndex: number | null = null;
  private lastHoverHits = new Map<string, OcrHitTestResult>();
  private popupOpen = false;
  private autoOcrPaused = false;

  private pendingInput: OcrTextLayerUpdateInput | null = null;
  private lastBoxesSignature = "";
  private disposed = false;

  constructor(stageEl: HTMLElement, callbacks: OcrTextLayerCallbacks = {}) {
    this.stageEl = stageEl;
    this.callbacks = callbacks;

    if (!this.stageEl.id) {
      this.stageEl.id = "kyaru-ocr-words";
    }
    this.stageEl.classList.add("kyaru-ocr-stage");
  }

  get isAutoOcrPaused(): boolean {
    return this.autoOcrPaused;
  }

  get hasPendingUpdate(): boolean {
    return this.pendingInput !== null;
  }

  getRenderedBoxCount(): number {
    return this.boxes.length;
  }

  getActiveMatch(): OcrAppliedMatch | null {
    return this.activeMatch;
  }

  getLastHitForTarget(targetId: string): OcrHitTestResult | null {
    const cached = this.lastHoverHits.get(targetId);
    if (cached) return cached;
    const match = /^ocr-box-(\d+)$/.exec(targetId);
    if (!match) return null;
    const boxIndex = Number(match[1]);
    return this.buildHitAt(boxIndex, 0);
  }

  setPopupOpen(open: boolean): void {
    if (this.popupOpen === open) return;
    this.popupOpen = open;
    this.syncAutoOcrPauseAndFlush();
  }

  setSyntheticPointerHover(
    boxIndex: number | null,
    charOffset = 0,
  ): OcrHitTestResult | null {
    const validIndex =
      boxIndex !== null && boxIndex >= 0 && boxIndex < this.boxes.length
        ? boxIndex
        : null;
    this.syntheticHoveredBoxIndex = validIndex;
    let hit: OcrHitTestResult | null = null;
    if (validIndex !== null) {
      hit = this.buildHitAt(validIndex, charOffset);
      if (hit) {
        this.lastHoverHits.set(hit.targetId, hit);
      }
    }
    this.syncAutoOcrPauseAndFlush();
    return hit;
  }

  setHoveredTargetId(targetId: string | null): void {
    for (const box of this.boxes) {
      if (targetId !== null && box.targetId === targetId) {
        box.boxEl.setAttribute("data-hover", "true");
      } else {
        box.boxEl.removeAttribute("data-hover");
      }
    }
  }

  update(input: OcrTextLayerUpdateInput): void {
    if (this.disposed) return;

    if (!input.snapshot.visible) {
      this.pendingInput = null;
      this.domHoveredBoxIndex = null;
      this.syntheticHoveredBoxIndex = null;
      this.applyUpdateImmediate(input);
      this.syncAutoOcrPauseAndFlush();
      return;
    }

    if (this.autoOcrPaused) {
      this.pendingInput = input;
      return;
    }

    this.applyUpdateImmediate(input);
  }

  applyMatch(
    boxIndex: number,
    charOffset: number,
    matchLength: number,
  ): OcrAppliedMatch | null {
    if (
      this.disposed ||
      boxIndex < 0 ||
      boxIndex >= this.boxes.length ||
      !Number.isFinite(matchLength) ||
      matchLength <= 0
    ) {
      this.clearMatch();
      return null;
    }

    this.clearMatchInternal(false);

    const startBox = this.boxes[boxIndex];
    const ownChars = startBox.chars;
    const startOffset = clamp(Math.floor(charOffset), 0, ownChars.length);
    const totalLen = Math.floor(matchLength);
    if (startOffset >= ownChars.length || totalLen <= 0) {
      this.callbacks.onDomMutated?.();
      return null;
    }

    const beforeText = ownChars.slice(0, startOffset).join("");
    const ownTake = Math.min(totalLen, ownChars.length - startOffset);
    const matchedParts: string[] = [
      ownChars.slice(startOffset, startOffset + ownTake).join(""),
    ];

    let remaining = totalLen - ownTake;
    let afterText = ownChars.slice(startOffset + ownTake).join("");
    const swallowedBoxIndices: number[] = [];

    if (remaining > 0) {
      afterText = "";
      for (let j = boxIndex + 1; j < this.boxes.length && remaining > 0; j += 1) {
        const nextChars = this.boxes[j].chars;
        if (nextChars.length === 0) continue;
        const takeJ = Math.min(remaining, nextChars.length);
        matchedParts.push(nextChars.slice(0, takeJ).join(""));
        swallowedBoxIndices.push(j);
        remaining -= takeJ;
        if (remaining === 0) {
          afterText = nextChars.slice(takeJ).join("");
        }
      }
    }

    const matchedText = matchedParts.join("");
    const doc = this.stageEl.ownerDocument;

    startBox.textSpanEl.textContent = "";
    if (beforeText.length > 0) {
      startBox.textSpanEl.appendChild(doc.createTextNode(beforeText));
    }
    const matchSpan = doc.createElement("span");
    matchSpan.className = "kyaru-ocr-match";
    matchSpan.textContent = matchedText;
    startBox.textSpanEl.appendChild(matchSpan);
    if (afterText.length > 0) {
      startBox.textSpanEl.appendChild(doc.createTextNode(afterText));
    }

    if (swallowedBoxIndices.length > 0) {
      startBox.boxEl.setAttribute("data-expanded", "true");
      const lastSwallowed = swallowedBoxIndices[swallowedBoxIndices.length - 1];
      startBox.lookaheadSpanEl.textContent = this.boxes
        .slice(
          lastSwallowed + 1,
          lastSwallowed + 1 + OCR_LOOKAHEAD_BOX_COUNT,
        )
        .map((b) => b.text)
        .join("");
      for (const swIdx of swallowedBoxIndices) {
        const swBox = this.boxes[swIdx];
        swBox.boxEl.setAttribute("data-swallowed", "true");
        swBox.boxEl.removeAttribute("data-overlay-hit");
      }
    } else {
      startBox.boxEl.removeAttribute("data-expanded");
    }

    this.activeMatch = {
      boxIndex,
      charOffset: startOffset,
      matchLength: Array.from(matchedText).length,
      matchedText,
      swallowedBoxIndices,
    };
    this.callbacks.onDomMutated?.();
    return this.activeMatch;
  }

  clearMatch(): void {
    this.clearMatchInternal(true);
  }

  hitTestPoint(clientX: number, clientY: number): OcrHitTestResult | null {
    if (
      !Number.isFinite(clientX) ||
      !Number.isFinite(clientY) ||
      this.boxes.length === 0
    ) {
      return null;
    }

    const hitBox = this.findBoxContainingPoint(clientX, clientY);
    if (!hitBox) return null;
    return this.hitTestWithinBox(hitBox.boxIndex, clientX, clientY);
  }

  hitTestWithinBox(
    boxIndex: number,
    clientX: number,
    clientY: number,
  ): OcrHitTestResult | null {
    if (boxIndex < 0 || boxIndex >= this.boxes.length) return null;
    const hitBox = this.boxes[boxIndex];
    if (hitBox.boxEl.getAttribute("data-swallowed") === "true") return null;

    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      const doc = this.stageEl.ownerDocument as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
      };

      if (typeof doc.caretPositionFromPoint === "function") {
        const pos = doc.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          const resolved = this.resolveCaretNodeOffset(
            pos.offsetNode,
            pos.offset,
            hitBox,
          );
          if (resolved) return resolved;
        }
      }

      if (typeof doc.caretRangeFromPoint === "function") {
        const range = doc.caretRangeFromPoint(clientX, clientY);
        if (range) {
          const resolved = this.resolveCaretNodeOffset(
            range.startContainer,
            range.startOffset,
            hitBox,
          );
          if (resolved) return resolved;
        }
      }

      const domRect = hitBox.boxEl.getBoundingClientRect();
      const useDomRect = domRect.width > 0 && domRect.height > 0;
      const left = useDomRect ? domRect.left : hitBox.rect.x;
      const top = useDomRect ? domRect.top : hitBox.rect.y;
      const width = useDomRect ? domRect.width : hitBox.rect.width;
      const height = useDomRect ? domRect.height : hitBox.rect.height;

      if (
        clientX >= left &&
        clientX <= left + width &&
        clientY >= top &&
        clientY <= top + height
      ) {
        const charCount = Math.max(1, hitBox.chars.length);
        const rel =
          hitBox.orientation === "vertical"
            ? (clientY - top) / Math.max(1, height)
            : (clientX - left) / Math.max(1, width);
        const charOffset = clamp(Math.floor(rel * charCount), 0, charCount - 1);
        return this.buildHitAt(boxIndex, charOffset);
      }
    }

    return this.buildHitAt(boxIndex, 0);
  }

  dispose(): void {
    this.disposed = true;
    this.pendingInput = null;
    this.boxes = [];
    this.activeMatch = null;
    this.shimmerEl = null;
    this.regionOutlineEl = null;
    this.lastBoxesSignature = "";
    this.stageEl.textContent = "";
  }

  private clearMatchInternal(notify: boolean): void {
    if (!this.activeMatch) return;
    const prev = this.activeMatch;
    this.activeMatch = null;

    const startBox = this.boxes[prev.boxIndex];
    if (startBox) {
      startBox.boxEl.removeAttribute("data-expanded");
      startBox.textSpanEl.textContent = startBox.text;
      startBox.lookaheadSpanEl.textContent = startBox.baseLookaheadText;
    }

    for (const swIdx of prev.swallowedBoxIndices) {
      const swBox = this.boxes[swIdx];
      if (swBox) {
        swBox.boxEl.removeAttribute("data-swallowed");
        swBox.boxEl.setAttribute("data-overlay-hit", swBox.targetId);
      }
    }

    if (notify) {
      this.callbacks.onDomMutated?.();
    }
  }

  private syncAutoOcrPauseAndFlush(): void {
    const nextPaused =
      this.popupOpen ||
      this.domHoveredBoxIndex !== null ||
      this.syntheticHoveredBoxIndex !== null;

    if (nextPaused !== this.autoOcrPaused) {
      this.autoOcrPaused = nextPaused;
      this.callbacks.onAutoOcrPauseChange?.(nextPaused);
    }

    if (!this.autoOcrPaused && this.pendingInput !== null) {
      const pending = this.pendingInput;
      this.pendingInput = null;
      this.applyUpdateImmediate(pending);
    }
  }

  private applyStageAppearance(
    config: OverlayConfig,
    ocrEngine: OcrEngineId | string | null | undefined,
  ): void {
    const ocrLook: CardLook = config.ocrLook ?? "theme";
    const highlightColor = config.highlightColor ?? "#facc15";
    const highlightOpacity = clamp(config.highlightOpacity ?? 0.32, 0, 1);
    const cardOpacity = clamp(config.opacity ?? 0.88, 0, 1);
    const dictOpacity = clamp(config.dictionaryOpacity ?? 0.96, 0.1, 1);
    const outlineWord = config.outlineLookedUpWord ?? true;
    const debugOverlay = config.debugOverlay ?? false;

    this.stageEl.setAttribute("data-ocr-look", ocrLook);
    this.stageEl.setAttribute("data-outline-word", outlineWord ? "true" : "false");
    this.stageEl.setAttribute(
      "data-highlight-off",
      highlightOpacity <= 0 ? "true" : "false",
    );
    this.stageEl.setAttribute(
      "data-debug-overlay",
      debugOverlay ? "true" : "false",
    );
    this.stageEl.setAttribute("data-engine", ocrEngine ?? "");

    this.stageEl.style.setProperty("--kyaru-highlight-color", highlightColor);
    this.stageEl.style.setProperty(
      "--kyaru-highlight-opacity",
      String(highlightOpacity),
    );
    this.stageEl.style.setProperty("--kyaru-card-opacity", String(cardOpacity));
    this.stageEl.style.setProperty("--kyaru-dict-opacity", String(dictOpacity));
  }

  private resolveViewport(
    snapshot: OverlayStateSnapshot,
    candidates: CandidateOcrItem[],
    viewportWidth?: number,
    viewportHeight?: number,
  ): LetterboxViewport {
    const winW =
      typeof window !== "undefined" && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
    const winH =
      typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerHeight
        : 720;

    const containerW =
      viewportWidth && viewportWidth > 0
        ? viewportWidth
        : this.stageEl.clientWidth > 0
          ? this.stageEl.clientWidth
          : winW;
    const containerH =
      viewportHeight && viewportHeight > 0
        ? viewportHeight
        : this.stageEl.clientHeight > 0
          ? this.stageEl.clientHeight
          : winH;

    let sourceW =
      snapshot.ocrFrameWidth && snapshot.ocrFrameWidth > 0
        ? snapshot.ocrFrameWidth
        : 0;
    let sourceH =
      snapshot.ocrFrameHeight && snapshot.ocrFrameHeight > 0
        ? snapshot.ocrFrameHeight
        : 0;

    if (sourceW <= 0 || sourceH <= 0) {
      let maxRight = containerW;
      let maxBottom = containerH;
      for (const c of candidates) {
        if (c.width > 1 || c.height > 1 || c.x > 1 || c.y > 1) {
          maxRight = Math.max(maxRight, c.x + c.width);
          maxBottom = Math.max(maxBottom, c.y + c.height);
        }
      }
      sourceW = maxRight;
      sourceH = maxBottom;
    }

    return computeLetterboxViewport(sourceW, sourceH, containerW, containerH);
  }

  private applyUpdateImmediate(input: OcrTextLayerUpdateInput): void {
    const { snapshot } = input;
    const allowAlignedFallback =
      input.allowAlignedFallback ?? snapshot.config.mode !== "floating_card";

    if (!snapshot.visible) {
      this.stageEl.style.display = "none";
      this.stageEl.removeAttribute("data-overlay-card");
      if (this.boxes.length > 0 || this.shimmerEl || this.regionOutlineEl) {
        this.boxes = [];
        this.activeMatch = null;
        this.shimmerEl = null;
        this.regionOutlineEl = null;
        this.lastBoxesSignature = "";
        this.stageEl.textContent = "";
        this.callbacks.onDomMutated?.();
      }
      return;
    }

    this.stageEl.style.display = "block";
    this.stageEl.style.position = "absolute";
    this.stageEl.style.inset = "0";
    this.applyStageAppearance(snapshot.config, snapshot.ocrEngine);

    const candidates = extractCandidates(snapshot, allowAlignedFallback);
    const viewport = this.resolveViewport(
      snapshot,
      candidates,
      input.viewportWidth,
      input.viewportHeight,
    );

    const mapped = candidates
      .map((item) => {
        const rect = mapOcrLineToViewport(
          {
            text: item.text,
            x: item.x,
            y: item.y,
            width: item.width,
            height: item.height,
            confidence: item.confidence,
          },
          viewport,
        );
        const orientation = detectOcrBoxOrientation(
          rect,
          item.text,
          item.constituentLines,
        );
        let fontSizePx: number;
        if (item.constituentLines && item.constituentLines.length > 1) {
          const lineThicknesses = item.constituentLines.map((line) => {
            const lr = mapOcrLineToViewport(line, viewport);
            return orientation === "vertical" ? lr.width : lr.height;
          });
          fontSizePx = Math.max(
            8,
            Math.round(computeLowerMedian(lineThicknesses)),
          );
        } else {
          const thickness =
            orientation === "vertical" ? rect.width : rect.height;
          fontSizePx = Math.max(8, Math.round(thickness));
        }
        return {
          item,
          rect,
          orientation,
          fontSizePx,
        };
      })
      .filter((m) => m.rect.width > 0 && m.rect.height > 0);

    const ordered = sortCandidatesInReadingOrder(mapped);
    const snapshotExt = snapshot as OverlayStateSnapshot & {
      textSourceMode?: string;
      ocrOtherText?: boolean;
    };
    const hookSessionActive =
      input.hookSessionActive ??
      (snapshotExt.textSourceMode !== undefined
        ? snapshotExt.textSourceMode !== "ocr"
        : false);
    const ocrOtherText = input.ocrOtherText ?? snapshotExt.ocrOtherText ?? false;
    const hookText = input.hookText ?? snapshot.currentText ?? "";
    const autoAlign =
      snapshot.config.cardLook === "transparent"
        ? true
        : (snapshot.config.autoAlign ?? true);
    const cardVisible =
      input.hookCardVisible ?? snapshot.config.showCard !== "never";
    const hookCardRect = input.hookCardRect ?? null;

    const viewportAlignedSpans: GlyphAlignmentSpan[] = (
      snapshot.alignedSpans ?? []
    ).map((span) => {
      const r = mapOcrLineToViewport(span, viewport);
      return {
        ...span,
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
      };
    });

    const reconciled = reconcileOcrBoxesWithHook({
      boxes: ordered.map((entry) => ({
        ...entry,
        text: entry.item.text,
        sourceLineIndex:
          entry.item.sourceLineIndices?.length === 1
            ? entry.item.sourceLineIndices[0]
            : null,
        sourceLineIndices: entry.item.sourceLineIndices,
      })),
      hookText,
      hookSessionActive,
      ocrOtherText,
      autoAlign,
      cardVisible,
      hookCardRect,
      alignedSpans: viewportAlignedSpans,
    });

    const medianFontSize = computeLowerMedian(
      reconciled.map((entry) => entry.item.fontSizePx),
    );

    const prepared = reconciled.map((entry, idx) => {
      const { orientation, fontSizePx } = entry.item;
      const item =
        entry.text === entry.item.item.text
          ? entry.item.item
          : { ...entry.item.item, text: entry.text };
      const autoBold =
        fontSizePx >= 56 &&
        medianFontSize > 0 &&
        fontSizePx >= 1.8 * medianFontSize;
      const baseLookaheadText = reconciled
        .slice(idx + 1, idx + 1 + OCR_LOOKAHEAD_BOX_COUNT)
        .map((n) => n.text)
        .join("");
      const tone: "light" | "dark" = item.surface?.textTone ?? "light";
      return {
        item,
        rect: entry.rect,
        orientation,
        fontSizePx,
        boxIndex: idx,
        autoBold,
        baseLookaheadText,
        tone,
        hookEnhanced: entry.hookEnhanced,
      };
    });

    if (snapshot.config.mode !== "floating_card" && prepared.length > 0) {
      this.stageEl.setAttribute("data-overlay-card", "aligned");
    } else {
      this.stageEl.removeAttribute("data-overlay-card");
    }

    this.syncAuxiliaryOverlays(
      snapshot.ocrCropNorm ?? null,
      Boolean(snapshot.ocrScanning),
      viewport,
    );

    const signature = JSON.stringify(
      prepared.map((p) => [
        p.item.text,
        Math.round(p.rect.x * 100),
        Math.round(p.rect.y * 100),
        Math.round(p.rect.width * 100),
        Math.round(p.rect.height * 100),
        p.orientation,
        p.fontSizePx,
        p.autoBold,
        p.baseLookaheadText,
        p.item.surface?.topHex ?? "",
        p.item.surface?.bottomHex ?? "",
        p.tone,
        p.hookEnhanced,
      ]),
    );

    if (signature === this.lastBoxesSignature) {
      return;
    }

    this.lastBoxesSignature = signature;
    this.activeMatch = null;
    this.lastHoverHits.clear();

    for (const prevBox of this.boxes) {
      prevBox.boxEl.remove();
    }
    this.boxes = [];

    const doc = this.stageEl.ownerDocument;
    for (const p of prepared) {
      const targetId = `ocr-box-${p.boxIndex}`;
      const boxEl = doc.createElement("div");
      boxEl.className = "kyaru-ocr-box";
      boxEl.lang = "ja";
      boxEl.setAttribute("data-box-index", String(p.boxIndex));
      boxEl.setAttribute("data-overlay-hit", targetId);
      boxEl.setAttribute("data-overlay-target-id", targetId);
      boxEl.setAttribute("data-orientation", p.orientation);
      boxEl.setAttribute("data-tone", p.tone);
      boxEl.setAttribute("data-auto-bold", p.autoBold ? "true" : "false");
      if (p.hookEnhanced) {
        boxEl.setAttribute("data-hook-enhanced", "true");
      }

      boxEl.style.left = `${p.rect.x}px`;
      boxEl.style.top = `${p.rect.y}px`;
      boxEl.style.width = `${p.rect.width}px`;
      boxEl.style.height = `${p.rect.height}px`;
      boxEl.style.fontSize = `${p.fontSizePx}px`;

      if (p.item.surface) {
        boxEl.style.setProperty("--surface-top", p.item.surface.topHex);
        boxEl.style.setProperty("--surface-bottom", p.item.surface.bottomHex);
      }

      const textSpanEl = doc.createElement("span");
      textSpanEl.className = "kyaru-ocr-text";
      textSpanEl.appendChild(doc.createTextNode(p.item.text));

      const lookaheadSpanEl = doc.createElement("span");
      lookaheadSpanEl.className = "kyaru-ocr-lookahead";
      lookaheadSpanEl.setAttribute("aria-hidden", "true");
      lookaheadSpanEl.appendChild(doc.createTextNode(p.baseLookaheadText));

      boxEl.appendChild(textSpanEl);
      boxEl.appendChild(lookaheadSpanEl);

      this.attachBoxListeners(boxEl, p.boxIndex, targetId);
      this.stageEl.appendChild(boxEl);

      this.boxes.push({
        boxIndex: p.boxIndex,
        targetId,
        text: p.item.text,
        chars: Array.from(p.item.text),
        baseLookaheadText: p.baseLookaheadText,
        rect: p.rect,
        orientation: p.orientation,
        fontSizePx: p.fontSizePx,
        autoBold: p.autoBold,
        surface: p.item.surface,
        tone: p.tone,
        boxEl,
        textSpanEl,
        lookaheadSpanEl,
      });
    }

    this.callbacks.onDomMutated?.();
  }

  private syncAuxiliaryOverlays(
    cropNorm: NormalizedRect | null,
    scanning: boolean,
    viewport: LetterboxViewport,
  ): void {
    const doc = this.stageEl.ownerDocument;
    const validCrop =
      cropNorm && cropNorm.width > 0 && cropNorm.height > 0 ? cropNorm : null;

    if (validCrop) {
      const rect = mapNormalizedRectToViewport(validCrop, viewport);
      if (!this.regionOutlineEl) {
        this.regionOutlineEl = doc.createElement("div");
        this.regionOutlineEl.className = "kyaru-ocr-region-outline";
        this.regionOutlineEl.setAttribute("aria-hidden", "true");
        this.stageEl.insertBefore(
          this.regionOutlineEl,
          this.stageEl.firstChild,
        );
      }
      this.regionOutlineEl.style.left = `${rect.x}px`;
      this.regionOutlineEl.style.top = `${rect.y}px`;
      this.regionOutlineEl.style.width = `${rect.width}px`;
      this.regionOutlineEl.style.height = `${rect.height}px`;
    } else if (this.regionOutlineEl) {
      this.regionOutlineEl.remove();
      this.regionOutlineEl = null;
    }

    if (scanning) {
      const targetRect = validCrop
        ? mapNormalizedRectToViewport(validCrop, viewport)
        : {
            x: viewport.offsetX,
            y: viewport.offsetY,
            width: Math.max(120, viewport.drawWidth),
            height: Math.max(48, viewport.drawHeight),
          };
      if (!this.shimmerEl) {
        this.shimmerEl = doc.createElement("div");
        this.shimmerEl.className = "kyaru-ocr-shimmer";
        this.shimmerEl.setAttribute("aria-hidden", "true");
        this.stageEl.insertBefore(this.shimmerEl, this.stageEl.firstChild);
      }
      this.shimmerEl.style.left = `${targetRect.x}px`;
      this.shimmerEl.style.top = `${targetRect.y}px`;
      this.shimmerEl.style.width = `${targetRect.width}px`;
      this.shimmerEl.style.height = `${targetRect.height}px`;
    } else if (this.shimmerEl) {
      this.shimmerEl.remove();
      this.shimmerEl = null;
    }
  }

  private attachBoxListeners(
    boxEl: HTMLDivElement,
    boxIndex: number,
    targetId: string,
  ): void {
    boxEl.addEventListener("mouseenter", (e) => {
      this.domHoveredBoxIndex = boxIndex;
      const hit = this.hitTestWithinBox(boxIndex, e.clientX, e.clientY);
      if (hit) {
        this.lastHoverHits.set(targetId, hit);
      }
      this.syncAutoOcrPauseAndFlush();
      this.callbacks.onPointerTargetChange?.(targetId, hit);
    });

    boxEl.addEventListener("mousemove", (e) => {
      this.domHoveredBoxIndex = boxIndex;
      const hit = this.hitTestWithinBox(boxIndex, e.clientX, e.clientY);
      if (hit) {
        this.lastHoverHits.set(targetId, hit);
      }
    });

    boxEl.addEventListener("mouseleave", () => {
      if (this.domHoveredBoxIndex === boxIndex) {
        this.domHoveredBoxIndex = null;
      }
      this.callbacks.onPointerTargetChange?.(null, null);
      this.syncAutoOcrPauseAndFlush();
    });

    boxEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const hit =
        this.hitTestWithinBox(boxIndex, e.clientX, e.clientY) ??
        this.lastHoverHits.get(targetId) ??
        this.buildHitAt(boxIndex, 0);
      if (hit) {
        this.callbacks.onBoxLookup?.(hit, e);
      }
    });
  }

  private findBoxContainingPoint(
    clientX: number,
    clientY: number,
  ): RenderedOcrBox | null {
    for (const box of this.boxes) {
      if (box.boxEl.getAttribute("data-swallowed") === "true") continue;
      const domRect = box.boxEl.getBoundingClientRect();
      const useDomRect = domRect.width > 0 && domRect.height > 0;
      const left = useDomRect ? domRect.left : box.rect.x;
      const top = useDomRect ? domRect.top : box.rect.y;
      const width = useDomRect ? domRect.width : box.rect.width;
      const height = useDomRect ? domRect.height : box.rect.height;
      if (
        clientX >= left &&
        clientX <= left + width &&
        clientY >= top &&
        clientY <= top + height
      ) {
        return box;
      }
    }
    return null;
  }

  private resolveCaretNodeOffset(
    node: Node | null,
    utf16Offset: number,
    hitBox: RenderedOcrBox | null,
  ): OcrHitTestResult | null {
    if (!node) return null;
    const parentEl =
      node.nodeType === Node.ELEMENT_NODE
        ? (node as Element)
        : node.parentElement;
    if (!parentEl || parentEl.closest(".kyaru-ocr-lookahead")) {
      return null;
    }
    const boxEl = parentEl.closest(".kyaru-ocr-box");
    if (!boxEl || !this.stageEl.contains(boxEl)) return null;
    const idxAttr = boxEl.getAttribute("data-box-index");
    if (idxAttr === null) return null;
    const boxIndex = Number(idxAttr);
    if (!Number.isInteger(boxIndex) || boxIndex < 0 || boxIndex >= this.boxes.length) {
      return null;
    }
    if (hitBox && hitBox.boxIndex !== boxIndex) {
      return null;
    }

    const box = this.boxes[boxIndex];
    let prefixUtf16 = 0;
    const walker = this.stageEl.ownerDocument.createTreeWalker(
      box.textSpanEl,
      NodeFilter.SHOW_TEXT,
    );
    let found = false;
    let cur = walker.nextNode();
    while (cur) {
      if (cur === node) {
        prefixUtf16 += clamp(utf16Offset, 0, (cur.nodeValue ?? "").length);
        found = true;
        break;
      }
      prefixUtf16 += (cur.nodeValue ?? "").length;
      cur = walker.nextNode();
    }
    if (!found) return null;

    const fullDisplayText = box.textSpanEl.textContent ?? box.text;
    const cpOffset = utf16OffsetToCodePointOffset(fullDisplayText, prefixUtf16);
    const clampedOffset = clamp(
      cpOffset,
      0,
      Math.max(0, box.chars.length - 1),
    );
    return this.buildHitAt(boxIndex, clampedOffset);
  }

  private buildHitAt(
    boxIndex: number,
    charOffset: number,
  ): OcrHitTestResult | null {
    if (boxIndex < 0 || boxIndex >= this.boxes.length) return null;
    const box = this.boxes[boxIndex];
    if (box.chars.length === 0) return null;

    const startOffset = clamp(Math.floor(charOffset), 0, box.chars.length - 1);
    const combinedChars = Array.from(
      box.chars.slice(startOffset).join("") + box.baseLookaheadText,
    );
    const query = combinedChars
      .slice(0, DEFAULT_OCR_SCAN_SLICE_CHARS)
      .join("")
      .trim();
    const sentence = this.boxes.map((b) => b.text).join("");

    let range: Range | null = null;
    const firstText = box.textSpanEl.firstChild;
    if (firstText && firstText.nodeType === Node.TEXT_NODE && !this.activeMatch) {
      const doc = this.stageEl.ownerDocument;
      if (typeof doc.createRange === "function") {
        const startUtf16 = codePointOffsetToUtf16Offset(box.chars, startOffset);
        const endUtf16 = codePointOffsetToUtf16Offset(
          box.chars,
          Math.min(box.chars.length, startOffset + 1),
        );
        const r = doc.createRange();
        const maxLen = (firstText.nodeValue ?? "").length;
        r.setStart(firstText, clamp(startUtf16, 0, maxLen));
        r.setEnd(firstText, clamp(endUtf16, 0, maxLen));
        range = r;
      }
    }

    return {
      boxIndex,
      targetId: box.targetId,
      charOffset: startOffset,
      query,
      sentence,
      range,
    };
  }
}
