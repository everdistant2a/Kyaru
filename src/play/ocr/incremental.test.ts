import { afterEach, describe, expect, it, vi } from "vitest";
import type { OcrLine } from "../../services/types";
import {
  OUTLIER,
  alignHookToOcrBoxes,
  cellCentre,
  cellMargins,
  cellsBefore,
  cellsOf,
  clearCharAdvanceCache,
  computeRowCellMargins,
  fitHookGlyphGeometry,
  glyphDrift,
  measureCharAdvance,
  prepareHookDialogueRows,
  splitSpeakerName,
  type CanvasMeasureContextLike,
  type GlyphAnchor,
  type GlyphPiece,
} from "./incremental";

/**
 * Synthesizes exact OCR glyph anchors for a character sequence given known
 * ground-truth cell widths, row start (center of cell 0), and pitch.
 */
function makeAnchorsFromCells(
  chars: string,
  trueCells: number[],
  start: number,
  pitch: number,
  skipIndices: ReadonlySet<number> = new Set(),
): GlyphAnchor[] {
  const before = cellsBefore(trueCells);
  const out: GlyphAnchor[] = [];
  for (let i = 0; i < Array.from(chars).length; i += 1) {
    if (skipIndices.has(i)) continue;
    const cx = start + (before[i] + (trueCells[i] - 1) / 2) * pitch;
    out.push({ index: i, cx });
  }
  return out;
}

/**
 * Synthesizes single-glyph OCR pieces from ground-truth cell widths.
 */
function makePiecesFromCells(
  text: string,
  trueCells: number[],
  start: number,
  pitch: number,
  yTop = 500,
  height = 32,
  overrides: Record<number, { cx?: number; text?: string; skip?: boolean }> = {},
): GlyphPiece[] {
  const chars = Array.from(text);
  const before = cellsBefore(trueCells);
  const pieces: GlyphPiece[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ov = overrides[i];
    if (ov?.skip) continue;
    const w = trueCells[i] * pitch;
    const cx = ov?.cx ?? start + (before[i] + (trueCells[i] - 1) / 2) * pitch;
    const half = Math.max(1, w / 2);
    pieces.push({
      text: ov?.text ?? chars[i],
      box: [cx - half, yTop, cx + half, yTop + height],
    });
  }
  return pieces;
}

function makeFakeMeasureContext(
  widths: Record<string, number>,
  defaultWidth = 24,
): {
  ctx: CanvasMeasureContextLike;
  measureText: ReturnType<typeof vi.fn>;
  fontKerningHistory: Array<string | undefined>;
  fontHistory: string[];
} {
  const fontKerningHistory: Array<string | undefined> = [];
  const fontHistory: string[] = [];
  const measureText = vi.fn((text: string) => {
    fontHistory.push(ctx.font);
    fontKerningHistory.push(ctx.fontKerning);
    return { width: widths[text] ?? defaultWidth };
  });
  const ctx: CanvasMeasureContextLike = {
    font: "",
    fontKerning: "auto",
    measureText,
  };
  return { ctx, measureText, fontKerningHistory, fontHistory };
}

afterEach(() => {
  clearCharAdvanceCache();
});

describe("cellsOf DP cell-width solver & OUTLIER clamping", () => {
  const pitch = 30;
  const start = 100;

  const dpCases: Array<{
    name: string;
    text: string;
    trueCells: number[];
    skipIndices?: number[];
  }> = [
    {
      name: "assigns 1 to kana/kanji and 0 to ASCII and ideographic spaces",
      text: "世 界\u3000線",
      trueCells: [1, 0, 1, 0, 1],
      skipIndices: [1, 3],
    },
    {
      name: "solves half-width CJK comma (0.5 cells) between kana",
      text: "あ、い",
      trueCells: [1, 0.5, 1],
      skipIndices: [1],
    },
    {
      name: "solves full-width CJK comma (1 cell) between kana",
      text: "あ、い",
      trueCells: [1, 1, 1],
      skipIndices: [1],
    },
    {
      name: "solves compressed double dashes (0.5 each) between kana",
      text: "あ――い",
      trueCells: [1, 0.5, 0.5, 1],
      skipIndices: [1, 2],
    },
    {
      name: "solves full-width double dashes (1 each) between kana",
      text: "あ――い",
      trueCells: [1, 1, 1, 1],
      skipIndices: [1, 2],
    },
    {
      name: "solves half-width interior brackets between kanji",
      text: "彼「今」日",
      trueCells: [1, 0.5, 1, 0.5, 1],
      skipIndices: [1, 3],
    },
    {
      name: "solves half-width ASCII letters and digits alongside Japanese",
      text: "Lv99の勇者",
      trueCells: [0.5, 0.5, 0.5, 0.5, 1, 1, 1],
    },
    {
      name: "solves full-width rendered ASCII digits when game uses monospace 1-cell grid",
      text: "Lv99の勇者",
      trueCells: [1, 1, 1, 1, 1, 1, 1],
    },
    {
      name: "solves mixed half-width exclamation and full-width ellipsis in one row",
      text: "待て!……本当",
      trueCells: [1, 1, 0.5, 1, 1, 1, 1],
      skipIndices: [2, 3, 4],
    },
  ];

  for (const c of dpCases) {
    it(c.name, () => {
      const anchors = makeAnchorsFromCells(
        c.text,
        c.trueCells,
        start,
        pitch,
        new Set(c.skipIndices ?? []),
      );
      expect(cellsOf(c.text, anchors, pitch)).toEqual(c.trueCells);
    });
  }

  it("clamps per-observation error at OUTLIER so a wild OCR misread cannot corrupt punctuation width", () => {
    // Ground truth: "あ、いう" with comma = 0.5 cells -> centers: あ=100, い=145, う=175.
    // Corrupt `い` to +355px (+11.83 cells off!).
    // Without OUTLIER=0.5 clamping, unclamped L1 ties (or favors 1.0 on slight jitter on `う`);
    // with OUTLIER clamping, `い` caps at 0.5 for both hypotheses so `う` cleanly selects 0.5.
    const found: GlyphAnchor[] = [
      { index: 0, cx: 100 },
      { index: 2, cx: 500 }, // wild OCR misread (+11.83 cells)
      { index: 3, cx: 175.5 }, // slight +0.5px jitter on the lone remaining right inlier
    ];

    expect(OUTLIER).toBe(0.5);
    const cells = cellsOf("あ、いう", found, pitch);
    expect(cells).toEqual([1, 0.5, 1, 1]);
  });

  it("falls back to natural preferred widths when fewer than two observations exist", () => {
    expect(cellsOf("「あ 1」", [{ index: 1, cx: 130 }], pitch)).toEqual([
      1, 1, 0, 0.5, 1,
    ]);
    expect(cellsOf("", [], pitch)).toEqual([]);
    expect(cellsOf("あ、い", [], 0)).toEqual([1, 1, 1]);
  });
});

describe("fitHookGlyphGeometry with DP cellsOf and median re-estimation", () => {
  it("recovers exact pitch from WHOLE_CELL spans and re-estimates start and error using DP cells", () => {
    const pitch = 30;
    const start = 120;
    const text = "世界、12 線";
    const trueCells = [1, 1, 0.5, 0.5, 0.5, 0, 1];
    // Omit punctuation and space boxes (as OCR often trims or drops them).
    const pieces = makePiecesFromCells(text, trueCells, start, pitch, 500, 32, {
      2: { skip: true },
      5: { skip: true },
    });

    const geom = fitHookGlyphGeometry([text], [pieces]);
    expect(geom).not.toBeNull();
    expect(geom!.pitch).toBeCloseTo(pitch, 2);
    expect(geom!.rows[0].cells).toEqual(trueCells);
    expect(geom!.rows[0].start).toBeCloseTo(start, 2);
    expect(geom!.error).toBeCloseTo(0, 2);

    // Every character center matches the ground-truth DP grid.
    expect(cellCentre(geom!, 0, 0)).toBeCloseTo(120, 2); // 世
    expect(cellCentre(geom!, 0, 1)).toBeCloseTo(150, 2); // 界
    expect(cellCentre(geom!, 0, 2)).toBeCloseTo(172.5, 2); // 、 (0.5 cell)
    expect(cellCentre(geom!, 0, 3)).toBeCloseTo(187.5, 2); // 1 (0.5 cell)
    expect(cellCentre(geom!, 0, 4)).toBeCloseTo(202.5, 2); // 2 (0.5 cell)
    expect(cellCentre(geom!, 0, 6)).toBeCloseTo(225, 2); // 線 (after 0-cell space)
  });

  it("keeps row start and median error accurate when one matched OCR box is wildly misplaced", () => {
    const pitch = 28;
    const start = 80;
    const text = "今日は、いい天気";
    const trueCells = [1, 1, 1, 0.5, 1, 1, 1, 1];
    const pieces = makePiecesFromCells(text, trueCells, start, pitch, 420, 30, {
      3: { skip: true },
      5: { cx: 650 }, // misread box for second `い`
    });

    const geom = fitHookGlyphGeometry([text], [pieces]);
    expect(geom).not.toBeNull();
    expect(geom!.pitch).toBeCloseTo(pitch, 1);
    expect(geom!.rows[0].cells).toEqual(trueCells);
    expect(geom!.rows[0].start).toBeCloseTo(start, 1);
    expect(geom!.error).toBeLessThan(1);
  });
});

describe("measureCharAdvance, cellMargins & glyphDrift", () => {
  it("sets font and fontKerning='none' and caches advances per (font, char)", () => {
    const fake = makeFakeMeasureContext({ あ: 24, "1": 13.5 });

    const first = measureCharAdvance("あ", "24px 'Noto Sans JP'", {
      context: fake.ctx,
    });
    const second = measureCharAdvance("あ", "24px 'Noto Sans JP'", {
      context: fake.ctx,
    });
    const differentFont = measureCharAdvance("あ", "32px 'Noto Sans JP'", {
      context: fake.ctx,
    });
    const digit = measureCharAdvance("1", "24px 'Noto Sans JP'", {
      context: fake.ctx,
    });

    expect(first).toBe(24);
    expect(second).toBe(24);
    expect(differentFont).toBe(24);
    expect(digit).toBe(13.5);
    expect(fake.measureText).toHaveBeenCalledTimes(3);
    expect(fake.fontKerningHistory).toEqual(["none", "none", "none"]);
    expect(fake.fontHistory).toEqual([
      "24px 'Noto Sans JP'",
      "32px 'Noto Sans JP'",
      "24px 'Noto Sans JP'",
    ]);
  });

  it("supports an injectable measurer and falls back deterministically when Canvas 2D is unavailable", () => {
    const injected = vi.fn((ch: string) => (ch === "あ" ? 27 : 14));
    expect(
      measureCharAdvance("あ", "24px sans-serif", { measureAdvance: injected }),
    ).toBe(27);
    expect(injected).toHaveBeenCalledWith("あ", "24px sans-serif");

    // Explicit null context exercises the deterministic fallback path (jsdom/headless).
    expect(
      measureCharAdvance("漢", "30px sans-serif", { context: null }),
    ).toBe(30);
    expect(
      measureCharAdvance("7", "30px sans-serif", { context: null }),
    ).toBe(15);
    expect(
      measureCharAdvance("", "30px sans-serif", { context: null }),
    ).toBe(0);
  });

  it("computes CJK opening/closing punctuation trims and symmetric centered margins", () => {
    const fixed30 = (ch: string) => (ch === "1" ? 16 : 30);

    // Opening bracket in 0.5 cell (target 15, advance 30): trim 15px from the empty left side.
    expect(cellMargins("「", 0.5, 30, "30px sans-serif", fixed30)).toEqual({
      left: -15,
      right: 0,
    });

    // Closing bracket & comma in 0.5 cell: trim 15px from the empty right side.
    expect(cellMargins("」", 0.5, 30, "30px sans-serif", fixed30)).toEqual({
      left: 0,
      right: -15,
    });
    expect(cellMargins("、", 0.5, 30, "30px sans-serif", fixed30)).toEqual({
      left: 0,
      right: -15,
    });

    // Centered glyph (digit with 16px advance in 15px target cell): split -1px evenly.
    expect(cellMargins("1", 0.5, 30, "30px sans-serif", fixed30)).toEqual({
      left: -0.5,
      right: -0.5,
    });

    // Full-width kana matching pitch: zero margins.
    expect(cellMargins("あ", 1, 30, "30px sans-serif", fixed30)).toEqual({
      left: 0,
      right: 0,
    });
  });

  it("measures cumulative glyphDrift and confirms cellMargins completely eliminate drift", () => {
    const chars = ["「", "あ", "、", "い", "」"];
    const cells = [0.5, 1, 0.5, 1, 0.5];
    const pitchPx = 30;
    const font = "30px sans-serif";
    const fullWidthFont = () => 30;

    // Without margin compensation, each 0.5-cell punctuation rendered at 30px adds +15px drift.
    const rawDrift = glyphDrift(chars, cells, pitchPx, font, fullWidthFont);
    expect(rawDrift).toEqual([7.5, 15, 22.5, 30, 37.5]);

    // Applying computeRowCellMargins makes every glyph's effective footprint equal cells[i] * pitchPx.
    const margins = computeRowCellMargins(
      chars,
      cells,
      pitchPx,
      font,
      fullWidthFont,
    );
    const compensatedAdvances = chars.map(
      (_, i) => margins[i].left + fullWidthFont() + margins[i].right,
    );
    let idx = 0;
    const compensatedDrift = glyphDrift(
      chars,
      cells,
      pitchPx,
      font,
      () => compensatedAdvances[idx++],
    );
    expect(compensatedDrift).toEqual([0, 0, 0, 0, 0]);
  });

  it("reports zero drift when measured advances already match DP cell widths", () => {
    const chars = ["L", "v", "9", "の"];
    const cells = [0.5, 0.5, 0.5, 1];
    const pitchPx = 28;
    const exact = (ch: string) => (ch === "の" ? 28 : 14);
    expect(glyphDrift(chars, cells, pitchPx, "28px sans-serif", exact)).toEqual(
      [0, 0, 0, 0],
    );
  });
});

describe("separateSpeakerNames (splitSpeakerName & alignment enforcement)", () => {
  const positiveCases: Array<{
    name: string;
    input: string;
    speaker: string;
    dialogue: string;
  }> = [
    {
      name: "splits Name\\n「dialogue」",
      input: "紅莉栖\n「何を言っているの？」",
      speaker: "紅莉栖",
      dialogue: "「何を言っているの？」",
    },
    {
      name: "splits unknown speaker ？？？\\n『dialogue』",
      input: "？？？\n『聞こえますか……？』",
      speaker: "？？？",
      dialogue: "『聞こえますか……？』",
    },
    {
      name: "splits 【Name】dialogue",
      input: "【主人公】「おはようございます」",
      speaker: "主人公",
      dialogue: "「おはようございます」",
    },
    {
      name: "splits 【Name】\\ndialogue",
      input: "【アリス】\n今日もいい天気だね。",
      speaker: "アリス",
      dialogue: "今日もいい天気だね。",
    },
    {
      name: "splits inline Name「dialogue」",
      input: "ゆきの「おはよう！」",
      speaker: "ゆきの",
      dialogue: "「おはよう！」",
    },
    {
      name: "splits inline Name『dialogue』",
      input: "牧瀬紅莉栖『こちらこそ』",
      speaker: "牧瀬紅莉栖",
      dialogue: "『こちらこそ』",
    },
    {
      name: "splits Name：dialogue (full-width colon)",
      input: "アリス：こんにちは",
      speaker: "アリス",
      dialogue: "こんにちは",
    },
    {
      name: "splits Name: dialogue (ASCII colon with space)",
      input: "Alice: Hello there!",
      speaker: "Alice",
      dialogue: "Hello there!",
    },
  ];

  for (const c of positiveCases) {
    it(c.name, () => {
      expect(splitSpeakerName(c.input)).toEqual({
        speaker: c.speaker,
        dialogue: c.dialogue,
      });
    });
  }

  const negativeCases: Array<{ name: string; input: string }> = [
    { name: "plain narration", input: "今日はいい天気だね。" },
    { name: "quoted dialogue without speaker", input: "「おはようございます」" },
    {
      name: "mid-sentence narration quote",
      input: "彼は「ありがとう」と言った。",
    },
    {
      name: "two-line vertical/narration text without dialogue quote",
      input: "右列テキスト\n左列テキスト",
    },
    { name: "bare timestamp", input: "12:30" },
    { name: "sentence containing timestamp", input: "時刻は12:30になった。" },
    { name: "URL containing colon", input: "https://example.com/path" },
    { name: "standalone bracketed header with no dialogue", input: "【第一章】" },
    {
      name: "question line followed by quoted reply",
      input: "本当？\n「そうだよ」",
    },
  ];

  for (const c of negativeCases) {
    it(`does not misclassify ${c.name}`, () => {
      expect(splitSpeakerName(c.input)).toEqual({
        speaker: null,
        dialogue: c.input.trim(),
      });
    });
  }

  it("keeps speaker nameplates out of alignHookToOcrBoxes when separateSpeakerNames is enabled", () => {
    const ocrLines: OcrLine[] = [
      { text: "紅莉栖", x: 100, y: 440, width: 96, height: 28, confidence: 0.98 },
      {
        text: "「何を言っているの？」",
        x: 100,
        y: 500,
        width: 340,
        height: 32,
        confidence: 0.97,
      },
    ];
    const hookText = "紅莉栖\n「何を言っているの？」";

    const separated = alignHookToOcrBoxes(hookText, ocrLines, {
      separateSpeakerNames: true,
    });
    expect(separated).toHaveLength(1);
    expect(separated[0].text).toBe("「何を言っているの？」");
    expect(separated[0].y).toBe(500);

    const combined = alignHookToOcrBoxes(hookText, ocrLines, {
      separateSpeakerNames: false,
    });
    expect(combined.map((s) => s.text)).toEqual([
      "紅莉栖",
      "「何を言っているの？」",
    ]);
  });

  it("drops speaker nameplate row in fitHookGlyphGeometry and prepareHookDialogueRows when enabled", () => {
    const prepared = prepareHookDialogueRows(["アリス", "「世界線」"], {
      separateSpeakerNames: true,
    });
    expect(prepared).toEqual({
      speaker: "アリス",
      dialogue: "「世界線」",
      rows: ["「世界線」"],
      droppedSpeakerRow: true,
    });

    const speakerPieces = makePiecesFromCells("アリス", [1, 1, 1], 100, 26, 440);
    const dialogueCells = [1, 1, 1, 1, 1];
    const dialoguePieces = makePiecesFromCells(
      "「世界線」",
      dialogueCells,
      120,
      30,
      500,
    );

    const geom = fitHookGlyphGeometry(
      ["アリス", "「世界線」"],
      [speakerPieces, dialoguePieces],
      { separateSpeakerNames: true },
    );
    expect(geom).not.toBeNull();
    expect(geom!.speaker).toBe("アリス");
    expect(geom!.rows).toHaveLength(1);
    expect(geom!.pitch).toBeCloseTo(30, 1);
    expect(geom!.rows[0].start).toBeCloseTo(120, 1);
  });
});
