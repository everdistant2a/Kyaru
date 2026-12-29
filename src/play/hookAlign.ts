import type {
  GlyphAlignmentSpan,
  OcrLine,
  OverlayStateSnapshot,
} from "../services/types";

export interface OverlayPixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayTextSegment {
  text: string;
  charOffset: number;
}

const HALF_KANA =
  "ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン";

const VOICED_KANA_BASE = "カキクケコサシスセソタチツテトハヒフヘホ";
const SEMIVOICED_KANA_BASE = "ハヒフヘホ";

const IGNORABLE_JP_PUNCT = new Set(
  Array.from(
    "、。，．・：；？！゛゜´｀¨＾￣＿〃〆〇―‐─━—–／＼～∥｜…‥‘’“”（）〔〕［］｛｝〈〉《》「」『』【】＋－±×÷＝≠＜＞≦≧∞∴♪☆★○●◎◇◆□■△▲▽▼※→←↑↓〜｡｢｣､･«»„‚‹›¿¡",
  ),
);

function foldWidth(ch: string): string {
  const code = ch.codePointAt(0);
  if (code === undefined) return ch;
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCodePoint(code - 0xff01 + 0x21);
  }
  if (code === 0x3000) {
    return " ";
  }
  if (code >= 0xff66 && code <= 0xff9d) {
    return HALF_KANA[code - 0xff66] ?? ch;
  }
  return ch;
}

function combineVoicedKana(kana: string, mark: string): string | null {
  if (mark === "\uFF9E") {
    if (kana === "ウ") return "ヴ";
    if (VOICED_KANA_BASE.includes(kana)) {
      const code = kana.codePointAt(0);
      return code !== undefined ? String.fromCodePoint(code + 1) : null;
    }
    return null;
  }
  if (mark === "\uFF9F") {
    if (SEMIVOICED_KANA_BASE.includes(kana)) {
      const code = kana.codePointAt(0);
      return code !== undefined ? String.fromCodePoint(code + 2) : null;
    }
    return null;
  }
  return null;
}

function isIgnorablePunct(ch: string): boolean {
  if (/\s/u.test(ch)) return true;
  if (/^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/u.test(ch)) return true;
  return IGNORABLE_JP_PUNCT.has(ch);
}

/**
 * Normalizes hooked and OCR text into a canonical comparison string
 * (mirrors `src-tauri/src/play/pick.rs::normalize_for_match`).
 */
export function normalizeForMatch(text: string): string {
  const folded: string[] = [];
  for (const rawChar of text) {
    const c = foldWidth(rawChar);
    if (folded.length > 0) {
      const joined = combineVoicedKana(folded[folded.length - 1], c);
      if (joined !== null) {
        folded[folded.length - 1] = joined;
        continue;
      }
    }
    folded.push(c);
  }
  return folded
    .filter((c) => c === "ー" || !isIgnorablePunct(c))
    .map((c) => c.toLowerCase())
    .join("");
}

/**
 * Pure TypeScript mirror of `align_hook_to_ocr_boxes` from
 * `src-tauri/src/play/overlay.rs`. Aligns hooked dialogue text proportionally
 * onto OCR-detected line boxes for In-Place Glyph Alignment.
 */
export function computeAlignedSpans(
  hookText: string,
  ocrLines: OcrLine[],
): GlyphAlignmentSpan[] {
  const valid: Array<{ idx: number; line: OcrLine }> = [];
  for (let idx = 0; idx < ocrLines.length; idx += 1) {
    const line = ocrLines[idx];
    if (line.text.trim().length > 0 && line.width > 0 && line.height > 0) {
      valid.push({ idx, line });
    }
  }
  if (valid.length === 0) {
    return [];
  }

  valid.sort((a, b) => a.line.y - b.line.y || a.line.x - b.line.x);

  const trimmedHook = hookText.trim();
  if (trimmedHook.length === 0) {
    return valid.map(({ idx, line }) => ({
      text: line.text.trim(),
      x: line.x,
      y: line.y,
      width: line.width,
      height: line.height,
      confidence: line.confidence,
      sourceLineIndex: idx,
    }));
  }

  const normHook = normalizeForMatch(trimmedHook);
  const matched = valid.filter(({ line }) => {
    const nl = normalizeForMatch(line.text);
    if (!nl) return false;
    if (normHook.includes(nl) || nl.includes(normHook)) return true;
    const nlChars = Array.from(nl);
    let hits = 0;
    for (const c of nlChars) {
      if (normHook.includes(c)) hits += 1;
    }
    return hits >= Math.max(2, Math.ceil(nlChars.length / 2));
  });

  const targetLines = matched.length > 0 ? matched : valid;

  const explicitLines = trimmedHook
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (explicitLines.length === targetLines.length) {
    return targetLines.map(({ idx, line }, i) => ({
      text: explicitLines[i],
      x: line.x,
      y: line.y,
      width: line.width,
      height: line.height,
      confidence: line.confidence,
      sourceLineIndex: idx,
    }));
  }

  const hookChars = Array.from(trimmedHook).filter(
    (c) => c !== "\r" && c !== "\n",
  );
  const totalChars = hookChars.length;
  const weights = targetLines.map(({ line }) =>
    Math.max(1, Array.from(line.text.trim()).length),
  );
  const totalWeight = Math.max(
    1,
    weights.reduce((acc, w) => acc + w, 0),
  );

  const out: GlyphAlignmentSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < targetLines.length; i += 1) {
    const { idx, line } = targetLines[i];
    const weight = weights[i];
    const isLast = i + 1 === targetLines.length;
    const take = isLast
      ? Math.max(0, totalChars - cursor)
      : Math.round((totalChars * weight) / totalWeight);
    const end = Math.min(totalChars, cursor + take);
    const segment = hookChars.slice(cursor, end).join("");
    cursor = end;
    if (segment.length > 0) {
      out.push({
        text: segment,
        x: line.x,
        y: line.y,
        width: line.width,
        height: line.height,
        confidence: line.confidence,
        sourceLineIndex: idx,
      });
    }
  }
  return out;
}

function isNormalizedBox(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): boolean {
  return (
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.width <= 1 &&
    rect.height <= 1 &&
    rect.x + rect.width <= 1.0001 &&
    rect.y + rect.height <= 1.0001
  );
}

/**
 * Computes pixel rectangles for click-through input region masking:
 * - `floating_card`: scales `config.cardRectNorm` into viewport pixels.
 * - `in_place_aligned`: returns aligned span rects (scaling normalized 0..1 boxes if needed).
 */
export function computeInteractiveRects(
  state: OverlayStateSnapshot,
  viewportWidth: number,
  viewportHeight: number,
): OverlayPixelRect[] {
  if (!state.visible || viewportWidth <= 0 || viewportHeight <= 0) {
    return [];
  }

  if (state.config.mode === "floating_card") {
    const r = state.config.cardRectNorm;
    const x = Math.max(0, Math.min(viewportWidth, r.x * viewportWidth));
    const y = Math.max(0, Math.min(viewportHeight, r.y * viewportHeight));
    const width = Math.max(
      0,
      Math.min(viewportWidth - x, r.width * viewportWidth),
    );
    const height = Math.max(
      0,
      Math.min(viewportHeight - y, r.height * viewportHeight),
    );
    return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
  }

  const rects: OverlayPixelRect[] = [];
  for (const span of state.alignedSpans) {
    if (span.width <= 0 || span.height <= 0) continue;
    if (isNormalizedBox(span)) {
      const x = Math.max(0, Math.min(viewportWidth, span.x * viewportWidth));
      const y = Math.max(0, Math.min(viewportHeight, span.y * viewportHeight));
      const width = Math.max(
        0,
        Math.min(viewportWidth - x, span.width * viewportWidth),
      );
      const height = Math.max(
        0,
        Math.min(viewportHeight - y, span.height * viewportHeight),
      );
      if (width > 0 && height > 0) {
        rects.push({ x, y, width, height });
      }
    } else {
      rects.push({
        x: Math.max(0, span.x),
        y: Math.max(0, span.y),
        width: span.width,
        height: span.height,
      });
    }
  }
  return rects;
}

/**
 * Splits a Japanese sentence into clickable word/segment tokens with character
 * offsets so clicking any segment can slice the sentence for dictionary lookup.
 */
export function segmentJapaneseForOverlay(text: string): OverlayTextSegment[] {
  if (!text) return [];
  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: "grapheme" | "word" | "sentence" },
    ) => {
      segment(input: string): Iterable<{ segment: string; index: number }>;
    };
  };
  if (typeof IntlWithSegmenter.Segmenter === "function") {
    const segmenter = new IntlWithSegmenter.Segmenter("ja", {
      granularity: "word",
    });
    const out: OverlayTextSegment[] = [];
    let charOffset = 0;
    for (const part of segmenter.segment(text)) {
      out.push({ text: part.segment, charOffset });
      charOffset += Array.from(part.segment).length;
    }
    return out;
  }
  return Array.from(text).map((ch, charOffset) => ({ text: ch, charOffset }));
}

export function sliceOverlayLookupText(
  text: string,
  charOffset: number,
  maxChars = 24,
): string {
  const chars = Array.from(text);
  const start = Math.max(0, Math.min(chars.length, charOffset));
  return chars.slice(start, start + maxChars).join("").trim();
}
