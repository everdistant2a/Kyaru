/**
 * Non-interactive `#kyaru-vocab-marks` overlay layer (Kimochi `#notebook-marks` parity).
 *
 * Draws subtle underlines directly over occurrences of Kyaru vocab terms
 * (`lookup_leech`, `lapsed_anki`, `glossary`) inside scannable overlay text roots
 * (`#kyaru-ocr-words`, `#kyaru-hook-card`) using `Range.getClientRects()` without
 * ever mutating or splitting live DOM `Text` nodes.
 */

export type VocabMarkKind = "lookup_leech" | "lapsed_anki" | "glossary";

export interface VocabMarkTerm {
  term: string;
  reading?: string | null;
  kind: VocabMarkKind;
}

export interface VocabMarkSpan {
  start: number;
  end: number;
  term: string;
  kind: VocabMarkKind;
}

export interface VocabMarkRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type VocabMarkRectResolver = (
  range: Range,
  span: VocabMarkSpan,
  textNode: Text,
) => VocabMarkRect[];

export interface VocabMarksLayerOptions {
  /** Optional custom `Range` -> viewport client rects resolver (injectable for jsdom tests). */
  resolveRangeRects?: VocabMarkRectResolver;
  /** Optional stage container origin getter (defaults to `layerEl.getBoundingClientRect()`). */
  getStageRect?: () => { left: number; top: number };
}

interface CompiledTerm {
  term: string;
  kind: VocabMarkKind;
  priority: number;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
  orientation: "horizontal" | "vertical";
}

const KIND_PRIORITY: Record<VocabMarkKind, number> = {
  lookup_leech: 3,
  lapsed_anki: 2,
  glossary: 1,
};

/** Pure whitespace / punctuation / symbol noise terms that must never be underlined. */
const NOISE_ONLY_TERM_RE = /^[\s\p{P}\p{S}]+$/u;

const BLOCK_BOUNDARY_TAGS = new Set([
  "DIV",
  "P",
  "SECTION",
  "ARTICLE",
  "HEADER",
  "FOOTER",
  "ASIDE",
  "MAIN",
  "LI",
  "UL",
  "OL",
  "TABLE",
  "TR",
  "TD",
  "TH",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);

function compileVocabTerms(
  terms: readonly VocabMarkTerm[],
): Map<string, CompiledTerm[]> {
  const bestByTerm = new Map<string, CompiledTerm>();

  for (const entry of terms) {
    if (!entry || typeof entry.term !== "string") continue;
    const cleaned = entry.term.trim();
    if (cleaned.length === 0) continue;
    if (NOISE_ONLY_TERM_RE.test(cleaned)) continue;

    const priority = KIND_PRIORITY[entry.kind] ?? 0;
    if (priority === 0) continue;

    const existing = bestByTerm.get(cleaned);
    if (!existing || priority > existing.priority) {
      bestByTerm.set(cleaned, {
        term: cleaned,
        kind: entry.kind,
        priority,
      });
    }
  }

  const byFirstChar = new Map<string, CompiledTerm[]>();
  for (const compiled of bestByTerm.values()) {
    const firstUnit = compiled.term[0];
    let bucket = byFirstChar.get(firstUnit);
    if (!bucket) {
      bucket = [];
      byFirstChar.set(firstUnit, bucket);
    }
    bucket.push(compiled);
  }

  for (const bucket of byFirstChar.values()) {
    bucket.sort(
      (a, b) => b.term.length - a.term.length || b.priority - a.priority,
    );
  }

  return byFirstChar;
}

function findSpansWithCompiledTerms(
  text: string,
  byFirstChar: Map<string, CompiledTerm[]>,
): VocabMarkSpan[] {
  if (!text || byFirstChar.size === 0) return [];

  const candidates: Array<VocabMarkSpan & { priority: number }> = [];
  const len = text.length;

  for (let i = 0; i < len; i += 1) {
    const bucket = byFirstChar.get(text[i]);
    if (!bucket) continue;

    for (const compiled of bucket) {
      const termLen = compiled.term.length;
      if (i + termLen > len) continue;
      if (text.startsWith(compiled.term, i)) {
        candidates.push({
          start: i,
          end: i + termLen,
          term: compiled.term,
          kind: compiled.kind,
          priority: compiled.priority,
        });
      }
    }
  }

  if (candidates.length === 0) return [];

  // Longest-match greedy selection, breaking ties by kind priority then earliest start.
  candidates.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      b.priority - a.priority ||
      a.start - b.start,
  );

  const selected: VocabMarkSpan[] = [];
  for (const cand of candidates) {
    let overlaps = false;
    for (const existing of selected) {
      if (cand.start < existing.end && existing.start < cand.end) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      selected.push({
        start: cand.start,
        end: cand.end,
        term: cand.term,
        kind: cand.kind,
      });
    }
  }

  selected.sort((a, b) => a.start - b.start);
  return selected;
}

/**
 * Pure longest-match, non-overlapping greedy scanner for Kyaru vocab terms.
 *
 * - Deduplicates identical terms, keeping highest priority (`lookup_leech` > `lapsed_anki` > `glossary`).
 * - Skips empty and pure whitespace/punctuation/symbol noise terms.
 * - Returns UTF-16 offset spans `{ start, end, term, kind }` sorted by `start` ascending.
 */
export function findVocabMarkSpans(
  text: string,
  terms: VocabMarkTerm[],
): VocabMarkSpan[] {
  if (!text || terms.length === 0) return [];
  const compiled = compileVocabTerms(terms);
  return findSpansWithCompiledTerms(text, compiled);
}

function isElementHiddenOrExcluded(el: Element): boolean {
  if (el.getAttribute("data-no-scan") === "true") return true;
  if (el.getAttribute("data-swallowed") === "true") return true;
  if (el.classList.contains("kyaru-ocr-lookahead")) return true;

  if (el instanceof HTMLElement) {
    if (el.hidden) return true;
    if (el.style.display === "none" || el.style.visibility === "hidden") {
      return true;
    }
  }

  const win = el.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === "function") {
    const computed = win.getComputedStyle(el);
    if (computed.display === "none" || computed.visibility === "hidden") {
      return true;
    }
  }
  return false;
}

function isNodeScannable(node: Text, root: HTMLElement): boolean {
  if (!node.nodeValue || node.nodeValue.length === 0) return false;
  let cur: Element | null = node.parentElement;
  while (cur) {
    if (isElementHiddenOrExcluded(cur)) return false;
    if (cur === root) break;
    cur = cur.parentElement;
  }
  return true;
}

function resolveOrientation(
  node: Text,
  root: HTMLElement,
): "horizontal" | "vertical" {
  const parent = node.parentElement;
  if (!parent) return "horizontal";

  const orientedAncestor = parent.closest("[data-orientation]");
  if (orientedAncestor && root.contains(orientedAncestor)) {
    const attr = orientedAncestor.getAttribute("data-orientation");
    if (attr === "vertical") return "vertical";
    if (attr === "horizontal") return "horizontal";
  }

  const win = parent.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === "function") {
    const writingMode = win.getComputedStyle(parent).writingMode ?? "";
    if (writingMode.startsWith("vertical")) {
      return "vertical";
    }
  }
  return "horizontal";
}

function findBlockScope(node: Text, root: HTMLElement): Element {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    if (
      cur.classList.contains("kyaru-ocr-box") ||
      BLOCK_BOUNDARY_TAGS.has(cur.tagName)
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return root;
}

function defaultResolveRangeRects(range: Range): VocabMarkRect[] {
  if (typeof range.getClientRects !== "function") return [];
  const raw = range.getClientRects();
  const out: VocabMarkRect[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const r = raw[i];
    if (
      Number.isFinite(r.left) &&
      Number.isFinite(r.top) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0
    ) {
      out.push({
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      });
    }
  }
  return out;
}

function locateSegmentOffset(
  segments: TextSegment[],
  offset: number,
  isEnd: boolean,
): { segment: TextSegment; localOffset: number } | null {
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (isEnd) {
      if (offset > seg.start && offset <= seg.end) {
        return { segment: seg, localOffset: offset - seg.start };
      }
    } else if (offset >= seg.start && offset < seg.end) {
      return { segment: seg, localOffset: offset - seg.start };
    }
  }
  return null;
}

/**
 * Imperative non-interactive overlay layer mounted at `#kyaru-vocab-marks`.
 *
 * Scans visible scannable `Text` nodes inside supplied roots (such as `#kyaru-ocr-words`
 * and `#kyaru-hook-card`) and places `.kyaru-vocab-mark` underline elements offset
 * relative to the stage container without mutating any scannable `Text` nodes.
 */
export class VocabMarksLayer {
  readonly layerEl: HTMLElement;
  private readonly resolveRangeRects: VocabMarkRectResolver;
  private readonly getStageRect: () => { left: number; top: number };

  private enabled = true;
  private compiledTerms = new Map<string, CompiledTerm[]>();
  private lastRoots: HTMLElement[] = [];
  private markCount = 0;
  private disposed = false;

  constructor(layerEl: HTMLElement, options: VocabMarksLayerOptions = {}) {
    this.layerEl = layerEl;
    this.resolveRangeRects =
      options.resolveRangeRects ?? defaultResolveRangeRects;
    this.getStageRect =
      options.getStageRect ??
      (() => {
        const rect = this.layerEl.getBoundingClientRect();
        return {
          left: Number.isFinite(rect.left) ? rect.left : 0,
          top: Number.isFinite(rect.top) ? rect.top : 0,
        };
      });

    if (!this.layerEl.id) {
      this.layerEl.id = "kyaru-vocab-marks";
    }
    this.layerEl.classList.add("kyaru-vocab-marks-layer");
    this.layerEl.setAttribute("aria-hidden", "true");
    this.layerEl.setAttribute("data-no-scan", "true");
    this.layerEl.setAttribute("data-enabled", "true");
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  getMarkCount(): number {
    return this.markCount;
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.enabled = Boolean(enabled);
    this.layerEl.setAttribute("data-enabled", this.enabled ? "true" : "false");
    if (!this.enabled) {
      this.clearDom();
      return;
    }
    if (this.lastRoots.length > 0) {
      this.renderForRoots(this.lastRoots);
    }
  }

  setTerms(terms: VocabMarkTerm[]): void {
    if (this.disposed) return;
    this.compiledTerms = compileVocabTerms(terms);
    if (this.enabled && this.lastRoots.length > 0) {
      this.renderForRoots(this.lastRoots);
    } else if (this.compiledTerms.size === 0) {
      this.clearDom();
    }
  }

  refresh(roots: HTMLElement[]): void {
    if (this.disposed) return;
    this.lastRoots = [...roots];
    if (!this.enabled || this.compiledTerms.size === 0) {
      this.clearDom();
      return;
    }
    this.renderForRoots(this.lastRoots);
  }

  clear(): void {
    this.lastRoots = [];
    this.clearDom();
  }

  dispose(): void {
    this.disposed = true;
    this.lastRoots = [];
    this.compiledTerms.clear();
    this.clearDom();
  }

  private clearDom(): void {
    if (this.markCount > 0 || this.layerEl.childNodes.length > 0) {
      this.layerEl.textContent = "";
    }
    this.markCount = 0;
  }

  private renderForRoots(roots: HTMLElement[]): void {
    const doc = this.layerEl.ownerDocument;
    if (this.compiledTerms.size === 0 || roots.length === 0) {
      this.clearDom();
      return;
    }

    const stageOrigin = this.getStageRect();
    const fragment = doc.createDocumentFragment();
    let renderedCount = 0;
    const range = doc.createRange();

    for (const root of roots) {
      if (!root || !root.isConnected || isElementHiddenOrExcluded(root)) {
        continue;
      }

      const groups = new Map<Element, TextSegment[]>();
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        const textNode = current as Text;
        if (isNodeScannable(textNode, root)) {
          const scope = findBlockScope(textNode, root);
          let segments = groups.get(scope);
          if (!segments) {
            segments = [];
            groups.set(scope, segments);
          }
          const value = textNode.nodeValue ?? "";
          const prevEnd =
            segments.length > 0 ? segments[segments.length - 1].end : 0;
          segments.push({
            node: textNode,
            start: prevEnd,
            end: prevEnd + value.length,
            orientation: resolveOrientation(textNode, root),
          });
        }
        current = walker.nextNode();
      }

      for (const segments of groups.values()) {
        const combinedText = segments
          .map((seg) => seg.node.nodeValue ?? "")
          .join("");
        if (!combinedText.trim()) continue;

        const spans = findSpansWithCompiledTerms(
          combinedText,
          this.compiledTerms,
        );
        if (spans.length === 0) continue;

        for (const span of spans) {
          const startLoc = locateSegmentOffset(segments, span.start, false);
          const endLoc = locateSegmentOffset(segments, span.end, true);
          if (!startLoc || !endLoc) continue;

          range.setStart(startLoc.segment.node, startLoc.localOffset);
          range.setEnd(endLoc.segment.node, endLoc.localOffset);

          const rects = this.resolveRangeRects(
            range,
            span,
            startLoc.segment.node,
          );
          for (const rect of rects) {
            if (
              !Number.isFinite(rect.left) ||
              !Number.isFinite(rect.top) ||
              !Number.isFinite(rect.width) ||
              !Number.isFinite(rect.height) ||
              rect.width <= 0 ||
              rect.height <= 0
            ) {
              continue;
            }

            const markEl = doc.createElement("div");
            markEl.className = "kyaru-vocab-mark";
            markEl.setAttribute("data-mark-kind", span.kind);
            markEl.setAttribute("data-term", span.term);
            markEl.setAttribute(
              "data-orientation",
              startLoc.segment.orientation,
            );
            markEl.style.left = `${rect.left - stageOrigin.left}px`;
            markEl.style.top = `${rect.top - stageOrigin.top}px`;
            markEl.style.width = `${rect.width}px`;
            markEl.style.height = `${rect.height}px`;
            fragment.appendChild(markEl);
            renderedCount += 1;
          }
        }
      }
    }

    range.detach?.();
    this.layerEl.textContent = "";
    if (renderedCount > 0) {
      this.layerEl.appendChild(fragment);
    }
    this.markCount = renderedCount;
  }
}
