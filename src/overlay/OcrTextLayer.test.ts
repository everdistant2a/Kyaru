import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import type {
  GlyphAlignmentSpan,
  OcrBlock,
  OcrLine,
  OverlayConfig,
  OverlayStateSnapshot,
} from "../services/types";
import { OcrTextLayer, reconcileOcrBoxesWithHook } from "./OcrTextLayer";

const BASE_CONFIG: OverlayConfig = {
  mode: "in_place_aligned",
  opacity: 0.88,
  fontSizePx: 24,
  maxWidthPx: 860,
  clickThrough: true,
  autoPauseOnLookup: false,
  showFurigana: false,
  gamepadMode: "game",
  cardRectNorm: { x: 0.1, y: 0.72, width: 0.8, height: 0.2 },
  showCard: "always",
  cardLook: "theme",
  ocrLook: "theme",
  highlightColor: "#facc15",
  highlightOpacity: 0.32,
  outlineLookedUpWord: true,
  dictionaryOpacity: 0.96,
  groupTextRegions: false,
  debugOverlay: false,
};

function makeSnapshot(
  overrides: Omit<Partial<OverlayStateSnapshot>, "config"> & {
    config?: Partial<OverlayConfig>;
  } = {},
): OverlayStateSnapshot {
  const { config: configOverrides, ...rest } = overrides;
  return {
    visible: true,
    currentLineId: null,
    currentText: "",
    alignedSpans: [],
    ocrLines: [],
    ocrBlocks: [],
    ocrEngine: "meiki_ocr",
    ocrScanning: false,
    ocrFrameWidth: 1920,
    ocrFrameHeight: 1080,
    ocrCropNorm: null,
    lookupPaused: false,
    gamescopeLeaseUntilMs: null,
    platform: {
      os: "linux",
      compositor: "hyprland",
      layerShellAvailable: true,
      gamescopeDetected: false,
      nonActivatingSupported: true,
      shiftGateSupported: true,
      windowTitle: "Kyaru Overlay",
      overlaySupported: true,
      nativeWindowActive: true,
      excludeFromCapture: true,
      bounds: null,
    },
    ...rest,
    config: {
      ...BASE_CONFIG,
      ...configOverrides,
    },
  };
}

function mountLayer(callbacks?: ConstructorParameters<typeof OcrTextLayer>[1]) {
  const stage = document.createElement("div");
  document.body.appendChild(stage);
  const layer = new OcrTextLayer(stage, callbacks);
  return { stage, layer };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("OcrTextLayer", () => {
  it("orders boxes in reading order and populates 10-box cross-box lookahead for horizontal and vertical layouts", () => {
    const { stage, layer } = mountLayer();

    // 12 horizontal boxes intentionally provided out of reading order.
    const horizontalLines: OcrLine[] = Array.from({ length: 12 }, (_, i) => ({
      text: `H${i}`,
      x: (i % 4) * 140 + 40,
      y: Math.floor(i / 4) * 80 + 40,
      width: 100,
      height: 28,
      confidence: 0.99,
    })).reverse();

    layer.update({
      snapshot: makeSnapshot({ ocrLines: horizontalLines }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    const hBoxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(hBoxes).toHaveLength(12);
    expect(
      hBoxes.map((b) => b.querySelector(".kyaru-ocr-text")?.textContent),
    ).toEqual([
      "H0",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
      "H7",
      "H8",
      "H9",
      "H10",
      "H11",
    ]);
    expect(hBoxes[0].getAttribute("data-orientation")).toBe("horizontal");
    // Box 0 lookahead concatenates up to the next 10 boxes (H1..H10), excluding H11.
    expect(
      hBoxes[0].querySelector(".kyaru-ocr-lookahead")?.textContent,
    ).toBe("H1H2H3H4H5H6H7H8H9H10");
    expect(
      hBoxes[10].querySelector(".kyaru-ocr-lookahead")?.textContent,
    ).toBe("H11");
    expect(
      hBoxes[11].querySelector(".kyaru-ocr-lookahead")?.textContent,
    ).toBe("");

    // Vertical layout (tall boxes: height > width * 1.35): right-to-left columns, top-to-bottom within column.
    const verticalLines: OcrLine[] = [
      // Left column (second in reading order)
      { text: "左二", x: 200, y: 260, width: 32, height: 120, confidence: 0.98 },
      { text: "左一", x: 200, y: 80, width: 32, height: 120, confidence: 0.98 },
      // Right column (first in reading order)
      { text: "右二", x: 700, y: 260, width: 32, height: 120, confidence: 0.98 },
      { text: "右一", x: 700, y: 80, width: 32, height: 120, confidence: 0.98 },
    ];

    layer.update({
      snapshot: makeSnapshot({ ocrLines: verticalLines }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    const vBoxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(
      vBoxes.map((b) => b.querySelector(".kyaru-ocr-text")?.textContent),
    ).toEqual(["右一", "右二", "左一", "左二"]);
    expect(vBoxes[0].getAttribute("data-orientation")).toBe("vertical");
    expect(
      vBoxes[0].querySelector(".kyaru-ocr-lookahead")?.textContent,
    ).toBe("右二左一左二");
  });

  it("expands the starting box, highlights the cross-box match, swallows subsequent boxes, and restores on clearMatch", () => {
    const { stage, layer } = mountLayer();

    layer.update({
      snapshot: makeSnapshot({
        ocrLines: [
          { text: "あのねお好", x: 60, y: 200, width: 150, height: 30, confidence: 0.98 },
          { text: "み", x: 220, y: 200, width: 34, height: 30, confidence: 0.98 },
          { text: "焼き店", x: 260, y: 200, width: 96, height: 30, confidence: 0.98 },
          { text: "へ行こう", x: 370, y: 200, width: 120, height: 30, confidence: 0.98 },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    // Hit-test inside box 0 at character offset 3 ("お") -> query includes cross-box lookahead.
    const hit = layer.hitTestPoint(60 + 150 * 0.65, 215);
    expect(hit).not.toBeNull();
    expect(hit?.boxIndex).toBe(0);
    expect(hit?.charOffset).toBe(3);
    expect(hit?.query).toBe("お好み焼き店へ行こう");

    // Match "お好み焼き" (length 5) starting at box 0 charOffset 3 -> spans box 0, box 1, and part of box 2.
    const applied = layer.applyMatch(0, 3, 5);
    expect(applied).toEqual({
      boxIndex: 0,
      charOffset: 3,
      matchLength: 5,
      matchedText: "お好み焼き",
      swallowedBoxIndices: [1, 2],
    });

    const boxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(boxes[0].getAttribute("data-expanded")).toBe("true");
    expect(boxes[0].querySelector(".kyaru-ocr-match")?.textContent).toBe(
      "お好み焼き",
    );
    // Unmatched prefix ("あのね") and unconsumed suffix of box 2 ("店") stay visible in box 0.
    expect(boxes[0].querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "あのねお好み焼き店",
    );

    expect(boxes[1].getAttribute("data-swallowed")).toBe("true");
    expect(boxes[1].hasAttribute("data-overlay-hit")).toBe(false);
    expect(boxes[2].getAttribute("data-swallowed")).toBe("true");
    expect(boxes[2].hasAttribute("data-overlay-hit")).toBe(false);
    expect(boxes[3].hasAttribute("data-swallowed")).toBe(false);

    // Clearing the match restores every box's original text, attributes, and hit regions.
    layer.clearMatch();
    expect(boxes[0].hasAttribute("data-expanded")).toBe(false);
    expect(boxes[0].querySelector(".kyaru-ocr-match")).toBeNull();
    expect(boxes[0].querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "あのねお好",
    );
    expect(boxes[0].querySelector(".kyaru-ocr-lookahead")?.textContent).toBe(
      "み焼き店へ行こう",
    );
    expect(boxes[1].hasAttribute("data-swallowed")).toBe(false);
    expect(boxes[1].getAttribute("data-overlay-hit")).toBe("ocr-box-1");
    expect(boxes[2].hasAttribute("data-swallowed")).toBe(false);
    expect(boxes[2].getAttribute("data-overlay-hit")).toBe("ocr-box-2");
  });

  it("applies blend look surface variables/tones and transparent look outline & highlight-off attributes", () => {
    const { stage, layer } = mountLayer();

    layer.update({
      snapshot: makeSnapshot({
        config: {
          ocrLook: "blend",
          highlightColor: "#38bdf8",
          highlightOpacity: 0.45,
          outlineLookedUpWord: true,
        },
        ocrLines: [
          {
            text: "暗い背景",
            x: 100,
            y: 120,
            width: 160,
            height: 32,
            confidence: 0.99,
            surface: {
              topHex: "#111827",
              bottomHex: "#1f2937",
              textTone: "light",
            },
          },
          {
            text: "明るい背景",
            x: 100,
            y: 180,
            width: 180,
            height: 32,
            confidence: 0.99,
            surface: {
              topHex: "#f8fafc",
              bottomHex: "#e2e8f0",
              textTone: "dark",
            },
          },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(stage.getAttribute("data-ocr-look")).toBe("blend");
    expect(stage.style.getPropertyValue("--kyaru-highlight-color")).toBe(
      "#38bdf8",
    );
    expect(stage.style.getPropertyValue("--kyaru-highlight-opacity")).toBe(
      "0.45",
    );

    const boxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(boxes[0].style.getPropertyValue("--surface-top")).toBe("#111827");
    expect(boxes[0].style.getPropertyValue("--surface-bottom")).toBe("#1f2937");
    expect(boxes[0].getAttribute("data-tone")).toBe("light");

    expect(boxes[1].style.getPropertyValue("--surface-top")).toBe("#f8fafc");
    expect(boxes[1].style.getPropertyValue("--surface-bottom")).toBe("#e2e8f0");
    expect(boxes[1].getAttribute("data-tone")).toBe("dark");

    // Switch to transparent look with outlineLookedUpWord off and highlightOpacity = 0.
    layer.update({
      snapshot: makeSnapshot({
        config: {
          ocrLook: "transparent",
          outlineLookedUpWord: false,
          highlightOpacity: 0,
        },
        ocrLines: [
          {
            text: "透明モード",
            x: 100,
            y: 120,
            width: 180,
            height: 32,
            confidence: 0.99,
          },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(stage.getAttribute("data-ocr-look")).toBe("transparent");
    expect(stage.getAttribute("data-outline-word")).toBe("false");
    expect(stage.getAttribute("data-highlight-off")).toBe("true");

    layer.update({
      snapshot: makeSnapshot({
        config: {
          ocrLook: "transparent",
          outlineLookedUpWord: true,
          highlightOpacity: 0.3,
        },
        ocrLines: [
          {
            text: "透明モード",
            x: 100,
            y: 120,
            width: 180,
            height: 32,
            confidence: 0.99,
          },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(stage.getAttribute("data-outline-word")).toBe("true");
    expect(stage.getAttribute("data-highlight-off")).toBe("false");
  });

  it("auto-bolds large headings (>= 56px and >= 1.8x median), sets manga_ocr engine, renders debug/shimmer/crop overlays, and groups blocks", () => {
    const { stage, layer } = mountLayer();

    layer.update({
      snapshot: makeSnapshot({
        ocrEngine: "manga_ocr",
        ocrScanning: true,
        ocrCropNorm: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
        config: {
          debugOverlay: true,
        },
        ocrLines: [
          { text: "第一章", x: 100, y: 60, width: 240, height: 64, confidence: 0.99 },
          { text: "通常テキスト一", x: 100, y: 180, width: 220, height: 26, confidence: 0.99 },
          { text: "通常テキスト二", x: 100, y: 220, width: 220, height: 28, confidence: 0.99 },
          { text: "中見出し", x: 100, y: 270, width: 200, height: 48, confidence: 0.99 },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(stage.getAttribute("data-engine")).toBe("manga_ocr");
    expect(stage.getAttribute("data-debug-overlay")).toBe("true");

    const shimmer = stage.querySelector<HTMLElement>(".kyaru-ocr-shimmer");
    const cropOutline = stage.querySelector<HTMLElement>(
      ".kyaru-ocr-region-outline",
    );
    expect(shimmer).not.toBeNull();
    expect(cropOutline).not.toBeNull();
    expect(cropOutline?.style.left).toBe("192px");
    expect(cropOutline?.style.top).toBe("216px");
    expect(cropOutline?.style.width).toBe("960px");
    expect(cropOutline?.style.height).toBe("432px");

    const boxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    // Median across [26, 28, 48, 64] is 28 -> 1.8 * 28 = 50.4.
    // 64px heading satisfies >= 56 && >= 50.4 -> auto-bold true; 48px subheading is < 56 -> false.
    expect(boxes[0].getAttribute("data-auto-bold")).toBe("true");
    expect(boxes[1].getAttribute("data-auto-bold")).toBe("false");
    expect(boxes[2].getAttribute("data-auto-bold")).toBe("false");
    expect(boxes[3].getAttribute("data-auto-bold")).toBe("false");

    // Grouped region blocks mode (`groupTextRegions: true`) renders OcrBlocks instead of split lines.
    const blocks: OcrBlock[] = [
      {
        text: "まとまった台詞ブロック",
        bbox: [120, 600, 720, 680],
        area: 600 * 80,
        lines: [
          { text: "まとまった", x: 120, y: 600, width: 600, height: 36, confidence: 0.99 },
          { text: "台詞ブロック", x: 120, y: 644, width: 600, height: 36, confidence: 0.99 },
        ],
      },
    ];
    layer.update({
      snapshot: makeSnapshot({
        ocrScanning: false,
        ocrCropNorm: null,
        ocrBlocks: blocks,
        ocrLines: blocks[0].lines,
        config: {
          groupTextRegions: true,
        },
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(stage.querySelector(".kyaru-ocr-shimmer")).toBeNull();
    expect(stage.querySelector(".kyaru-ocr-region-outline")).toBeNull();
    const groupedBoxes = stage.querySelectorAll(".kyaru-ocr-box");
    expect(groupedBoxes).toHaveLength(1);
    expect(
      groupedBoxes[0].querySelector(".kyaru-ocr-text")?.textContent,
    ).toBe("まとまった台詞ブロック");
  });

  it("pauses Auto-OCR updates on hover or open popup, preserving live DOM nodes & Selection Ranges, then flushes on leave", () => {
    const onPauseChange = vi.fn();
    const { stage, layer } = mountLayer({
      onAutoOcrPauseChange: onPauseChange,
    });

    layer.update({
      snapshot: makeSnapshot({
        ocrLines: [
          { text: "最初のフレーム", x: 100, y: 300, width: 220, height: 32, confidence: 0.99 },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    const originalBoxEl = stage.querySelector(".kyaru-ocr-box") as HTMLElement;
    const originalTextNode = originalBoxEl.querySelector(".kyaru-ocr-text")!
      .firstChild as Text;
    expect(originalTextNode.nodeValue).toBe("最初のフレーム");

    const range = document.createRange();
    range.setStart(originalTextNode, 0);
    range.setEnd(originalTextNode, 2);
    expect(range.toString()).toBe("最初");

    // Hovering the box pauses Auto-OCR.
    fireEvent.mouseEnter(originalBoxEl, { clientX: 140, clientY: 316 });
    expect(layer.isAutoOcrPaused).toBe(true);
    expect(onPauseChange).toHaveBeenCalledTimes(1);
    expect(onPauseChange).toHaveBeenLastCalledWith(true);

    // Incoming Auto-OCR snapshot while hovered is buffered without mutating live DOM nodes.
    layer.update({
      snapshot: makeSnapshot({
        ocrLines: [
          { text: "新しいフレーム", x: 100, y: 300, width: 220, height: 32, confidence: 0.99 },
        ],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    expect(layer.hasPendingUpdate).toBe(true);
    expect(stage.querySelector(".kyaru-ocr-box")).toBe(originalBoxEl);
    expect(originalTextNode.isConnected).toBe(true);
    expect(range.startContainer).toBe(originalTextNode);
    expect(range.toString()).toBe("最初");

    // Opening popup and leaving the box keeps Auto-OCR paused until popup also closes.
    layer.setPopupOpen(true);
    fireEvent.mouseLeave(originalBoxEl);
    expect(layer.isAutoOcrPaused).toBe(true);
    expect(onPauseChange).toHaveBeenCalledTimes(1);
    expect(stage.querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "最初のフレーム",
    );

    // Closing popup resumes Auto-OCR and flushes the buffered snapshot.
    layer.setPopupOpen(false);
    expect(layer.isAutoOcrPaused).toBe(false);
    expect(layer.hasPendingUpdate).toBe(false);
    expect(onPauseChange).toHaveBeenCalledTimes(2);
    expect(onPauseChange).toHaveBeenLastCalledWith(false);
    expect(stage.querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "新しいフレーム",
    );
  });

  it("projects OCR boxes through letterbox viewports and resolves caretRangeFromPoint character offsets", () => {
    const { stage, layer } = mountLayer();

    // 1920x1080 (16:9) frame inside a 1000x1000 square container -> drawHeight = 562.5, offsetY = 218.75.
    layer.update({
      snapshot: makeSnapshot({
        ocrFrameWidth: 1920,
        ocrFrameHeight: 1080,
        ocrLines: [
          {
            text: "境界線上のホライゾン",
            x: 960,
            y: 540,
            width: 384,
            height: 64,
            confidence: 0.99,
          },
        ],
      }),
      viewportWidth: 1000,
      viewportHeight: 1000,
    });

    const box = stage.querySelector<HTMLElement>(".kyaru-ocr-box")!;
    expect(parseFloat(box.style.left)).toBeCloseTo(500, 2);
    expect(parseFloat(box.style.top)).toBeCloseTo(500, 2);
    expect(parseFloat(box.style.width)).toBeCloseTo(200, 2);
    expect(parseFloat(box.style.height)).toBeCloseTo(33.33, 1);

    const textNode = box.querySelector(".kyaru-ocr-text")!.firstChild as Text;
    Object.defineProperty(document, "caretRangeFromPoint", {
      configurable: true,
      writable: true,
      value: () => {
        const r = document.createRange();
        r.setStart(textNode, 5);
        r.setEnd(textNode, 5);
        return r;
      },
    });

    try {
      const hit = layer.hitTestPoint(520, 510);
      expect(hit?.charOffset).toBe(5);
      expect(hit?.query).toBe("ホライゾン");
    } finally {
      Reflect.deleteProperty(document, "caretRangeFromPoint");
    }
  });
});

describe("reconcileOcrBoxesWithHook and OcrTextLayer ocrOtherText layering", () => {
  const menuLine: OcrLine = {
    text: "セーブ",
    x: 40,
    y: 40,
    width: 120,
    height: 32,
    confidence: 0.99,
  };
  const choiceLine: OcrLine = {
    text: "ロード",
    x: 40,
    y: 90,
    width: 120,
    height: 32,
    confidence: 0.99,
  };
  const dialogueLine1: OcrLine = {
    // Intentionally contains an OCR misread ("今目" instead of "今日")
    text: "今目はいい天気",
    x: 200,
    y: 820,
    width: 420,
    height: 38,
    confidence: 0.91,
  };
  const dialogueLine2: OcrLine = {
    // Intentionally contains an OCR misread ("てすね" instead of "ですね")
    text: "てすね、先輩",
    x: 200,
    y: 870,
    width: 360,
    height: 38,
    confidence: 0.9,
  };

  it("suppresses all OCR boxes when hookSessionActive is true and ocrOtherText is false", () => {
    const pureResult = reconcileOcrBoxesWithHook({
      boxes: [menuLine, dialogueLine1],
      hookText: "今日はいい天気ですね、先輩",
      hookSessionActive: true,
      ocrOtherText: false,
      autoAlign: true,
      cardVisible: true,
      hookCardRect: { x: 180, y: 800, width: 600, height: 140 },
    });
    expect(pureResult).toEqual([]);

    const { stage, layer } = mountLayer();
    layer.update({
      snapshot: makeSnapshot({
        currentText: "今日はいい天気ですね、先輩",
        ocrLines: [menuLine, choiceLine, dialogueLine1, dialogueLine2],
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
      hookSessionActive: true,
      ocrOtherText: false,
      hookCardVisible: true,
    });

    expect(layer.getRenderedBoxCount()).toBe(0);
    expect(stage.querySelectorAll(".kyaru-ocr-box")).toHaveLength(0);
  });

  it("keeps menu/HUD boxes beneath the Hook Card and suppresses covered dialogue boxes when autoAlign is ON", () => {
    const alignedSpans: GlyphAlignmentSpan[] = [
      {
        text: "今日はいい天気",
        x: 200,
        y: 820,
        width: 420,
        height: 38,
        confidence: 0.95,
        sourceLineIndex: 2,
      },
      {
        text: "ですね、先輩",
        x: 200,
        y: 870,
        width: 360,
        height: 38,
        confidence: 0.95,
        sourceLineIndex: 3,
      },
    ];

    const { stage, layer } = mountLayer();
    layer.update({
      snapshot: makeSnapshot({
        currentText: "今日はいい天気ですね、先輩",
        ocrLines: [menuLine, choiceLine, dialogueLine1, dialogueLine2],
        alignedSpans,
        config: { autoAlign: true, showCard: "always" },
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
      hookSessionActive: true,
      ocrOtherText: true,
      hookCardVisible: true,
      hookCardRect: { x: 180, y: 800, width: 620, height: 140 },
    });

    const boxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(boxes).toHaveLength(2);
    expect(
      boxes.map((b) => b.querySelector(".kyaru-ocr-text")?.textContent),
    ).toEqual(["セーブ", "ロード"]);
    expect(boxes.every((b) => !b.hasAttribute("data-hook-enhanced"))).toBe(
      true,
    );
  });

  it("enhances dialogue OCR boxes with exact hooked text and preserves screen rects when autoAlign is OFF and Hook Card is moved away or hidden", () => {
    const { stage, layer } = mountLayer();
    const hookText = "今日はいい天気\nですね、先輩";

    // Case 1: autoAlign OFF and Hook Card dragged to the top-right corner (no overlap with dialogue)
    layer.update({
      snapshot: makeSnapshot({
        currentText: hookText,
        ocrLines: [menuLine, choiceLine, dialogueLine1, dialogueLine2],
        config: { autoAlign: false, showCard: "always" },
      }),
      viewportWidth: 1920,
      viewportHeight: 1080,
      hookSessionActive: true,
      ocrOtherText: true,
      hookText,
      hookCardVisible: true,
      hookCardRect: { x: 1200, y: 40, width: 640, height: 160 },
    });

    const boxes = Array.from(
      stage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(boxes).toHaveLength(4);
    expect(
      boxes.map((b) => b.querySelector(".kyaru-ocr-text")?.textContent),
    ).toEqual(["セーブ", "ロード", "今日はいい天気", "ですね、先輩"]);

    // Non-dialogue boxes remain un-enhanced; dialogue boxes are marked data-hook-enhanced="true"
    expect(boxes[0].hasAttribute("data-hook-enhanced")).toBe(false);
    expect(boxes[1].hasAttribute("data-hook-enhanced")).toBe(false);
    expect(boxes[2].getAttribute("data-hook-enhanced")).toBe("true");
    expect(boxes[3].getAttribute("data-hook-enhanced")).toBe("true");

    // Original dialogue OCR screen coordinates are preserved exactly
    expect(boxes[2].style.left).toBe("200px");
    expect(boxes[2].style.top).toBe("820px");
    expect(boxes[2].style.width).toBe("420px");
    expect(boxes[2].style.height).toBe("38px");
    expect(boxes[3].style.left).toBe("200px");
    expect(boxes[3].style.top).toBe("870px");
    expect(boxes[3].style.width).toBe("360px");
    expect(boxes[3].style.height).toBe("38px");

    // Lookahead uses the exact hooked text from enhanced dialogue boxes
    expect(boxes[2].querySelector(".kyaru-ocr-lookahead")?.textContent).toBe(
      "ですね、先輩",
    );

    // Case 2: Hook Card hidden (hookCardVisible: false) also enhances dialogue OCR boxes
    const hiddenResult = reconcileOcrBoxesWithHook({
      boxes: [menuLine, dialogueLine1, dialogueLine2],
      hookText: "今日はいい天気ですね、先輩",
      hookSessionActive: true,
      ocrOtherText: true,
      autoAlign: false,
      cardVisible: false,
      hookCardRect: { x: 180, y: 800, width: 620, height: 140 },
    });

    expect(hiddenResult).toHaveLength(3);
    expect(hiddenResult[0]).toMatchObject({
      text: "セーブ",
      hookEnhanced: false,
      isDialogue: false,
    });
    expect(hiddenResult[1].hookEnhanced).toBe(true);
    expect(hiddenResult[2].hookEnhanced).toBe(true);
    // Exact hooked characters distributed proportionally across the 2 dialogue boxes
    expect(hiddenResult[1].text + hiddenResult[2].text).toBe(
      "今日はいい天気ですね、先輩",
    );
    expect(hiddenResult[1].rect).toEqual({
      x: 200,
      y: 820,
      width: 420,
      height: 38,
    });
    expect(hiddenResult[2].rect).toEqual({
      x: 200,
      y: 870,
      width: 360,
      height: 38,
    });
  });

  it("leaves all OCR boxes untouched in pure OCR mode (hookSessionActive: false)", () => {
    const result = reconcileOcrBoxesWithHook({
      boxes: [menuLine, dialogueLine1],
      hookText: "今日はいい天気",
      hookSessionActive: false,
      ocrOtherText: false,
      autoAlign: true,
      cardVisible: true,
      hookCardRect: { x: 180, y: 800, width: 620, height: 140 },
    });

    expect(result).toHaveLength(2);
    expect(result.map((r) => r.text)).toEqual(["セーブ", "今目はいい天気"]);
    expect(result.every((r) => !r.hookEnhanced && !r.isDialogue)).toBe(true);
  });
});

