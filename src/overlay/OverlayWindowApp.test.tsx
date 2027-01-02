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
});
