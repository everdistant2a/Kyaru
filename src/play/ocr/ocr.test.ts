import { describe, expect, it, vi } from "vitest";
import type { OcrLine } from "../../services/types";
import {
  computeLetterboxViewport,
  mapOcrLineToViewport,
} from "./boxes";
import { filterFuriganaLines } from "./furigana";
import { alignHookToOcrBoxes, fitHookGlyphGeometry } from "./incremental";
import { groupLinesIntoBlocks, sortLinesInReadingOrder } from "./lineBoxes";
import type { ObservedLine } from "./observation";
import {
  OcrScheduler,
  type SchedulerCaptureSample,
  type SchedulerOcrResult,
  type TimerAdapter,
} from "./ocrScheduler";
import { StableLineGate } from "./stableLineGate";
import {
  bestWatcher,
  resolveWatcher,
  type OcrEngineCapability,
  type WatcherChoice,
} from "./watcher";

function makeFakeClock(startMs = 10_000) {
  let nowMs = startMs;
  const scheduled: Array<{ id: number; at: number; fn: () => void }> = [];
  let nextId = 1;
  const timers: TimerAdapter = {
    setTimeout(fn, ms) {
      const id = nextId++;
      scheduled.push({ id, at: nowMs + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      const idx = scheduled.findIndex((t) => t.id === handle);
      if (idx >= 0) scheduled.splice(idx, 1);
    },
  };
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    timers,
  };
}

function makeObservedLine(
  text: string,
  x = 100,
  y = 500,
  width = 300,
  height = 36,
): ObservedLine {
  return { text, box: { x, y, width, height } };
}

describe("watcher selection & fallback (Kimochi watcher.ts)", () => {
  const cases: Array<{
    name: string;
    ocrMode: string;
    engines: Partial<Record<string, OcrEngineCapability>>;
    choice?: WatcherChoice;
    language?: string;
    expected: ReturnType<typeof resolveWatcher>;
  }> = [
    {
      name: "local fast engine watches itself (paddle_ocr)",
      ocrMode: "paddle_ocr",
      engines: {
        ppocr: { available: true, accelerator: "cpu" },
        meikiocr: { available: true, accelerator: "cpu" },
      },
      expected: { kind: "text", engine: "ppocr", because: "selected" },
    },
    {
      name: "self-watcher engine watches itself (vocr6)",
      ocrMode: "vocr6",
      engines: {
        vocr: { available: true },
        ppocr: { available: true, accelerator: "cuda" },
      },
      expected: { kind: "text", engine: "vocr", because: "selected" },
    },
    {
      name: "online Google Lens prefers PaddleOCR on GPU over OS engines",
      ocrMode: "google_lens",
      engines: {
        ppocr: { available: true, accelerator: "cuda" },
        oneocr: { available: true },
        meikiocr: { available: true },
      },
      expected: { kind: "text", engine: "ppocr", because: "best" },
    },
    {
      name: "online Google Lens prefers OneOCR over CPU PaddleOCR and MeikiOCR",
      ocrMode: "google_lens",
      engines: {
        ppocr: { available: true, accelerator: "cpu" },
        oneocr: { available: true },
        meikiocr: { available: true },
      },
      expected: { kind: "text", engine: "oneocr", because: "best" },
    },
    {
      name: "Manga OCR falls back to MeikiOCR for Japanese when only MeikiOCR is installed",
      ocrMode: "manga_ocr",
      engines: {
        mangaocr: { available: true },
        meikiocr: { available: true },
      },
      language: "ja",
      expected: { kind: "text", engine: "meikiocr", because: "best" },
    },
    {
      name: "MeikiOCR is skipped for non-Japanese languages, falling back to image",
      ocrMode: "google_lens",
      engines: {
        meikiocr: { available: true },
      },
      language: "en",
      expected: { kind: "image", because: "none" },
    },
    {
      name: "explicit user watcher choice is honoured for online engine",
      ocrMode: "google_lens",
      engines: {
        ppocr: { available: true, accelerator: "cuda" },
        meikiocr: { available: true },
      },
      choice: "meikiocr",
      expected: { kind: "text", engine: "meikiocr", because: "chosen" },
    },
    {
      name: "no local watcher installed falls back to image comparison",
      ocrMode: "google_lens",
      engines: {},
      expected: { kind: "image", because: "none" },
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(
        resolveWatcher(c.ocrMode, c.engines, c.choice ?? "auto", c.language ?? "ja"),
      ).toEqual(c.expected);
    });
  }

  it("bestWatcher prioritizes GPU ppocr > livetext > oneocr > CPU ppocr > meikiocr", () => {
    expect(
      bestWatcher({
        livetext: { available: true },
        oneocr: { available: true },
        ppocr: { available: true, accelerator: "cpu" },
      }),
    ).toBe("livetext");
  });
});

describe("StableLineGate (per-line readiness)", () => {
  it("settles a stationary line even while an unrelated HUD line changes every tick", () => {
    const gate = new StableLineGate();
    const menu = makeObservedLine("セーブする", 40, 120, 160, 32);

    expect(
      gate.observe([menu, makeObservedLine("12:01", 900, 20, 80, 24)], 3, 2),
    ).toBe(false);
    expect(
      gate.observe([menu, makeObservedLine("12:02", 900, 20, 80, 24)], 3, 2),
    ).toBe(true);

    // Covering the settled line prevents re-triggering while it stays visible.
    gate.cover([menu]);
    expect(
      gate.observe([menu, makeObservedLine("12:03", 900, 20, 80, 24)], 3, 2),
    ).toBe(false);

    // A single missed tick does not uncover the line; two consecutive misses do.
    expect(gate.observe([makeObservedLine("12:04", 900, 20, 80, 24)], 3, 2)).toBe(
      false,
    );
    expect(gate.observe([makeObservedLine("12:05", 900, 20, 80, 24)], 3, 2)).toBe(
      false,
    );
    // Re-appearing menu item now needs 2 ticks to settle again.
    expect(gate.observe([menu], 3, 2)).toBe(false);
    expect(gate.observe([menu], 3, 2)).toBe(true);
  });
});

describe("OcrScheduler (adaptive settle loop, dedup, hold, backoff)", () => {
  it("waits for stableObservations, ignores punctuation jitter, and suppresses duplicate submissions", async () => {
    const clock = makeFakeClock(10_000);
    const samples: SchedulerCaptureSample<string>[] = [
      {
        frame: "f1",
        observation: {
          text: "今日はいい天気だね",
          lines: [makeObservedLine("今日はいい天気だね")],
        },
      },
      {
        // Punctuation jitter still shares stabilityKey -> settles on 2nd tick.
        frame: "f2",
        observation: {
          text: "今日はいい天気だね。",
          lines: [makeObservedLine("今日はいい天気だね。")],
        },
      },
      {
        // Unchanged 3rd tick -> already submitted, no extra recognize call.
        frame: "f3",
        observation: {
          text: "今日はいい天気だね。",
          lines: [makeObservedLine("今日はいい天気だね。")],
        },
      },
    ];
    let idx = 0;
    const recognize = vi.fn(
      async (frame: string): Promise<SchedulerOcrResult> => ({
        fullText: `今日はいい天気だね。(${frame})`,
      }),
    );
    const onResult = vi.fn();

    const scheduler = new OcrScheduler<string>(
      {
        now: clock.now,
        timers: clock.timers,
        captureFrame: async () => samples[Math.min(idx++, samples.length - 1)],
        recognize,
        onResult,
      },
      { stableObservations: 2, minRequestSpacingMs: 500 },
    );

    expect(await scheduler.tick()).toBe("observed");
    expect(recognize).not.toHaveBeenCalled();

    clock.advance(250);
    expect(await scheduler.tick()).toBe("requested");
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(recognize).toHaveBeenCalledWith("f2");
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ fullText: "今日はいい天気だね。(f2)" }),
      "f2",
      expect.objectContaining({ publish: true, reason: "settled" }),
    );

    clock.advance(600);
    expect(await scheduler.tick()).toBe("observed");
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it("defers recognition while held during lookup and backs off + suspends after consecutive errors", async () => {
    const clock = makeFakeClock(20_000);
    const recognize = vi.fn(async () => ({ fullText: "テスト" }));
    const onResult = vi.fn();
    let shouldFail = false;

    const scheduler = new OcrScheduler<string>(
      {
        now: clock.now,
        timers: clock.timers,
        captureFrame: async () => {
          if (shouldFail) throw new Error("capture failed");
          return {
            frame: "f-hold",
            observation: {
              text: "テスト",
              lines: [makeObservedLine("テスト")],
            },
          };
        },
        recognize,
        onResult,
      },
      {
        stableObservations: 2,
        minRequestSpacingMs: 0,
        errorBackoffMs: 1000,
        maxConsecutiveErrors: 2,
      },
    );

    scheduler.holdRequestsUntil(25_000);
    expect(await scheduler.tick()).toBe("observed");
    expect(await scheduler.tick()).toBe("deferred");
    expect(recognize).not.toHaveBeenCalled();

    clock.advance(6_000);
    expect(await scheduler.tick()).toBe("requested");
    expect(recognize).toHaveBeenCalledTimes(1);

    // Consecutive errors trigger backoff then suspend.
    shouldFail = true;
    expect(await scheduler.tick()).toBe("error");
    expect(await scheduler.tick()).toBe("backoff");
    clock.advance(2_000);
    expect(await scheduler.tick()).toBe("error");
    expect(scheduler.state).toBe("suspended");
  });
});

describe("lineBoxes, furigana, letterbox mapping & incremental glyph alignment", () => {
  const layoutCases: Array<{
    name: string;
    orientation: "horizontal" | "vertical";
    lines: OcrLine[];
    expectedOrder: string[];
  }> = [
    {
      name: "horizontal lines sort top-to-bottom, then left-to-right",
      orientation: "horizontal",
      lines: [
        { text: "二行目", x: 100, y: 200, width: 220, height: 32, confidence: 0.95 },
        { text: "一行目右", x: 340, y: 100, width: 120, height: 32, confidence: 0.95 },
        { text: "一行目左", x: 100, y: 100, width: 180, height: 32, confidence: 0.95 },
      ],
      expectedOrder: ["一行目左", "一行目右", "二行目"],
    },
    {
      name: "vertical columns sort right-to-left, then top-to-bottom",
      orientation: "vertical",
      lines: [
        { text: "左列", x: 100, y: 80, width: 32, height: 220, confidence: 0.95 },
        { text: "右列下", x: 300, y: 260, width: 32, height: 120, confidence: 0.95 },
        { text: "右列上", x: 300, y: 80, width: 32, height: 140, confidence: 0.95 },
      ],
      expectedOrder: ["右列上", "右列下", "左列"],
    },
  ];

  for (const c of layoutCases) {
    it(c.name, () => {
      const sorted = sortLinesInReadingOrder(c.lines, c.orientation);
      expect(sorted.map((l) => l.text)).toEqual(c.expectedOrder);
    });
  }

  it("filters vertical and horizontal furigana ruby lines while preserving main text", () => {
    const horizontalWithRuby: OcrLine[] = [
      { text: "かんじ", x: 120, y: 180, width: 60, height: 14, confidence: 0.9 },
      { text: "漢字を読む", x: 100, y: 200, width: 240, height: 34, confidence: 0.98 },
    ];
    expect(
      filterFuriganaLines(horizontalWithRuby, {
        enabled: true,
        strength: 50,
        orientation: "horizontal",
      }).map((l) => l.text),
    ).toEqual(["漢字を読む"]);

    const verticalWithRuby: OcrLine[] = [
      { text: "せかい", x: 340, y: 110, width: 14, height: 70, confidence: 0.9 },
      { text: "世界が変わる", x: 300, y: 100, width: 36, height: 240, confidence: 0.98 },
    ];
    expect(
      groupLinesIntoBlocks(verticalWithRuby, {
        orientation: "vertical",
        furigana: { enabled: true, strength: 50, orientation: "vertical" },
      })[0]?.lines.map((l) => l.text),
    ).toEqual(["世界が変わる"]);
  });

  it("maps OCR coordinates accurately across letterboxed viewports", () => {
    // 16:9 image (1920x1080) inside a 1000x1000 square container -> 1000x562.5 centered vertically
    const vp = computeLetterboxViewport(1920, 1080, 1000, 1000);
    expect(vp.drawWidth).toBeCloseTo(1000, 3);
    expect(vp.drawHeight).toBeCloseTo(562.5, 3);
    expect(vp.offsetX).toBe(0);
    expect(vp.offsetY).toBeCloseTo(218.75, 3);

    const mapped = mapOcrLineToViewport(
      { text: "テスト", x: 960, y: 540, width: 192, height: 108, confidence: 1 },
      vp,
    );
    expect(mapped.x).toBeCloseTo(500, 2);
    expect(mapped.y).toBeCloseTo(500, 2);
    expect(mapped.width).toBeCloseTo(100, 2);
    expect(mapped.height).toBeCloseTo(56.25, 2);
  });

  it("fits Hook+OCR glyph geometry and aligns hooked text onto ordered OCR lines", () => {
    const geom = fitHookGlyphGeometry(
      ["世界線"],
      [
        [
          { text: "世", box: [100, 500, 130, 532] },
          { text: "界", box: [130, 500, 160, 532] },
          { text: "線", box: [160, 500, 190, 532] },
        ],
      ],
    );
    expect(geom).not.toBeNull();
    expect(geom!.pitch).toBeCloseTo(30, 1);
    expect(geom!.rows[0].used).toBe(3);

    const spans = alignHookToOcrBoxes("右列テキスト\n左列テキスト", [
      { text: "左列", x: 100, y: 80, width: 32, height: 220, confidence: 0.95 },
      { text: "右列", x: 300, y: 80, width: 32, height: 220, confidence: 0.95 },
    ]);
    expect(spans.map((s) => s.text)).toEqual(["右列テキスト", "左列テキスト"]);
  });
});
