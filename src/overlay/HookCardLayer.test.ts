import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import type {
  BoxSurface,
  CardLook,
  OverlayConfig,
  OverlayStateSnapshot,
  ShowCardMode,
} from "../services/types";
import {
  getHookCardPreviewProps,
  HOOK_CARD_OPACITY_PRESETS,
  HookCardLayer,
  isCardOutsideGameBounds,
  resolveEffectiveAutoAlign,
  resolveShowCardVisible,
  stepHookCardFontSize,
  type HookCardLayerCallbacks,
} from "./HookCardLayer";

const BASE_CONFIG: OverlayConfig = {
  mode: "in_place_aligned",
  opacity: 0.9,
  fontSizePx: 24,
  maxWidthPx: 860,
  clickThrough: true,
  autoPauseOnLookup: false,
  showFurigana: false,
  gamepadMode: "game",
  cardRectNorm: { x: 0.1, y: 0.7, width: 0.5, height: 0.2 },
  showCard: "always",
  cardLook: "theme",
  ocrLook: "theme",
  autoAlign: true,
  separateSpeakerNames: true,
  highlightColor: "#facc15",
  highlightOpacity: 0.32,
  outlineLookedUpWord: true,
  dictionaryOpacity: 0.96,
  groupTextRegions: false,
  debugOverlay: false,
  hoverLookup: false,
};

function makeSnapshot(
  overrides: Omit<Partial<OverlayStateSnapshot>, "config" | "platform"> & {
    config?: Partial<OverlayConfig>;
    platform?: Partial<OverlayStateSnapshot["platform"]>;
  } = {},
): OverlayStateSnapshot {
  const { config: configOverrides, platform: platformOverrides, ...rest } =
    overrides;
  return {
    visible: true,
    currentLineId: "line-1",
    currentText: "「放課後に図書館で不思議な物語を読んだ。」",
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
    ...rest,
    config: {
      ...BASE_CONFIG,
      ...configOverrides,
    },
    platform: {
      os: "linux",
      compositor: "hyprland",
      layerShellAvailable: true,
      gamescopeDetected: false,
      nonActivatingSupported: true,
      shiftGateSupported: true,
      windowTitle: "Kyaru — Overlay",
      overlaySupported: true,
      nativeWindowActive: true,
      excludeFromCapture: true,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      ...platformOverrides,
    },
  };
}

function mountLayer(callbacks?: HookCardLayerCallbacks) {
  const stage = document.createElement("div");
  document.body.appendChild(stage);
  const layer = new HookCardLayer(stage, callbacks);
  return { stage, layer };
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  init: { clientX: number; clientY: number; button?: number; pointerId?: number },
): void {
  const EventCtor =
    typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const ev = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: init.button ?? 0,
  });
  if (init.pointerId !== undefined && !("pointerId" in ev)) {
    Object.defineProperty(ev, "pointerId", { value: init.pointerId });
  }
  target.dispatchEvent(ev);
}

function mockElementRect(
  el: Element,
  rect: { left: number; top: number; width: number; height: number },
): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  } as DOMRect);
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("HookCardLayer", () => {
  it("mounts on #kyaru-hook-card and places every data-no-scan control before scannable text in DOM order", () => {
    const { stage, layer } = mountLayer({ onMineLine: vi.fn() });

    layer.update({
      snapshot: makeSnapshot(),
      speaker: "キャル",
      lookupKeyHeld: true,
      viewportWidth: 1920,
      viewportHeight: 1080,
    });
    layer.setMenuOpen(true);

    expect(stage.id).toBe("kyaru-hook-card");
    const card = layer.getCardElement();
    const textEl = layer.getTextElement();

    // Scannable text container must be the final child of .hook-card.
    expect(card.lastElementChild).toBe(textEl);
    expect(textEl.getAttribute("data-no-scan")).toBeNull();

    // Every single data-no-scan element (drag bar, -/+, menu, opacity buttons,
    // settings item, resize handle, speaker badge) must strictly precede .hook-card-text.
    const noScanNodes = Array.from(card.querySelectorAll('[data-no-scan="true"]'));
    expect(noScanNodes.length).toBeGreaterThanOrEqual(8);
    expect(card.querySelector(".hook-card-speaker")?.textContent).toBe("キャル");
    for (const node of noScanNodes) {
      const relation = node.compareDocumentPosition(textEl);
      expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(textEl.contains(node)).toBe(false);
    }

    layer.dispose();
  });

  it("renders wrapped rows continuously without raw newlines or <br>, applies curly-quote & DP cell margins, and highlights across rows", () => {
    const { layer } = mountLayer();
    const rows = ["「今日はいい天気", "ですね。」"];
    const rowCellMargins = [
      [
        { left: -3.5, right: 2.25 }, // 「
        { left: 0, right: 0 },
        { left: 0, right: 0 },
        { left: 1.5, right: -1.25 }, // は (DP-adjusted)
        null,
        null,
        null,
        null,
      ],
      [
        null,
        null,
        null,
        null,
        { left: -2, right: 1 }, // 」
      ],
    ];

    layer.update({
      snapshot: makeSnapshot(),
      rows,
      rowCellMargins,
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    const textEl = layer.getTextElement();
    const rowEls = Array.from(
      textEl.querySelectorAll<HTMLElement>(".hook-card-row"),
    );
    expect(rowEls).toHaveLength(2);
    expect(textEl.querySelectorAll("br")).toHaveLength(0);
    expect(textEl.textContent).toBe("「今日はいい天気ですね。」");
    expect(textEl.textContent?.includes("\n")).toBe(false);

    const cells = Array.from(
      textEl.querySelectorAll<HTMLElement>(".hook-card-cell"),
    );
    expect(cells.map((c) => c.textContent)).toEqual(["「", "は", "」"]);
    expect(cells[0].getAttribute("data-curly-quote")).toBe("true");
    expect(cells[0].style.marginLeft).toBe("-3.5px");
    expect(cells[0].style.marginRight).toBe("2.25px");
    expect(cells[1].getAttribute("data-curly-quote")).toBeNull();
    expect(cells[1].style.marginLeft).toBe("1.5px");
    expect(cells[1].style.marginRight).toBe("-1.25px");
    expect(cells[2].getAttribute("data-curly-quote")).toBe("true");
    expect(cells[2].style.marginLeft).toBe("-2px");
    expect(cells[2].style.marginRight).toBe("1px");

    // Cross-row hit test: clicking inside row 0 at "天気" produces continuous query crossing into row 1.
    mockElementRect(rowEls[0], { left: 100, top: 500, width: 160, height: 28 });
    mockElementRect(rowEls[1], { left: 100, top: 534, width: 100, height: 28 });
    const hit = layer.hitTestPoint(225, 514); // 125/160 * 8 = 6 -> "天"
    expect(hit).not.toBeNull();
    expect(hit?.rowIndex).toBe(0);
    expect(hit?.charOffset).toBe(6);
    expect(hit?.query).toBe("天気ですね。」");
    expect(hit?.sentence).toBe("「今日はいい天気ですね。」");

    // Cross-row match highlight preserves continuous textContent and DP cell margins.
    const applied = layer.applyMatch(6, 4); // "天気です" spanning row 0 and row 1
    expect(applied?.matchedText).toBe("天気です");
    expect(textEl.textContent).toBe("「今日はいい天気ですね。」");
    const matchSpans = Array.from(
      textEl.querySelectorAll<HTMLElement>(".hook-card-match"),
    );
    expect(matchSpans.map((el) => el.textContent).join("")).toBe("天気です");
    expect(
      textEl.querySelector<HTMLElement>(".hook-card-cell")?.style.marginLeft,
    ).toBe("-3.5px");

    layer.clearMatch();
    expect(textEl.querySelectorAll(".hook-card-match")).toHaveLength(0);
    expect(textEl.textContent).toBe("「今日はいい天気ですね。」");

    layer.dispose();
  });

  it("wraps all 8 curly quote variants in .hook-card-cell spans", () => {
    const { layer } = mountLayer();
    layer.update({
      snapshot: makeSnapshot(),
      rows: ["「あ」『い』“う”‘え’"],
      viewportWidth: 1280,
      viewportHeight: 720,
    });

    const curlyCells = Array.from(
      layer
        .getTextElement()
        .querySelectorAll<HTMLElement>('.hook-card-cell[data-curly-quote="true"]'),
    );
    expect(curlyCells.map((c) => c.textContent)).toEqual([
      "「",
      "」",
      "『",
      "』",
      "“",
      "”",
      "‘",
      "’",
    ]);
    layer.dispose();
  });

  it("supports all 5 cardLook styles including blend surface tokens and transparent autoAlign lock + glyph-only hit markers", () => {
    const { layer } = mountLayer();
    const blendSurface: BoxSurface = {
      topHex: "#f5efe6",
      bottomHex: "#e6dccf",
      textTone: "dark",
    };

    const looks: CardLook[] = ["theme", "light", "dark", "blend", "transparent"];
    for (const look of looks) {
      layer.update({
        snapshot: makeSnapshot({
          config: { cardLook: look, autoAlign: false, opacity: 0.8 },
        }),
        rows: ["一行目", "二行目"],
        surface: look === "blend" ? blendSurface : null,
        lookupKeyHeld: false,
        viewportWidth: 1920,
        viewportHeight: 1080,
      });

      const card = layer.getCardElement();
      const rowEls = Array.from(
        layer.getTextElement().querySelectorAll<HTMLElement>(".hook-card-row"),
      );

      expect(card.getAttribute("data-card-look")).toBe(look);
      expect(card.style.getPropertyValue("--kyaru-hook-card-opacity")).toBe("0.8");

      if (look === "blend") {
        expect(card.style.getPropertyValue("--surface-top")).toBe("#f5efe6");
        expect(card.style.getPropertyValue("--surface-bottom")).toBe("#e6dccf");
        expect(card.getAttribute("data-tone")).toBe("dark");
      }

      if (look === "transparent") {
        // Transparent locks autoAlign=true and moves hit markers from card box to text glyph rows only.
        expect(resolveEffectiveAutoAlign({ cardLook: "transparent", autoAlign: false })).toBe(true);
        expect(card.getAttribute("data-auto-align")).toBe("true");
        expect(card.getAttribute("data-overlay-hit")).toBeNull();
        expect(rowEls.map((r) => r.getAttribute("data-overlay-hit"))).toEqual([
          "hook-card-row-0",
          "hook-card-row-1",
        ]);
        // Hit testing empty card space outside row rects returns null.
        mockElementRect(card, { left: 80, top: 480, width: 600, height: 140 });
        mockElementRect(rowEls[0], { left: 100, top: 500, width: 90, height: 24 });
        mockElementRect(rowEls[1], { left: 100, top: 530, width: 90, height: 24 });
        expect(layer.hitTestPoint(500, 560)).toBeNull();
        expect(layer.hitTestPoint(120, 512)?.rowIndex).toBe(0);
      } else {
        expect(card.getAttribute("data-auto-align")).toBe("false");
        expect(card.getAttribute("data-overlay-hit")).toBe("hook-card");
        expect(rowEls.every((r) => r.getAttribute("data-overlay-hit") === null)).toBe(true);
      }
    }

    // Static preview helper aligns with shared hook-card.css contract.
    const preview = getHookCardPreviewProps({
      cardLook: "blend",
      backgroundOpacity: 0.75,
      textSize: "large",
      surface: blendSurface,
    });
    expect(preview.stageClassName).toBe("hook-card-preview");
    expect(preview.cardClassName).toBe("hook-card");
    expect(preview.dataCardLook).toBe("blend");
    expect(preview.dataTone).toBe("dark");
    expect(preview.fontSizePx).toBe(32);
    expect(preview.cssVars["--surface-top"]).toBe("#f5efe6");
    expect(preview.cssVars["--kyaru-hook-card-opacity"]).toBe("0.75");

    const transparentPreview = getHookCardPreviewProps({
      cardLook: "transparent",
    });
    expect(transparentPreview.dataAutoAlign).toBe("true");

    layer.dispose();
  });

  it("gates card visibility cleanly across showCard modes and shiftGateSupported", () => {
    const cases: Array<{
      name: string;
      showCard: ShowCardMode;
      lookupKeyHeld: boolean;
      shiftGateSupported: boolean;
      expected: boolean;
    }> = [
      {
        name: "always shows without lookup key",
        showCard: "always",
        lookupKeyHeld: false,
        shiftGateSupported: true,
        expected: true,
      },
      {
        name: "while_holding_lookup hides when shift supported and key released",
        showCard: "while_holding_lookup",
        lookupKeyHeld: false,
        shiftGateSupported: true,
        expected: false,
      },
      {
        name: "while_holding_lookup shows when shift supported and key held",
        showCard: "while_holding_lookup",
        lookupKeyHeld: true,
        shiftGateSupported: true,
        expected: true,
      },
      {
        name: "while_holding_lookup falls back to visible when shiftGateSupported is false",
        showCard: "while_holding_lookup",
        lookupKeyHeld: false,
        shiftGateSupported: false,
        expected: true,
      },
      {
        name: "never hides even when holding lookup key",
        showCard: "never",
        lookupKeyHeld: true,
        shiftGateSupported: true,
        expected: false,
      },
    ];

    const { stage, layer } = mountLayer();
    for (const c of cases) {
      expect(
        resolveShowCardVisible(c.showCard, c.lookupKeyHeld, c.shiftGateSupported),
        c.name,
      ).toBe(c.expected);

      layer.update({
        snapshot: makeSnapshot({
          config: { showCard: c.showCard },
          platform: { shiftGateSupported: c.shiftGateSupported },
        }),
        lookupKeyHeld: c.lookupKeyHeld,
      });

      expect(layer.isVisible(), c.name).toBe(c.expected);
      expect(stage.style.display, c.name).toBe(c.expected ? "block" : "none");
    }

    // Dynamic setLookupKeyHeld toggles while_holding_lookup live.
    layer.update({
      snapshot: makeSnapshot({
        config: { showCard: "while_holding_lookup" },
        platform: { shiftGateSupported: true },
      }),
      lookupKeyHeld: false,
    });
    expect(layer.isVisible()).toBe(false);
    layer.setLookupKeyHeld(true);
    expect(layer.isVisible()).toBe(true);
    expect(layer.isChromeVisible()).toBe(true);

    layer.dispose();
  });

  it("turns autoAlign off and emits persisted cardRectNorm / fontSizePx on drag, resize, and -/+ buttons", () => {
    const onConfigPatch = vi.fn();
    const onCardRectCommit = vi.fn();
    const { layer } = mountLayer({ onConfigPatch, onCardRectCommit });

    layer.update({
      snapshot: makeSnapshot({
        config: {
          autoAlign: true,
          fontSizePx: 24,
          cardRectNorm: { x: 0.1, y: 0.7, width: 0.4, height: 0.2 },
        },
      }),
      lookupKeyHeld: true,
      viewportWidth: 1000,
      viewportHeight: 500,
    });

    const card = layer.getCardElement();
    expect(card.getAttribute("data-auto-align")).toBe("true");
    expect(layer.isChromeVisible()).toBe(true);

    // 1. Drag top bar by (+150, -100)
    const bar = card.querySelector<HTMLElement>(".hook-card-bar")!;
    dispatchPointer(bar, "pointerdown", { clientX: 200, clientY: 350, pointerId: 1 });
    dispatchPointer(window, "pointermove", { clientX: 350, clientY: 250, pointerId: 1 });
    dispatchPointer(window, "pointerup", { clientX: 350, clientY: 250, pointerId: 1 });

    expect(card.getAttribute("data-auto-align")).toBe("false");
    expect(onCardRectCommit).toHaveBeenCalledTimes(1);
    const draggedNorm = onCardRectCommit.mock.calls[0][0];
    expect(draggedNorm).toEqual({ x: 0.25, y: 0.5, width: 0.4, height: 0.2 });
    expect(onConfigPatch).toHaveBeenLastCalledWith(
      { autoAlign: false, cardRectNorm: draggedNorm },
      { reason: "drag" },
    );

    // 2. Resize bottom-right handle by (+100, +50)
    const resize = card.querySelector<HTMLElement>(".hook-card-resize")!;
    dispatchPointer(resize, "pointerdown", { clientX: 650, clientY: 350, pointerId: 2 });
    dispatchPointer(window, "pointermove", { clientX: 750, clientY: 400, pointerId: 2 });
    dispatchPointer(window, "pointerup", { clientX: 750, clientY: 400, pointerId: 2 });

    expect(onCardRectCommit).toHaveBeenCalledTimes(2);
    const resizedNorm = onCardRectCommit.mock.calls[1][0];
    expect(resizedNorm).toEqual({ x: 0.25, y: 0.5, width: 0.5, height: 0.3 });
    expect(onConfigPatch).toHaveBeenLastCalledWith(
      { autoAlign: false, cardRectNorm: resizedNorm },
      { reason: "resize" },
    );

    // 3. + / - text size buttons step through small/medium/large/larger and set autoAlign: false
    const largerBtn = card.querySelector<HTMLButtonElement>(
      '[data-hook-action="text-larger"]',
    )!;
    const smallerBtn = card.querySelector<HTMLButtonElement>(
      '[data-hook-action="text-smaller"]',
    )!;

    fireEvent.click(largerBtn);
    expect(card.style.fontSize).toBe("32px");
    expect(onConfigPatch).toHaveBeenLastCalledWith(
      { autoAlign: false, fontSizePx: 32 },
      { reason: "text_size", textSize: "large" },
    );

    fireEvent.click(largerBtn);
    expect(card.style.fontSize).toBe("42px");
    expect(onConfigPatch).toHaveBeenLastCalledWith(
      { autoAlign: false, fontSizePx: 42 },
      { reason: "text_size", textSize: "larger" },
    );
    expect(largerBtn.disabled).toBe(true);

    fireEvent.click(smallerBtn);
    expect(card.style.fontSize).toBe("32px");
    expect(stepHookCardFontSize(24, -1)).toEqual({
      textSize: "small",
      fontSizePx: 18,
    });

    // 4. Transparent mode keeps autoAlign locked and ignores drag/resize/text-size changes
    const prevCalls = onConfigPatch.mock.calls.length;
    layer.update({
      snapshot: makeSnapshot({
        config: { cardLook: "transparent", autoAlign: false },
      }),
      lookupKeyHeld: true,
      viewportWidth: 1000,
      viewportHeight: 500,
    });
    expect(largerBtn.disabled).toBe(true);
    expect(smallerBtn.disabled).toBe(true);
    dispatchPointer(bar, "pointerdown", { clientX: 200, clientY: 200, pointerId: 3 });
    dispatchPointer(window, "pointermove", { clientX: 300, clientY: 260, pointerId: 3 });
    dispatchPointer(window, "pointerup", { clientX: 300, clientY: 260, pointerId: 3 });
    expect(onConfigPatch).toHaveBeenCalledTimes(prevCalls);

    layer.dispose();
  });

  it("opens ⋯ menu with 40%–100% opacity presets and Text Hooker Settings… action", () => {
    const onConfigPatch = vi.fn();
    const onOpenSettings = vi.fn();
    const { layer } = mountLayer({ onConfigPatch, onOpenSettings });

    layer.update({
      snapshot: makeSnapshot({ config: { opacity: 0.9 } }),
      lookupKeyHeld: true,
      viewportWidth: 1280,
      viewportHeight: 720,
    });

    const card = layer.getCardElement();
    const menuBtn = card.querySelector<HTMLButtonElement>(
      '[data-hook-action="menu"]',
    )!;
    const menuEl = card.querySelector<HTMLElement>(".hook-card-menu")!;

    expect(menuEl.hidden).toBe(true);
    fireEvent.click(menuBtn);
    expect(layer.isMenuOpen()).toBe(true);
    expect(menuEl.hidden).toBe(false);
    expect(menuBtn.getAttribute("aria-expanded")).toBe("true");

    // Releasing Shift keeps chrome visible while ⋯ menu is open.
    layer.setLookupKeyHeld(false);
    expect(layer.isChromeVisible()).toBe(true);

    const opacityBtns = Array.from(
      menuEl.querySelectorAll<HTMLButtonElement>(".hook-card-opacity-btn"),
    );
    expect(opacityBtns.map((b) => b.textContent)).toEqual([
      "40%",
      "60%",
      "80%",
      "90%",
      "100%",
    ]);
    expect(opacityBtns).toHaveLength(HOOK_CARD_OPACITY_PRESETS.length);

    // Click 60% opacity preset
    fireEvent.click(opacityBtns[1]);
    expect(onConfigPatch).toHaveBeenCalledWith(
      { opacity: 0.6 },
      { reason: "opacity" },
    );
    expect(card.style.getPropertyValue("--kyaru-hook-card-opacity")).toBe("0.6");
    expect(opacityBtns[1].getAttribute("aria-pressed")).toBe("true");

    // Click "Text Hooker Settings…"
    const settingsBtn = menuEl.querySelector<HTMLButtonElement>(
      '[data-hook-action="open-settings"]',
    )!;
    expect(settingsBtn.textContent).toBe("Text Hooker Settings…");
    fireEvent.click(settingsBtn);

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(layer.isMenuOpen()).toBe(false);
    expect(menuEl.hidden).toBe(true);

    layer.dispose();
  });

  it("marks cards dragged outside game window bounds and accepts normal clicks without holding Shift", () => {
    const onTextLookup = vi.fn();
    const { layer } = mountLayer({ onTextLookup });

    // Pure helper checks (including multi-monitor overlayOrigin)
    const gameBounds = { x: 0, y: 0, width: 1280, height: 720 };
    expect(
      isCardOutsideGameBounds(
        { x: 100, y: 520, width: 600, height: 140 },
        gameBounds,
      ),
    ).toBe(false);
    expect(
      isCardOutsideGameBounds(
        { x: 1320, y: 400, width: 500, height: 140 },
        gameBounds,
      ),
    ).toBe(true);
    expect(
      isCardOutsideGameBounds(
        { x: 100, y: 400, width: 400, height: 140 },
        { x: 1920, y: 0, width: 1280, height: 720 },
        { x: 1920, y: 0 },
      ),
    ).toBe(false);
    expect(
      isCardOutsideGameBounds(
        { x: -500, y: 400, width: 400, height: 140 },
        { x: 1920, y: 0, width: 1280, height: 720 },
        { x: 1920, y: 0 },
      ),
    ).toBe(true);

    // Mount card inside game bounds on a 1920x1080 overlay with clickThrough=true and Shift released.
    layer.update({
      snapshot: makeSnapshot({
        config: {
          autoAlign: false,
          clickThrough: true,
          hoverLookup: false,
          cardRectNorm: { x: 0.1, y: 0.5, width: 0.25, height: 0.15 },
        },
      }),
      rows: ["冒険が始まる。"],
      lookupKeyHeld: false,
      gameBounds,
      viewportWidth: 1920,
      viewportHeight: 1080,
    });

    const card = layer.getCardElement();
    const rowEl = layer.getTextElement().querySelector<HTMLElement>(".hook-card-row")!;
    expect(card.getAttribute("data-outside-game")).toBe("false");
    expect(layer.isOutsideGameBounds()).toBe(false);

    // Inside game bounds without Shift: click passes through (no lookup fired).
    fireEvent.click(rowEl);
    expect(onTextLookup).not.toHaveBeenCalled();

    // Drag card to x=1392 (outside gameBounds width=1280)
    const bar = card.querySelector<HTMLElement>(".hook-card-bar")!;
    dispatchPointer(bar, "pointerdown", { clientX: 250, clientY: 540, pointerId: 7 });
    dispatchPointer(window, "pointermove", { clientX: 1450, clientY: 540, pointerId: 7 });
    dispatchPointer(window, "pointerup", { clientX: 1450, clientY: 540, pointerId: 7 });

    expect(layer.isOutsideGameBounds()).toBe(true);
    expect(card.getAttribute("data-outside-game")).toBe("true");
    expect(layer.isChromeVisible()).toBe(true);

    // Now normal clicks on the card work WITHOUT holding Shift!
    fireEvent.click(rowEl);
    expect(onTextLookup).toHaveBeenCalledTimes(1);
    expect(onTextLookup.mock.calls[0][0].sentence).toBe("冒険が始まる。");

    layer.dispose();
  });
});
