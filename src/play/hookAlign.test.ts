import { describe, expect, it } from "vitest";
import type { OcrLine, OverlayStateSnapshot } from "../services/types";
import { computeAlignedSpans, computeInteractiveRects } from "./hookAlign";

function makeOverlayState(
  overrides: Partial<OverlayStateSnapshot> = {},
): OverlayStateSnapshot {
  return {
    visible: true,
    config: {
      mode: "floating_card",
      opacity: 0.88,
      fontSizePx: 26,
      maxWidthPx: 920,
      clickThrough: true,
      autoPauseOnLookup: false,
      showFurigana: true,
      gamepadMode: "game",
      cardRectNorm: { x: 0.1, y: 0.74, width: 0.8, height: 0.2 },
    },
    currentLineId: "line-1",
    currentText: "今日は本当にいい天気だね。",
    alignedSpans: [],
    lookupPaused: false,
    gamescopeLeaseUntilMs: null,
    platform: {
      os: "linux",
      compositor: "hyprland",
      layerShellAvailable: true,
      gamescopeDetected: false,
      nonActivatingSupported: true,
      windowTitle: "Kyaru — Overlay",
      overlaySupported: true,
      nativeWindowActive: false,
      excludeFromCapture: true,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
    },
    ...overrides,
  };
}

describe("hookAlign", () => {
  it("aligns hooked dialogue proportionally onto matching OCR dialogue boxes while skipping nameplates", () => {
    const ocr: OcrLine[] = [
      {
        text: "由岐",
        x: 80,
        y: 540,
        width: 90,
        height: 30,
        confidence: 0.96,
      },
      {
        text: "今日は本当にいい天気だね、",
        x: 80,
        y: 610,
        width: 600,
        height: 38,
        confidence: 0.95,
      },
      {
        text: "一緒に学校へ行こうよ！",
        x: 80,
        y: 656,
        width: 520,
        height: 38,
        confidence: 0.94,
      },
    ];

    const spans = computeAlignedSpans(
      "今日は本当にいい天気だね、一緒に学校へ行こうよ！",
      ocr,
    );

    expect(spans).toHaveLength(2);
    expect(spans[0].y).toBe(610);
    expect(spans[1].y).toBe(656);
    expect(spans[0].sourceLineIndex).toBe(1);
    expect(spans[1].sourceLineIndex).toBe(2);
    expect(spans.map((s) => s.text).join("")).toBe(
      "今日は本当にいい天気だね、一緒に学校へ行こうよ！",
    );
  });

  it("maps explicit multi-line hooked dialogue 1:1 when line counts match", () => {
    const ocr: OcrLine[] = [
      {
        text: "ｶﾞﾗｽの向こう",
        x: 100,
        y: 600,
        width: 400,
        height: 36,
        confidence: 0.9,
      },
      {
        text: "景色が見える",
        x: 100,
        y: 644,
        width: 380,
        height: 36,
        confidence: 0.92,
      },
    ];

    const spans = computeAlignedSpans("ガラスの向こう\n景色が見える", ocr);

    expect(spans).toHaveLength(2);
    expect(spans[0].text).toBe("ガラスの向こう");
    expect(spans[1].text).toBe("景色が見える");
  });

  it("returns raw OCR lines when hook text is empty and ignores zero-size boxes", () => {
    const ocr: OcrLine[] = [
      { text: "ignored", x: 0, y: 0, width: 0, height: 20, confidence: 0.8 },
      { text: "  ", x: 10, y: 10, width: 100, height: 20, confidence: 0.8 },
      { text: "有効行", x: 40, y: 500, width: 200, height: 32, confidence: 0.93 },
    ];

    const spans = computeAlignedSpans("   ", ocr);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      text: "有効行",
      x: 40,
      y: 500,
      width: 200,
      height: 32,
      sourceLineIndex: 2,
    });
  });

  it("computes floating_card and in_place_aligned interactive rects for click-through masking", () => {
    const hidden = makeOverlayState({ visible: false });
    expect(computeInteractiveRects(hidden, 1280, 720)).toEqual([]);

    const floating = makeOverlayState();
    const floatingRects = computeInteractiveRects(floating, 1280, 720);
    expect(floatingRects).toHaveLength(1);
    expect(floatingRects[0].x).toBeCloseTo(128);
    expect(floatingRects[0].y).toBeCloseTo(532.8);
    expect(floatingRects[0].width).toBeCloseTo(1024);
    expect(floatingRects[0].height).toBeCloseTo(144);

    const alignedPixels = makeOverlayState({
      config: {
        ...floating.config,
        mode: "in_place_aligned",
      },
      alignedSpans: [
        {
          text: "今日は",
          x: 120,
          y: 600,
          width: 320,
          height: 40,
          confidence: 0.95,
          sourceLineIndex: 0,
        },
        {
          text: "天気だね",
          x: 0.1,
          y: 0.8,
          width: 0.5,
          height: 0.05,
          confidence: 0.91,
          sourceLineIndex: 1,
        },
      ],
    });
    const alignedRects = computeInteractiveRects(alignedPixels, 1280, 720);
    expect(alignedRects).toHaveLength(2);
    expect(alignedRects[0]).toEqual({ x: 120, y: 600, width: 320, height: 40 });
    expect(alignedRects[1].x).toBeCloseTo(128);
    expect(alignedRects[1].y).toBeCloseTo(576);
    expect(alignedRects[1].width).toBeCloseTo(640);
    expect(alignedRects[1].height).toBeCloseTo(36);
  });
});
