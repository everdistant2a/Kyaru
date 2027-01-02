import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type {
  OverlayPointerEvent,
  OverlayStateSnapshot,
  PlayGamepadEvent,
} from "../services/types";
import { OverlayWindowApp } from "./OverlayWindowApp";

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

const DEFAULT_INNER_WIDTH = window.innerWidth;
const DEFAULT_INNER_HEIGHT = window.innerHeight;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", {
    value: DEFAULT_INNER_WIDTH,
    configurable: true,
  });
  Object.defineProperty(window, "innerHeight", {
    value: DEFAULT_INNER_HEIGHT,
    configurable: true,
  });
});

describe("OverlayWindowApp", () => {
  it("mounts #kyaru-hook-card, #kyaru-ocr-words, and #kyaru-vocab-marks, renders separated speaker + dialogue, and triggers lookup with match highlight + auto-pause", async () => {
    const services = createMockServices();
    let listener: ((snap: OverlayStateSnapshot) => void) | null = null;
    services.subscribePlayOverlay = vi.fn((cb) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    });
    const pauseSpy = vi.spyOn(services, "setPlayLookupPause");
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "今日はいい天気だね",
      matchedLength: 2,
      entries: [],
    });

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    expect(main.getAttribute("data-overlay-visible")).toBe("false");
    expect(main.querySelector("#kyaru-ocr-words")).toBeTruthy();
    expect(main.querySelector("#kyaru-hook-card")).toBeTruthy();
    expect(main.querySelector("#kyaru-vocab-marks")).toBeTruthy();

    const base = await services.getPlayOverlayState();
    act(() => {
      listener?.({
        ...base,
        visible: true,
        textSourceMode: "hook",
        currentLineId: "line-1",
        currentSpeaker: "キャル",
        currentText: "今日はいい天気だね",
        config: {
          ...base.config,
          mode: "floating_card",
          autoPauseOnLookup: true,
          showCard: "always",
          separateSpeakerNames: true,
          clickThrough: true,
        },
      });
    });

    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
      expect(main.getAttribute("data-overlay-mode")).toBe("floating_card");
    });

    const hookStage = main.querySelector("#kyaru-hook-card") as HTMLElement;
    const card = hookStage.querySelector('[data-overlay-card="hook"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.querySelector(".hook-card-speaker")?.textContent).toBe("キャル");
    expect(card.querySelector(".hook-card-text")?.textContent).toBe(
      "今日はいい天気だね",
    );

    const row = card.querySelector(".hook-card-row") as HTMLElement;
    // Hold Shift (lookup key) to click text inside game bounds with clickThrough enabled.
    fireEvent.keyDown(window, { key: "Shift" });
    fireEvent.click(row);

    await waitFor(() => {
      expect(pauseSpy).toHaveBeenCalledWith(true);
      expect(
        screen.getByRole("region", { name: /Overlay Dictionary Lookup/i }),
      ).toBeTruthy();
      expect(card.querySelector(".hook-card-match")?.textContent).toBe("今日");
    });
  });

  it("feeds DP glyph geometry margins into HookCardLayer when alignedSpans are present and separates speaker names", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-2",
      currentText: "岡部\n「エル・プサイ・コングルゥ」",
      ocrFrameWidth: 1280,
      ocrFrameHeight: 720,
      config: {
        ...base.config,
        mode: "in_place_aligned",
        autoAlign: true,
        separateSpeakerNames: true,
      },
      alignedSpans: [
        {
          text: "「エル・プサイ・コングルゥ」",
          x: 120,
          y: 540,
          width: 480,
          height: 36,
          confidence: 0.96,
          sourceLineIndex: 0,
        },
      ],
      ocrLines: [
        {
          text: "「エル・プサイ・コングルゥ」",
          x: 120,
          y: 540,
          width: 480,
          height: 36,
          confidence: 0.96,
        },
      ],
    });

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-mode")).toBe("in_place_aligned");
      const card = main.querySelector('[data-overlay-card="hook"]') as HTMLElement;
      expect(card.querySelector(".hook-card-speaker")?.textContent).toBe("岡部");
      expect(card.querySelector(".hook-card-text")?.textContent).toBe(
        "「エル・プサイ・コングルゥ」",
      );
    });

    // DP alignment wraps curly quotes / adjusted cells in `.hook-card-cell`.
    const cells = main.querySelectorAll("#kyaru-hook-card .hook-card-cell");
    expect(cells.length).toBeGreaterThanOrEqual(2);
    expect(cells[0].textContent).toBe("「");
  });

  it("enforces showCard modes including while_holding_lookup Shift toggle, shiftGateSupported=false fallback, and never", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-show",
      currentText: "シフトを押した時だけ表示",
      config: {
        ...base.config,
        showCard: "while_holding_lookup",
      },
      platform: {
        ...base.platform,
        shiftGateSupported: true,
      },
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    const hookStage = main.querySelector("#kyaru-hook-card") as HTMLElement;

    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });
    expect(hookStage.style.display).toBe("none");

    fireEvent.keyDown(window, { key: "Shift" });
    await waitFor(() => {
      expect(hookStage.style.display).toBe("block");
    });

    fireEvent.keyUp(window, { key: "Shift" });
    await waitFor(() => {
      expect(hookStage.style.display).toBe("none");
    });

    cleanup();

    // shiftGateSupported === false falls back to visible for while_holding_lookup.
    const servicesNoShift = createMockServices();
    const baseNoShift = await servicesNoShift.getPlayOverlayState();
    vi.spyOn(servicesNoShift, "getPlayOverlayState").mockResolvedValue({
      ...baseNoShift,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-noshift",
      currentText: "常に表示フォールバック",
      config: {
        ...baseNoShift.config,
        showCard: "while_holding_lookup",
      },
      platform: {
        ...baseNoShift.platform,
        shiftGateSupported: false,
      },
    });

    render(<OverlayWindowApp services={servicesNoShift} />);
    const mainNoShift = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(
        (mainNoShift.querySelector("#kyaru-hook-card") as HTMLElement).style
          .display,
      ).toBe("block");
    });

    cleanup();

    // showCard === "never" keeps Hook Card hidden even while holding Shift.
    const servicesNever = createMockServices();
    const baseNever = await servicesNever.getPlayOverlayState();
    vi.spyOn(servicesNever, "getPlayOverlayState").mockResolvedValue({
      ...baseNever,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-never",
      currentText: "カード非表示",
      config: {
        ...baseNever.config,
        showCard: "never",
      },
    });

    render(<OverlayWindowApp services={servicesNever} />);
    const mainNever = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(mainNever.getAttribute("data-overlay-visible")).toBe("true");
    });
    fireEvent.keyDown(window, { key: "Shift" });
    expect(
      (mainNever.querySelector("#kyaru-hook-card") as HTMLElement).style.display,
    ).toBe("none");
  });

  it("shows Shift hint bar, persists dismissal, and suppresses it when shiftGateSupported is false", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    const updateSpy = vi.spyOn(services, "updatePlayOverlayConfig");
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      currentLineId: "line-3",
      currentText: "おはようございます",
      config: {
        ...base.config,
        mode: "floating_card",
        showHintBar: true,
      },
      platform: {
        ...base.platform,
        shiftGateSupported: true,
      },
    });

    render(<OverlayWindowApp services={services} />);

    const dismissBtn = await screen.findByRole("button", {
      name: "Dismiss lookup hint",
    });
    fireEvent.click(dismissBtn);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({ showHintBar: false });
      expect(
        screen.queryByRole("status", { name: "Overlay lookup hint" }),
      ).toBeNull();
    });

    cleanup();

    const servicesNoShift = createMockServices();
    const baseNoShift = await servicesNoShift.getPlayOverlayState();
    vi.spyOn(servicesNoShift, "getPlayOverlayState").mockResolvedValue({
      ...baseNoShift,
      visible: true,
      currentLineId: "line-4",
      currentText: "こんにちは",
      config: {
        ...baseNoShift.config,
        mode: "floating_card",
        showHintBar: true,
      },
      platform: {
        ...baseNoShift.platform,
        shiftGateSupported: false,
      },
    });

    render(<OverlayWindowApp services={servicesNoShift} />);
    await screen.findByLabelText("Play Overlay Window");
    expect(
      screen.queryByRole("status", { name: "Overlay lookup hint" }),
    ).toBeNull();
  });

  it("keeps ocrLook independent from Hook Card cardLook, reconciles ocrOtherText dialogue enhancement, and applies dictionaryOpacity", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      ocrOtherText: true,
      currentLineId: "line-look",
      currentText: "フック台詞だよ",
      ocrFrameWidth: 1280,
      ocrFrameHeight: 720,
      ocrLines: [
        {
          text: "背景看板",
          x: 120,
          y: 80,
          width: 180,
          height: 36,
          confidence: 0.99,
          surface: {
            topHex: "#0f172a",
            bottomHex: "#1e293b",
            textTone: "light",
          },
        },
        {
          // Dialogue OCR line with a slight OCR typo; uncovered because Hook Card is at top-right (autoAlign: false).
          text: "フック台詞だょ",
          x: 120,
          y: 560,
          width: 420,
          height: 36,
          confidence: 0.91,
        },
      ],
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
        autoAlign: false,
        cardRectNorm: { x: 0.55, y: 0.05, width: 0.4, height: 0.15 },
        cardLook: "light",
        ocrLook: "blend",
        dictionaryOpacity: 0.78,
      },
    });

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const hookCard = main.querySelector(
      '#kyaru-hook-card [data-overlay-card="hook"]',
    ) as HTMLElement;
    const ocrStage = main.querySelector("#kyaru-ocr-words") as HTMLElement;
    expect(hookCard.getAttribute("data-card-look")).toBe("light");
    expect(ocrStage.getAttribute("data-ocr-look")).toBe("blend");

    const ocrBoxes = Array.from(
      ocrStage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(ocrBoxes).toHaveLength(2);
    // Menu/HUD OCR box preserved with blend surface tokens.
    expect(ocrBoxes[0].querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "背景看板",
    );
    expect(ocrBoxes[0].style.getPropertyValue("--surface-top")).toBe("#0f172a");
    expect(ocrBoxes[0].getAttribute("data-tone")).toBe("light");
    // Uncovered dialogue OCR box enhanced with exact hooked text!
    expect(ocrBoxes[1].getAttribute("data-hook-enhanced")).toBe("true");
    expect(ocrBoxes[1].querySelector(".kyaru-ocr-text")?.textContent).toBe(
      "フック台詞だよ",
    );

    // Click OCR box to open dictionary popup and verify dictionaryOpacity is applied.
    fireEvent.click(ocrBoxes[0], { clientX: 140, clientY: 95 });

    const popup = await screen.findByRole("region", {
      name: /Overlay Dictionary Lookup/i,
    });
    expect(popup.style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.78");
    expect(popup.style.opacity).toBe("0.78");
  });

  it("wires Hook Card chrome callbacks (text size, opacity, open settings) and Shift+M one-key mining", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    let currentSnap: OverlayStateSnapshot = {
      ...base,
      visible: true,
      textSourceMode: "hook",
      activeAppKey: "steins_gate.exe",
      currentLineId: "line-chrome",
      currentText: "クローム操作テスト",
      config: {
        ...base.config,
        autoAlign: true,
        fontSizePx: 24,
        opacity: 0.9,
      },
    };
    const updateSpy = vi
      .spyOn(services, "updatePlayOverlayConfig")
      .mockImplementation(async (patch) => {
        currentSnap = {
          ...currentSnap,
          config: { ...currentSnap.config, ...patch },
        };
        return currentSnap;
      });
    const openSettingsSpy = vi.fn().mockResolvedValue(undefined);
    services.openPlayTexthookerSettings = openSettingsSpy;
    const mineSpy = vi.spyOn(services, "minePlayLine");

    vi.spyOn(services, "getPlayOverlayState").mockImplementation(
      async () => currentSnap,
    );

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const card = main.querySelector('[data-overlay-card="hook"]') as HTMLElement;

    // Click + text-size button -> persists autoAlign: false + fontSizePx: 32.
    fireEvent.click(
      card.querySelector('[data-hook-action="text-larger"]') as HTMLButtonElement,
    );
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        autoAlign: false,
        fontSizePx: 32,
      });
    });

    // Open ⋯ menu, click 60% opacity preset, then click "Text Hooker Settings…".
    fireEvent.click(
      card.querySelector('[data-hook-action="menu"]') as HTMLButtonElement,
    );
    fireEvent.click(
      card.querySelector('[data-hook-opacity="0.6"]') as HTMLButtonElement,
    );
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({ opacity: 0.6 });
    });

    fireEvent.click(
      card.querySelector('[data-hook-action="open-settings"]') as HTMLButtonElement,
    );
    expect(openSettingsSpy).toHaveBeenCalledWith("steins_gate.exe");

    // Shift+M one-key mining directly from overlay window.
    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    expect(mineSpy).toHaveBeenCalledWith({});
  });

  it("loads Kyaru vocab marks for activeWorkUid and respects showVocabMarks toggle", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    const vocabSpy = vi
      .spyOn(services, "getPlayOverlayVocabMarks")
      .mockResolvedValue([
        { term: "図書館", reading: "としょかん", kind: "lookup_leech", count: 5 },
      ]);

    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      activeWorkUid: "work-42",
      currentLineId: "line-vocab",
      currentText: "放課後に図書館へ行った",
      config: {
        ...base.config,
        showVocabMarks: true,
      },
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");

    await waitFor(() => {
      expect(vocabSpy).toHaveBeenCalledWith("work-42");
    });

    const vocabLayer = main.querySelector("#kyaru-vocab-marks") as HTMLElement;
    expect(vocabLayer.getAttribute("data-enabled")).toBe("true");
    expect(vocabLayer.getAttribute("data-no-scan")).toBe("true");
  });

  it("accepts normal clicks without Shift when Hook Card is dragged outside game bounds and prioritizes HookCardLayer in pointer feed", async () => {
    const services = createMockServices();
    let pointerListener: ((ev: OverlayPointerEvent) => void) | null = null;
    services.subscribePlayOverlayPointer = vi.fn((cb) => {
      pointerListener = cb;
      return () => {
        if (pointerListener === cb) pointerListener = null;
      };
    });
    const hitRegionsSpy = vi.spyOn(services, "setPlayOverlayHitRegions");

    const base = await services.getPlayOverlayState();
    let currentSnap: OverlayStateSnapshot = {
      ...base,
      visible: true,
      textSourceMode: "hook",
      ocrOtherText: true,
      currentLineId: "line-outside",
      currentText: "ウィンドウ外の台詞",
      ocrFrameWidth: 1920,
      ocrFrameHeight: 1080,
      ocrLines: [
        { text: "背景メニュー", x: 120, y: 120, width: 160, height: 32, confidence: 0.99 },
      ],
      config: {
        ...base.config,
        autoAlign: false,
        clickThrough: true,
        hoverLookup: false,
        cardRectNorm: { x: 0.1, y: 0.5, width: 0.25, height: 0.15 },
      },
      platform: {
        ...base.platform,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
      },
    };
    vi.spyOn(services, "getPlayOverlayState").mockImplementation(
      async () => currentSnap,
    );
    vi.spyOn(services, "updatePlayOverlayConfig").mockImplementation(
      async (patch) => {
        currentSnap = {
          ...currentSnap,
          config: { ...currentSnap.config, ...patch },
        };
        return currentSnap;
      },
    );

    // Simulate a wider overlay viewport (1600x900) than the game window (1000x700).
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const card = main.querySelector('[data-overlay-card="hook"]') as HTMLElement;
    const rowEl = card.querySelector(".hook-card-row") as HTMLElement;
    const ocrBox = main.querySelector(".kyaru-ocr-box") as HTMLElement;

    // Pointer feed prioritizes HookCardLayer over OcrTextLayer when both overlap a point.
    mockElementRect(rowEl, { left: 100, top: 100, width: 200, height: 36 });
    mockElementRect(ocrBox, { left: 100, top: 100, width: 200, height: 36 });
    act(() => {
      pointerListener?.({
        x: 150,
        y: 115,
        lookupKeyHeld: true,
        hovering: true,
        buttonDown: false,
      });
    });
    expect(rowEl.getAttribute("data-hover")).toBe("true");
    expect(ocrBox.getAttribute("data-hover")).toBeNull();

    // Release Shift. Inside game bounds, clicking Hook Card text does not open lookup.
    act(() => {
      pointerListener?.({
        x: 150,
        y: 115,
        lookupKeyHeld: false,
        hovering: false,
        buttonDown: false,
      });
    });
    fireEvent.click(rowEl);
    expect(
      screen.queryByRole("region", { name: /Overlay Dictionary Lookup/i }),
    ).toBeNull();

    // Drag Hook Card outside game bounds (x > 1000).
    const bar = card.querySelector(".hook-card-bar") as HTMLElement;
    act(() => {
      dispatchPointer(bar, "pointerdown", { clientX: 200, clientY: 460, pointerId: 1 });
      dispatchPointer(window, "pointermove", { clientX: 1200, clientY: 460, pointerId: 1 });
      dispatchPointer(window, "pointerup", { clientX: 1200, clientY: 460, pointerId: 1 });
    });

    await waitFor(() => {
      expect(main.getAttribute("data-card-outside-game")).toBe("true");
      expect(card.getAttribute("data-outside-game")).toBe("true");
    });

    // Hit region sync disables Shift click-through gating for the outside card.
    const lastHitCall =
      hitRegionsSpy.mock.calls[hitRegionsSpy.mock.calls.length - 1];
    expect(lastHitCall[1]).toBe(false);

    // Clicking the card now opens lookup WITHOUT holding Shift!
    fireEvent.click(rowEl);
    expect(
      await screen.findByRole("region", { name: /Overlay Dictionary Lookup/i }),
    ).toBeTruthy();
  });

  it("preserves #kyaru-ocr-words live DOM nodes & Ranges across React re-renders and Auto-OCR hover pause, then flushes on leave + popup close", async () => {
    const services = createMockServices();
    let listener: ((snap: OverlayStateSnapshot) => void) | null = null;
    services.subscribePlayOverlay = vi.fn((cb) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    });
    const autoOcrPauseSpy = vi.fn().mockResolvedValue(undefined);
    services.setPlayAutoOcrHoverPaused = autoOcrPauseSpy;
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "世界線変動",
      matchedLength: 3,
      entries: [],
    });

    const base = await services.getPlayOverlayState();
    const initialSnap: OverlayStateSnapshot = {
      ...base,
      visible: true,
      textSourceMode: "ocr",
      currentLineId: "line-ocr-1",
      currentText: "",
      ocrFrameWidth: 1920,
      ocrFrameHeight: 1080,
      ocrLines: [
        { text: "世界", x: 100, y: 200, width: 80, height: 32, confidence: 0.99 },
        { text: "線変動", x: 190, y: 200, width: 120, height: 32, confidence: 0.99 },
      ],
      config: {
        ...base.config,
        mode: "in_place_aligned",
        ocrLook: "dark",
      },
    };
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue(initialSnap);

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.querySelectorAll(".kyaru-ocr-box")).toHaveLength(2);
    });

    const ocrStage = main.querySelector("#kyaru-ocr-words") as HTMLElement;
    const boxesBefore = Array.from(
      ocrStage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    const box1TextNode = boxesBefore[1].querySelector(".kyaru-ocr-text")!
      .firstChild as Text;
    const range = document.createRange();
    range.setStart(box1TextNode, 0);
    range.setEnd(box1TextNode, 2);
    expect(range.toString()).toBe("線変");

    // Unrelated React re-renders (lookup modifier key down/up) must not tear down live OCR DOM nodes.
    fireEvent.keyDown(window, { key: "Shift" });
    expect(main.getAttribute("data-lookup-key-held")).toBe("true");
    fireEvent.keyUp(window, { key: "Shift" });
    expect(main.getAttribute("data-lookup-key-held")).toBe("false");
    expect(ocrStage.querySelectorAll(".kyaru-ocr-box")[0]).toBe(boxesBefore[0]);
    expect(box1TextNode.isConnected).toBe(true);
    expect(range.toString()).toBe("線変");

    // Hovering box 0 notifies setPlayAutoOcrHoverPaused(true) and buffers incoming OCR frames.
    fireEvent.mouseEnter(boxesBefore[0], { clientX: 120, clientY: 215 });
    expect(autoOcrPauseSpy).toHaveBeenCalledWith(true);

    act(() => {
      listener?.({
        ...initialSnap,
        ocrLines: [
          { text: "次の場面", x: 100, y: 200, width: 160, height: 32, confidence: 0.99 },
        ],
      });
    });

    // Live DOM nodes remain untouched while hovered!
    expect(ocrStage.querySelectorAll(".kyaru-ocr-box")).toHaveLength(2);
    expect(
      boxesBefore[0].querySelector(".kyaru-ocr-text")?.textContent,
    ).toBe("世界");
    expect(range.toString()).toBe("線変");

    // Clicking box 0 opens lookup and expands cross-box match ("世界線", matchedLength = 3), swallowing box 1.
    fireEvent.click(boxesBefore[0], { clientX: 110, clientY: 215 });
    await waitFor(() => {
      expect(boxesBefore[0].getAttribute("data-expanded")).toBe("true");
      expect(boxesBefore[1].getAttribute("data-swallowed")).toBe("true");
      expect(
        boxesBefore[0].querySelector(".kyaru-ocr-match")?.textContent,
      ).toBe("世界線");
    });

    // Leaving box 0 while popup is still open keeps Auto-OCR paused.
    fireEvent.mouseLeave(boxesBefore[0]);
    expect(autoOcrPauseSpy).not.toHaveBeenCalledWith(false);

    // Closing popup clears match, notifies setPlayAutoOcrHoverPaused(false), and flushes buffered "次の場面".
    const closeBtn = screen.getByRole("button", {
      name: "Close dictionary lookup",
    });
    fireEvent.click(closeBtn);

    await waitFor(() => {
      expect(autoOcrPauseSpy).toHaveBeenLastCalledWith(false);
      const flushedBoxes = ocrStage.querySelectorAll(".kyaru-ocr-box");
      expect(flushedBoxes).toHaveLength(1);
      expect(
        flushedBoxes[0].querySelector(".kyaru-ocr-text")?.textContent,
      ).toBe("次の場面");
    });
  });

  it("keeps #kyaru-hook-card hidden and renders all OCR boxes untouched in pure OCR mode even when currentText is non-empty and ocrOtherText is false", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "ocr",
      ocrOtherText: false,
      currentLineId: "ocr-line-1",
      currentText: "メニュー開始",
      ocrFrameWidth: 1280,
      ocrFrameHeight: 720,
      ocrLines: [
        { text: "メニュー開始", x: 100, y: 120, width: 220, height: 36, confidence: 0.98 },
        { text: "設定", x: 100, y: 180, width: 96, height: 36, confidence: 0.97 },
      ],
      config: {
        ...base.config,
        showCard: "always",
        autoAlign: true,
      },
    });

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    const hookStage = main.querySelector("#kyaru-hook-card") as HTMLElement;
    const ocrStage = main.querySelector("#kyaru-ocr-words") as HTMLElement;

    await waitFor(() => {
      expect(ocrStage.querySelectorAll(".kyaru-ocr-box")).toHaveLength(2);
    });

    expect(hookStage.style.display).toBe("none");
    expect(hookStage.querySelector(".hook-card-text")?.textContent).toBe("");

    const boxes = Array.from(
      ocrStage.querySelectorAll<HTMLElement>(".kyaru-ocr-box"),
    );
    expect(boxes.map((b) => b.querySelector(".kyaru-ocr-text")?.textContent)).toEqual([
      "メニュー開始",
      "設定",
    ]);
    for (const box of boxes) {
      expect(box.getAttribute("data-hook-enhanced")).toBeNull();
    }
  });

  it("registers root and nested child popup rects in setPlayOverlayHitRegions with allowClickThrough=false, then removes them and restores click-through on close", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    const hitRegionsSpy = vi.spyOn(services, "setPlayOverlayHitRegions");

    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-hit-1",
      currentText: "図書館で勉強する",
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
        clickThrough: true,
        hoverLookup: false,
        dictionaryOpacity: 0.9,
      },
    });

    vi.spyOn(services, "lookupDictionaryTerms").mockImplementation(async (req) => {
      if (req.text.startsWith("書物")) {
        return {
          query: req.text,
          matchedLength: 2,
          entries: [
            {
              headword: "書物",
              reading: "しょもつ",
              tags: [],
              deinflectionTrace: [],
              pitchAccents: [],
              frequencies: [],
              definitions: [
                { dictionary: "JMdict", tags: ["n"], glosses: ["books; writings"] },
              ],
            },
          ],
        };
      }
      return {
        query: req.text,
        matchedLength: 3,
        entries: [
          {
            headword: "図書館",
            reading: "としょかん",
            tags: [],
            deinflectionTrace: [],
            pitchAccents: [],
            frequencies: [],
            definitions: [
              {
                dictionary: "JMdict",
                tags: ["n"],
                glosses: ["書物を集めて閲覧させる施設"],
              },
            ],
          },
        ],
      };
    });

    // Give mounted `[data-overlay-hit="popup"]` nodes non-zero DOM rects so collectElementPixelRect captures them.
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.getAttribute("data-overlay-hit") === "popup") {
          const depth = Number(this.getAttribute("data-overlay-popup-depth") ?? "0");
          const left = Number.parseFloat(this.style.left) || 100 + depth * 60;
          const top = Number.parseFloat(this.style.top) || 100 + depth * 40;
          const width = Number.parseFloat(this.style.width) || 400;
          const height = 240;
          return {
            x: left,
            y: top,
            left,
            top,
            right: left + width,
            bottom: top + height,
            width,
            height,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetRect.call(this);
      },
    );

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const row = main.querySelector(".hook-card-row") as HTMLElement;
    fireEvent.keyDown(window, { key: "Shift" });
    fireEvent.click(row);

    const rootGloss = await screen.findByText("書物を集めて閲覧させる施設");
    const rootPopup = main.querySelector(
      '[data-overlay-popup-depth="0"]',
    ) as HTMLElement;
    expect(rootPopup).toBeTruthy();

    await waitFor(() => {
      const last = hitRegionsSpy.mock.calls[hitRegionsSpy.mock.calls.length - 1];
      expect(last[1]).toBe(false);
      expect(
        last[0].some(
          (r) =>
            r.width === Number.parseFloat(rootPopup.style.width) &&
            r.height === 240,
        ),
      ).toBe(true);
    });

    // Shift+click Japanese gloss inside root popup -> opens depth-1 child popup.
    fireEvent.click(rootGloss, { shiftKey: true, clientX: 220, clientY: 200 });
    await screen.findByText("books; writings");

    const popups = Array.from(
      main.querySelectorAll<HTMLElement>('[data-overlay-hit="popup"]'),
    );
    expect(popups).toHaveLength(2);

    await waitFor(() => {
      const last = hitRegionsSpy.mock.calls[hitRegionsSpy.mock.calls.length - 1];
      expect(last[1]).toBe(false);
      const popupRects = last[0].filter((r) => r.height === 240);
      expect(popupRects).toHaveLength(2);
    });

    // Close all popups via root close button -> popup rects removed and click-through restored.
    fireEvent.keyUp(window, { key: "Shift" });
    fireEvent.click(
      screen.getByRole("button", { name: "Close dictionary lookup" }),
    );

    await waitFor(() => {
      expect(main.querySelectorAll('[data-overlay-hit="popup"]')).toHaveLength(0);
      const last = hitRegionsSpy.mock.calls[hitRegionsSpy.mock.calls.length - 1];
      expect(last[1]).toBe(true);
      expect(last[0].filter((r) => r.height === 240)).toHaveLength(0);
    });
  });

  it("swallows outside clicks to close open popups without leaking to the game", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    const hitRegionsSpy = vi.spyOn(services, "setPlayOverlayHitRegions");
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-outside-click",
      currentText: "空が青い",
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
        clickThrough: true,
      },
    });
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "空が青い",
      matchedLength: 1,
      entries: [
        {
          headword: "空",
          reading: "そら",
          tags: [],
          deinflectionTrace: [],
          pitchAccents: [],
          frequencies: [],
          definitions: [{ dictionary: "JMdict", tags: ["n"], glosses: ["sky"] }],
        },
      ],
    });

    const outerClickSpy = vi.fn();
    render(
      <div onClick={outerClickSpy}>
        <OverlayWindowApp services={services} />
      </div>,
    );

    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const row = main.querySelector(".hook-card-row") as HTMLElement;
    fireEvent.keyDown(window, { key: "Shift" });
    fireEvent.click(row);
    fireEvent.keyUp(window, { key: "Shift" });

    await screen.findByText("sky");
    expect(main.className).toContain("pointer-events-auto");
    expect(main.querySelector(".hook-card-match")).toBeTruthy();

    // Clicking outside the popup on <main> closes it without bubbling to outer container.
    fireEvent.click(main);

    await waitFor(() => {
      expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(0);
      expect(main.querySelector(".hook-card-match")).toBeNull();
      expect(main.className).toContain("pointer-events-none");
    });
    expect(outerClickSpy).not.toHaveBeenCalled();

    const last = hitRegionsSpy.mock.calls[hitRegionsSpy.mock.calls.length - 1];
    expect(last[1]).toBe(true);
  });

  it("unwinds nested popups one level per Esc and clears highlights when empty; clicking an earlier popup truncates children above it", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-nested",
      currentText: "図書館へ行く",
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
        clickThrough: true,
      },
    });

    vi.spyOn(services, "lookupDictionaryTerms").mockImplementation(async (req) => {
      if (req.text.startsWith("文書")) {
        return {
          query: req.text,
          matchedLength: 2,
          entries: [
            {
              headword: "文書",
              reading: "ぶんしょ",
              tags: [],
              deinflectionTrace: [],
              pitchAccents: [],
              frequencies: [],
              definitions: [
                { dictionary: "JMdict", tags: ["n"], glosses: ["document"] },
              ],
            },
          ],
        };
      }
      if (req.text.startsWith("書物")) {
        return {
          query: req.text,
          matchedLength: 2,
          entries: [
            {
              headword: "書物",
              reading: "しょもつ",
              tags: [],
              deinflectionTrace: [],
              pitchAccents: [],
              frequencies: [],
              definitions: [
                { dictionary: "JMdict", tags: ["n"], glosses: ["文書を綴じた本"] },
              ],
            },
          ],
        };
      }
      return {
        query: req.text,
        matchedLength: 3,
        entries: [
          {
            headword: "図書館",
            reading: "としょかん",
            tags: [],
            deinflectionTrace: [],
            pitchAccents: [],
            frequencies: [],
            definitions: [
              { dictionary: "JMdict", tags: ["n"], glosses: ["書物を集めた場所"] },
            ],
          },
        ],
      };
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const row = main.querySelector(".hook-card-row") as HTMLElement;
    fireEvent.keyDown(window, { key: "Shift" });
    fireEvent.click(row);

    const gloss0 = await screen.findByText("書物を集めた場所");
    fireEvent.click(gloss0, { shiftKey: true, clientX: 200, clientY: 200 });

    const gloss1 = await screen.findByText("文書を綴じた本");
    fireEvent.click(gloss1, { shiftKey: true, clientX: 240, clientY: 240 });

    await screen.findByText("document");
    expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(3);
    expect(main.querySelector(".hook-card-match")?.textContent).toBe("図書館");

    // 1st Esc unwinds depth 2 -> 2 popups remain, highlight preserved.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(2);
    });
    expect(main.querySelector(".hook-card-match")?.textContent).toBe("図書館");

    // Re-open depth 2, then click inside depth-0 popup to close all child popups above it.
    fireEvent.click(await screen.findByText("文書を綴じた本"), {
      shiftKey: true,
      clientX: 240,
      clientY: 240,
    });
    await screen.findByText("document");
    expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(3);

    fireEvent.keyUp(window, { key: "Shift" });
    const rootPopup = main.querySelector(
      '[data-overlay-popup-depth="0"]',
    ) as HTMLElement;
    fireEvent.click(rootPopup);
    await waitFor(() => {
      expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(1);
    });
    expect(main.querySelector(".hook-card-match")?.textContent).toBe("図書館");

    // Final Esc closes root popup and clears Hook Card highlight.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(main.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(0);
      expect(main.querySelector(".hook-card-match")).toBeNull();
    });
  });

  it("anchors popup beside the looked-up word's anchorRect without obscuring it and applies dictionaryOpacity from overlay.config", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      ocrOtherText: true,
      currentLineId: "line-anchor",
      currentText: "下端の台詞",
      ocrFrameWidth: 1280,
      ocrFrameHeight: 720,
      ocrLines: [
        { text: "上部の看板", x: 180, y: 70, width: 140, height: 32, confidence: 0.99 },
      ],
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
        autoAlign: false,
        clickThrough: false,
        dictionaryOpacity: 0.68,
      },
    });
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "下端",
      matchedLength: 2,
      entries: [],
    });

    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 720, configurable: true });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    // Mock word rect near bottom edge of viewport -> popup should flip ABOVE anchorRect.
    const row = main.querySelector(".hook-card-row") as HTMLElement;
    mockElementRect(row, { left: 260, top: 610, width: 96, height: 30 });
    fireEvent.click(row);

    const hookPopup = await screen.findByRole("region", {
      name: "Overlay Dictionary Lookup",
    });
    expect(hookPopup.getAttribute("data-overlay-popup-placement")).toBe("above");
    expect(Number.parseFloat(hookPopup.style.left)).toBe(260);
    expect(
      Number.parseFloat(hookPopup.style.top) +
        Number.parseFloat(hookPopup.style.maxHeight),
    ).toBeLessThanOrEqual(610);
    expect(hookPopup.style.opacity).toBe("0.68");
    expect(hookPopup.style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.68");

    // Now click OCR box near top edge (y=70, height=32) -> popup should anchor BELOW anchorRect.
    const ocrBox = main.querySelector(".kyaru-ocr-box") as HTMLElement;
    mockElementRect(ocrBox, { left: 180, top: 70, width: 140, height: 32 });
    fireEvent.click(ocrBox, { clientX: 200, clientY: 85 });

    await waitFor(() => {
      const ocrPopup = screen.getByRole("region", {
        name: "Overlay Dictionary Lookup",
      });
      expect(ocrPopup.getAttribute("data-overlay-popup-placement")).toBe("below");
      expect(Number.parseFloat(ocrPopup.style.left)).toBe(180);
      expect(Number.parseFloat(ocrPopup.style.top)).toBeGreaterThanOrEqual(102);
    });
  });

  it("opens and toggles RadialMenu via gamepad chord_triggered and Shift+F9 fallback, updating OS click-through regions", async () => {
    const services = createMockServices();
    let gamepadCb: ((ev: PlayGamepadEvent) => void) | null = null;
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadCb = cb;
      return () => {
        if (gamepadCb === cb) gamepadCb = null;
      };
    });
    const hitRegionsSpy = vi.spyOn(services, "setPlayOverlayHitRegions");
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "ocr",
      ocrLines: [
        { text: "開始", x: 100, y: 120, width: 120, height: 36, confidence: 0.98 },
      ],
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const emitGamepad = (partial: Partial<PlayGamepadEvent>) => {
      act(() => {
        gamepadCb?.({
          kind: "button_down",
          deviceId: "gp-1",
          deviceName: "Steam Deck",
          family: "steam_deck",
          button: null,
          pressedButtons: [],
          leftStick: { x: 0, y: 0 },
          rightStick: { x: 0, y: 0 },
          lookupHeld: false,
          timestampMs: Date.now(),
          ...partial,
        });
      });
    };

    // Open via gamepad chord_triggered
    emitGamepad({ kind: "chord_triggered", pressedButtons: ["ls", "rs"] });
    const radial = await screen.findByRole("region", {
      name: /Kyaru Radial Menu/i,
    });
    expect(radial).toBeTruthy();

    await waitFor(() => {
      const lastCall = hitRegionsSpy.mock.calls.at(-1);
      expect(lastCall?.[1]).toBe(false);
    });

    // Close via Shift+F9 keyboard fallback
    fireEvent.keyDown(window, { key: "F9", shiftKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: /Kyaru Radial Menu/i }),
      ).toBeNull();
    });

    // Re-open via Shift+F9 keyboard fallback
    fireEvent.keyDown(window, { key: "F9", shiftKey: true });
    expect(
      await screen.findByRole("region", { name: /Kyaru Radial Menu/i }),
    ).toBeTruthy();

    // Close with B button and verify click-through restores
    emitGamepad({ kind: "button_down", button: "b", pressedButtons: ["b"] });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: /Kyaru Radial Menu/i }),
      ).toBeNull();
      const lastCall = hitRegionsSpy.mock.calls.at(-1);
      expect(lastCall?.[1]).toBe(true);
    });
  });

  it("gates lookup key held state via lookup_hold_change gamepad events and triggers scan_after_press in OCR mode", async () => {
    const services = createMockServices();
    let gamepadCb: ((ev: PlayGamepadEvent) => void) | null = null;
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadCb = cb;
      return () => {
        if (gamepadCb === cb) gamepadCb = null;
      };
    });
    const scanSpy = vi.spyOn(services, "scanPlayOcr");
    vi.spyOn(services, "listPlayCaptureSources").mockResolvedValue([
      {
        id: "window:game-1",
        kind: "window",
        title: "Test RPG",
        appName: "test_rpg",
        pid: 9001,
        bounds: { x: 0, y: 0, width: 1280, height: 720 },
        onScreen: true,
        backend: "linux-portal",
      },
    ]);

    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "ocr",
      currentText: "",
      ocrLines: [
        { text: "魔法", x: 100, y: 120, width: 100, height: 36, confidence: 0.99 },
      ],
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");

    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    // Holding L4 (lookup_hold_change -> lookupHeld: true) behaves like holding Shift
    act(() => {
      gamepadCb?.({
        kind: "lookup_hold_change",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "l4",
        pressedButtons: ["l4"],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: true,
        timestampMs: 100,
      });
    });

    await waitFor(() => {
      expect(main.getAttribute("data-lookup-key-held")).toBe("true");
    });

    act(() => {
      gamepadCb?.({
        kind: "lookup_hold_change",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "l4",
        pressedButtons: [],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: false,
        timestampMs: 200,
      });
    });

    await waitFor(() => {
      expect(main.getAttribute("data-lookup-key-held")).toBe("false");
    });

    // scan_after_press in OCR mode triggers scanPlayOcr
    act(() => {
      gamepadCb?.({
        kind: "scan_after_press",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "a",
        pressedButtons: [],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: false,
        timestampMs: 300,
      });
    });

    await waitFor(() => {
      expect(scanSpy).toHaveBeenCalledWith("window:game-1", true);
    });
  });

  it("runs Read-Along word stepping -> A, A quick mine -> View cheat sheet -> B exit popup -> B exit Read-Along", async () => {
    const services = createMockServices();
    let gamepadCb: ((ev: PlayGamepadEvent) => void) | null = null;
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadCb = cb;
      return () => {
        if (gamepadCb === cb) gamepadCb = null;
      };
    });
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "図書館で読んだ",
      matchedLength: 3,
      entries: [
        {
          headword: "図書館",
          reading: "としょかん",
          deinflectionTrace: [],
          tags: ["n"],
          pitchAccents: [{ dictionary: "Kanjium", positions: [2] }],
          frequencies: [{ dictionary: "JPDB", displayValue: "1200" }],
          definitions: [
            { dictionary: "JMdict", tags: ["n"], glosses: ["library"] },
          ],
        },
      ],
    });
    const minePlayLineSpy = vi.spyOn(services, "minePlayLine");

    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-ra-1",
      currentText: "放課後 図書館で読んだ",
      config: {
        ...base.config,
        gameModeStyle: "popup",
        showReadAlongBar: true,
      },
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const emitGp = (partial: Partial<PlayGamepadEvent>) => {
      act(() => {
        gamepadCb?.({
          kind: "button_down",
          deviceId: "xbox-1",
          deviceName: "Xbox Controller",
          family: "xbox",
          button: null,
          pressedButtons: [],
          leftStick: { x: 0, y: 0 },
          rightStick: { x: 0, y: 0 },
          lookupHeld: false,
          timestampMs: Date.now(),
          ...partial,
        });
      });
    };

    // Open RadialMenu -> step to slot 1 ("read_along") -> confirm with A
    emitGp({ kind: "chord_triggered" });
    await screen.findByRole("region", { name: /Kyaru Radial Menu/i });
    emitGp({ button: "dpad_right", pressedButtons: ["dpad_right"] });
    emitGp({ button: "a", pressedButtons: ["a"] });

    // Read-Along Bar appears in word mode
    const bar = await screen.findByRole("region", { name: "Read-Along Bar" });
    expect(bar.getAttribute("data-step-mode")).toBe("word");

    // Step right to second word ("図書館")
    emitGp({ button: "dpad_right", pressedButtons: ["dpad_right"] });

    // Press A -> opens Hachidori popup & focuses popup actions
    emitGp({ button: "a", pressedButtons: ["a"] });
    const popupRegion = await screen.findByRole("region", {
      name: /Overlay Dictionary Lookup/i,
    });
    expect(popupRegion.textContent).toContain("図書館");
    await waitFor(() => {
      expect(within(popupRegion).getByText("library")).toBeTruthy();
    });

    // Press A again (A, A quick mine!) -> mines entry via Play overlay minePlayLine
    emitGp({ button: "a", pressedButtons: ["a"] });
    await waitFor(() => {
      expect(minePlayLineSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          lineId: "line-ra-1",
          expression: "図書館",
          reading: "としょかん",
          includeAudio: true,
          includeScreenshot: true,
        }),
      );
    });

    // View toggles Controls Cheat Sheet
    emitGp({ button: "view", pressedButtons: ["view"] });
    expect(
      await screen.findByRole("dialog", {
        name: /Read-Along Controls Cheat Sheet/i,
      }),
    ).toBeTruthy();
    // B closes cheat sheet first
    emitGp({ button: "b", pressedButtons: ["b"] });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", {
          name: /Read-Along Controls Cheat Sheet/i,
        }),
      ).toBeNull();
    });

    // B exits popup back to Read-Along stepping
    emitGp({ button: "b", pressedButtons: ["b"] });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: /Overlay Dictionary Lookup/i }),
      ).toBeNull();
      expect(screen.getByRole("region", { name: "Read-Along Bar" })).toBeTruthy();
    });

    // Y toggles Word -> Char stepping mode
    emitGp({ button: "y", pressedButtons: ["y"] });
    expect(
      screen.getByRole("region", { name: "Read-Along Bar" }).getAttribute(
        "data-step-mode",
      ),
    ).toBe("char");

    // B exits Read-Along completely back to game
    emitGp({ button: "b", pressedButtons: ["b"] });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Read-Along Bar" }),
      ).toBeNull();
    });
  });

  it("renders FullScreenLookupView when gameModeStyle is fullscreen and supports A, A quick mine", async () => {
    const services = createMockServices();
    let gamepadCb: ((ev: PlayGamepadEvent) => void) | null = null;
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadCb = cb;
      return () => {
        if (gamepadCb === cb) gamepadCb = null;
      };
    });
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "冒険を始める",
      matchedLength: 2,
      entries: [
        {
          headword: "冒険",
          reading: "ぼうけん",
          deinflectionTrace: [],
          tags: ["n"],
          pitchAccents: [{ dictionary: "Kanjium", positions: [0] }],
          frequencies: [{ dictionary: "JPDB", displayValue: "1500" }],
          definitions: [
            { dictionary: "JMdict", tags: ["n"], glosses: ["adventure"] },
          ],
        },
      ],
    });
    const mineSpy = vi.spyOn(services, "mineDictionaryEntry").mockResolvedValue({
      ankiNoteId: 99,
      deckName: "Japanese",
      modelName: "Lapis",
      headword: "冒険",
      hasAudio: false,
      hasScreenshot: false,
    });

    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "ocr",
      ocrLines: [
        {
          text: "冒険を始める",
          x: 100,
          y: 520,
          width: 300,
          height: 36,
          confidence: 0.99,
        },
      ],
      config: {
        ...base.config,
        gameModeStyle: "fullscreen",
      },
    });

    render(<OverlayWindowApp services={services} />);
    await waitFor(async () => {
      const main = await screen.findByLabelText("Play Overlay Window");
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    const emitGp = (partial: Partial<PlayGamepadEvent>) => {
      act(() => {
        gamepadCb?.({
          kind: "button_down",
          deviceId: "ps-1",
          deviceName: "DualSense",
          family: "playstation",
          button: null,
          pressedButtons: [],
          leftStick: { x: 0, y: 0 },
          rightStick: { x: 0, y: 0 },
          lookupHeld: false,
          timestampMs: Date.now(),
          ...partial,
        });
      });
    };

    // Open RadialMenu -> Read-Along
    emitGp({ kind: "chord_triggered" });
    await screen.findByRole("region", { name: /Kyaru Radial Menu/i });
    emitGp({ button: "dpad_right", pressedButtons: ["dpad_right"] });
    emitGp({ button: "a", pressedButtons: ["a"] });

    // FullScreenLookupView renders instead of floating ReadAlongBar
    const fsDialog = await screen.findByRole("dialog", {
      name: /Full-Screen Dictionary Lookup/i,
    });
    expect(fsDialog.getAttribute("data-fullscreen-focus-zone")).toBe("text");
    await waitFor(() => {
      expect(within(fsDialog).getByText("adventure")).toBeTruthy();
    });

    // A focuses popup actions -> A mines entry
    emitGp({ button: "a", pressedButtons: ["a"] });
    expect(fsDialog.getAttribute("data-fullscreen-focus-zone")).toBe("popup");
    emitGp({ button: "a", pressedButtons: ["a"] });
    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledTimes(1);
    });

    // B returns to text zone, second B exits full-screen view
    emitGp({ button: "b", pressedButtons: ["b"] });
    expect(fsDialog.getAttribute("data-fullscreen-focus-zone")).toBe("text");
    emitGp({ button: "b", pressedButtons: ["b"] });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", {
          name: /Full-Screen Dictionary Lookup/i,
        }),
      ).toBeNull();
    });
  });

  it("opens Text Hooker submenu inside RadialMenu for hooked games, switches threads, and updates card config", async () => {
    const services = createMockServices();
    let gamepadCb: ((ev: PlayGamepadEvent) => void) | null = null;
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadCb = cb;
      return () => {
        if (gamepadCb === cb) gamepadCb = null;
      };
    });

    const sessionBase = await services.getPlaySessionSnapshot();
    const threads = [
      {
        key: "thread-1",
        pid: 4242,
        name: "Main Dialogue",
        hookcode: "HB0@0",
        ctxLow16: 1,
        ctx2Low16: 0,
        latestText: "こんにちは",
        sampleCount: 12,
        likelyNoise: false,
        hasJapanese: true,
        updatedAtMs: 1000,
      },
      {
        key: "thread-2",
        pid: 4242,
        name: "Narration",
        hookcode: "HB1@0",
        ctxLow16: 2,
        ctx2Low16: 0,
        latestText: "風が吹く",
        sampleCount: 4,
        likelyNoise: false,
        hasJapanese: true,
        updatedAtMs: 900,
      },
    ];
    vi.spyOn(services, "getPlaySessionSnapshot").mockResolvedValue({
      ...sessionBase,
      phase: "attached",
      selectedThreadKey: "thread-1",
      threads,
    });
    const selectThreadSpy = vi
      .spyOn(services, "selectPlayHookThread")
      .mockResolvedValue({
        ...sessionBase,
        phase: "attached",
        selectedThreadKey: "thread-2",
        threads,
      });
    const updateConfigSpy = vi.spyOn(services, "updatePlayOverlayConfig");

    await services.togglePlayOverlay(true);
    await services.updatePlayOverlayConfig({
      showCard: "always",
      cardLook: "theme",
      autoAlign: true,
    });
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentText: "こんにちは",
    });

    render(<OverlayWindowApp services={services} />);
    await waitFor(async () => {
      const main = await screen.findByLabelText("Play Overlay Window");
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    // Open RadialMenu via Shift+F9 -> click "Text Hooker" slot (auto-swapped from auto_ocr for hooked games)
    fireEvent.keyDown(window, { key: "F9", shiftKey: true });
    const radial = await screen.findByRole("region", {
      name: /Kyaru Radial Menu/i,
    });
    const hookerSlot = within(radial).getByRole("menuitem", {
      name: /Text Hooker/i,
    });
    fireEvent.click(hookerSlot);

    // Wait for threads to load into the inline Text Hooker submenu and switch to "Narration"
    const narrationBtn = await screen.findByRole("button", {
      name: /Narration/i,
    });
    fireEvent.click(narrationBtn);
    await waitFor(() => {
      expect(selectThreadSpy).toHaveBeenCalledWith("thread-2");
    });

    // Toggle Auto-Align via the submenu control
    const nextAutoAlignBtn = screen.getByRole("button", {
      name: "Next Auto-Align",
    });
    fireEvent.click(nextAutoAlignBtn);
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({ autoAlign: false });
    });

    // Enter Move / Resize Card mode, nudge right via D-pad, and confirm with A
    const moveResizeRow = screen.getByRole("button", {
      name: /Move \/ Resize Card/i,
    });
    fireEvent.click(moveResizeRow);
    await screen.findByRole("region", { name: /Move and Resize Hook Card/i });
    act(() => {
      gamepadCb?.({
        kind: "button_down",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "dpad_right",
        pressedButtons: ["dpad_right"],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: false,
        timestampMs: 400,
      });
    });
    act(() => {
      gamepadCb?.({
        kind: "button_down",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "a",
        pressedButtons: ["a"],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: false,
        timestampMs: 450,
      });
    });
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cardRectNorm: expect.objectContaining({
            x: expect.any(Number),
          }),
        }),
      );
    });

    // Verify gamepad B returns from submenu to radial wheel
    act(() => {
      gamepadCb?.({
        kind: "button_down",
        deviceId: "deck-1",
        deviceName: "Steam Deck",
        family: "steam_deck",
        button: "b",
        pressedButtons: ["b"],
        leftStick: { x: 0, y: 0 },
        rightStick: { x: 0, y: 0 },
        lookupHeld: false,
        timestampMs: 500,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: /Scan OCR/i })).toBeTruthy();
    });
  });

  it("handles pause_game, pause_and_scan, and pause_and_read_along shortcuts and radial actions", async () => {
    const services = createMockServices();
    const togglePauseSpy = vi.spyOn(services, "togglePlayPause");
    const setReasonSpy = vi.spyOn(services, "setPlayPauseReason");
    const resumeSpy = vi.spyOn(services, "resumePausedGame");
    const scanSpy = vi.spyOn(services, "scanPlayOcr").mockResolvedValue({
      engine: "paddle_ocr",
      lines: [],
      blocks: [],
      emittedLine: null,
      cached: false,
      elapsedMs: 12,
    });
    vi.spyOn(services, "listPlayCaptureSources").mockResolvedValue([
      {
        id: "window-1",
        kind: "window",
        title: "Steins;Gate",
        appName: "steins_gate.exe",
        pid: 4242,
        bounds: { x: 0, y: 0, width: 1280, height: 720 },
        onScreen: true,
        backend: "hyprland",
      },
    ]);

    await services.togglePlayOverlay(true);
    await services.alignPlayOverlayOcr([
      {
        text: "未来ガジェット研究所",
        x: 100,
        y: 520,
        width: 360,
        height: 36,
        confidence: 0.99,
      },
    ]);

    render(<OverlayWindowApp services={services} />);
    await waitFor(async () => {
      const main = await screen.findByLabelText("Play Overlay Window");
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
    });

    // Shift+P triggers pause_game -> toggles manual pause and renders Paused · Resume pill
    fireEvent.keyDown(window, { key: "P", shiftKey: true });
    await waitFor(() => {
      expect(togglePauseSpy).toHaveBeenCalledWith("manual");
      expect(screen.getByRole("button", { name: /Paused · Resume/i })).toBeTruthy();
    });

    // Clicking the Paused · Resume pill invokes resumePausedGame()
    fireEvent.click(screen.getByRole("button", { name: /Paused · Resume/i }));
    await waitFor(() => {
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByRole("button", { name: /Paused · Resume/i }),
      ).toBeNull();
    });

    // Shift+F11 triggers pause_and_scan -> acquires manual pause and runs OCR scan
    fireEvent.keyDown(window, { key: "F11", shiftKey: true });
    await waitFor(() => {
      expect(setReasonSpy).toHaveBeenCalledWith("manual", true);
      expect(scanSpy).toHaveBeenCalledWith("window-1", true);
    });

    // Shift+F12 triggers pause_and_read_along -> acquires manual pause and opens Read-Along Bar
    fireEvent.keyDown(window, { key: "F12", shiftKey: true });
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Read-Along Bar" })).toBeTruthy();
    });
  });

  it("holds and releases multi-reason pause states (radial_menu + lookup + manual) and surfaces non-fatal pause notices", async () => {
    const services = createMockServices();
    let overlayListener: ((snap: OverlayStateSnapshot) => void) | null = null;
    services.subscribePlayOverlay = vi.fn((cb) => {
      overlayListener = cb;
      return () => {
        if (overlayListener === cb) overlayListener = null;
      };
    });

    await services.togglePlayOverlay(true);
    await services.updatePlayOverlayConfig({
      autoPauseOnLookup: true,
      mode: "floating_card",
      showCard: "always",
      clickThrough: true,
    });
    const base = await services.getPlayOverlayState();
    const hookStateBase: OverlayStateSnapshot = {
      ...base,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-multi",
      currentText: "今日はいい天気だね",
    };
    const origSetReason = services.setPlayPauseReason.bind(services);
    const origTogglePause = services.togglePlayPause.bind(services);
    const origLookupPause = services.setPlayLookupPause.bind(services);
    const withHookFields = (snap: OverlayStateSnapshot): OverlayStateSnapshot => ({
      ...snap,
      visible: true,
      textSourceMode: "hook",
      currentLineId: "line-multi",
      currentText: "今日はいい天気だね",
    });

    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue(hookStateBase);
    const setReasonSpy = vi
      .spyOn(services, "setPlayPauseReason")
      .mockImplementation(async (reason, active) =>
        withHookFields(await origSetReason(reason, active)),
      );
    vi.spyOn(services, "togglePlayPause").mockImplementation(async (reason) =>
      withHookFields(await origTogglePause(reason)),
    );
    const lookupPauseSpy = vi
      .spyOn(services, "setPlayLookupPause")
      .mockImplementation(async (paused) =>
        withHookFields(await origLookupPause(paused)),
      );
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "今日はいい天気だね",
      matchedLength: 2,
      entries: [],
    });

    render(<OverlayWindowApp services={services} />);
    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
      expect(main.querySelector(".hook-card-row")).toBeTruthy();
    });

    // Opening RadialMenu with autoPauseOnLookup acquires "radial_menu", closing releases it
    fireEvent.keyDown(window, { key: "F9", shiftKey: true });
    await screen.findByRole("region", { name: /Kyaru Radial Menu/i });
    await waitFor(() => {
      expect(setReasonSpy).toHaveBeenCalledWith("radial_menu", true);
    });

    fireEvent.keyDown(window, { key: "F9", shiftKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: /Kyaru Radial Menu/i }),
      ).toBeNull();
      expect(setReasonSpy).toHaveBeenCalledWith("radial_menu", false);
    });

    // Acquire manual pause, then open dictionary lookup -> closing lookup releases "lookup" while keeping "manual" paused
    fireEvent.keyDown(window, { key: "P", shiftKey: true });
    await waitFor(() => {
      expect(
        screen
          .getByRole("button", { name: /Paused · Resume/i })
          .getAttribute("data-pause-reasons"),
      ).toBe("manual");
    });

    const row = main.querySelector(".hook-card-row") as HTMLElement;
    fireEvent.keyDown(window, { key: "Shift" });
    fireEvent.click(row);
    await waitFor(() => {
      expect(lookupPauseSpy).toHaveBeenCalledWith(true);
      expect(
        screen.getByRole("region", { name: /Overlay Dictionary Lookup/i }),
      ).toBeTruthy();
    });

    // Dismiss popup by clicking outside -> releases lookup hold while manual hold remains active
    fireEvent.click(main);
    await waitFor(() => {
      expect(lookupPauseSpy).toHaveBeenCalledWith(false);
      expect(
        screen.queryByRole("region", { name: /Overlay Dictionary Lookup/i }),
      ).toBeNull();
    });
    expect(
      screen
        .getByRole("button", { name: /Paused · Resume/i })
        .getAttribute("data-pause-reasons"),
    ).toBe("manual");

    // Emit a non-fatal backend notice (e.g. anti-cheat refusal) and verify it renders and dismisses cleanly
    const current = await services.getPlayOverlayState();
    act(() => {
      overlayListener?.({
        ...current,
        visible: true,
        lookupPaused: false,
        pauseStatus: {
          paused: false,
          supported: true,
          targetPid: 4242,
          suspendedPids: [],
          activeReasons: [],
          notice: "Cannot pause protected anti-cheat process (EasyAntiCheat).",
          recoveredPids: [],
          corkedAudio: false,
          pausedSinceMs: null,
        },
      });
    });

    const notice = await screen.findByTestId("overlay-pause-notice");
    expect(notice.textContent).toContain("EasyAntiCheat");
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss pause notice" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("overlay-pause-notice")).toBeNull();
    });
  });
});
