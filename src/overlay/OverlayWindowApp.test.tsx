import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type { OverlayStateSnapshot } from "../services/types";
import { OverlayWindowApp } from "./OverlayWindowApp";

afterEach(() => {
  cleanup();
});

describe("OverlayWindowApp", () => {
  it("subscribes to overlay state updates, renders floating card text, and triggers Hachidori lookup with auto-pause", async () => {
    const services = createMockServices();
    let listener: ((snap: OverlayStateSnapshot) => void) | null = null;
    services.subscribePlayOverlay = vi.fn((cb) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    });
    const pauseSpy = vi.spyOn(services, "setPlayLookupPause");

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    expect(main.getAttribute("data-overlay-visible")).toBe("false");

    const base = await services.getPlayOverlayState();
    act(() => {
      listener?.({
        ...base,
        visible: true,
        currentLineId: "line-1",
        currentText: "今日はいい天気だね",
        config: {
          ...base.config,
          mode: "floating_card",
          autoPauseOnLookup: true,
          showCard: "always",
        },
      });
    });

    await waitFor(() => {
      expect(main.getAttribute("data-overlay-visible")).toBe("true");
      expect(main.getAttribute("data-overlay-mode")).toBe("floating_card");
    });

    const card = main.querySelector('[data-overlay-card="floating"]') as HTMLElement;
    expect(card).toBeTruthy();

    const firstWordBtn = card.querySelector("button") as HTMLButtonElement;
    fireEvent.click(firstWordBtn);

    await waitFor(() => {
      expect(pauseSpy).toHaveBeenCalledWith(true);
      expect(
        screen.getByRole("region", { name: /Overlay Dictionary Lookup/i }),
      ).toBeTruthy();
    });
  });

  it("renders aligned OCR spans in in_place_aligned mode", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      currentLineId: "line-2",
      currentText: "エル・プサイ・コングルゥ",
      config: {
        ...base.config,
        mode: "in_place_aligned",
      },
      alignedSpans: [
        {
          text: "エル・プサイ・コングルゥ",
          x: 0.1,
          y: 0.75,
          width: 0.8,
          height: 0.1,
          confidence: 0.96,
          sourceLineIndex: 0,
        },
      ],
    });

    render(<OverlayWindowApp services={services} />);

    const main = await screen.findByLabelText("Play Overlay Window");
    await waitFor(() => {
      expect(main.getAttribute("data-overlay-mode")).toBe("in_place_aligned");
      expect(
        main.querySelector('[data-overlay-card="aligned"]'),
      ).toBeTruthy();
      expect(screen.getByText("エル・プサイ・コングルゥ")).toBeTruthy();
    });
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

  it("keeps ocrLook on #kyaru-ocr-words independent from floating cardLook and applies dictionaryOpacity to popup", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    vi.spyOn(services, "getPlayOverlayState").mockResolvedValue({
      ...base,
      visible: true,
      currentLineId: "line-look",
      currentText: "フック台詞",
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
      ],
      config: {
        ...base.config,
        mode: "floating_card",
        showCard: "always",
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

    const floatingCard = main.querySelector(
      '[data-overlay-card="floating"]',
    ) as HTMLElement;
    const ocrStage = main.querySelector("#kyaru-ocr-words") as HTMLElement;
    expect(floatingCard.getAttribute("data-card-look")).toBe("light");
    expect(floatingCard.innerHTML).toContain("bg-white");
    expect(ocrStage.getAttribute("data-ocr-look")).toBe("blend");

    const ocrBox = ocrStage.querySelector(".kyaru-ocr-box") as HTMLElement;
    expect(ocrBox.style.getPropertyValue("--surface-top")).toBe("#0f172a");
    expect(ocrBox.getAttribute("data-tone")).toBe("light");

    // Click OCR box to open dictionary popup and verify dictionaryOpacity is applied.
    fireEvent.click(ocrBox, { clientX: 140, clientY: 95 });

    const popup = await screen.findByRole("region", {
      name: /Overlay Dictionary Lookup/i,
    });
    expect(popup.style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.78");
    expect(popup.style.opacity).toBe("0.78");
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
});
