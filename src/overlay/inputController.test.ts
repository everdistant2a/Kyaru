import { describe, expect, it, vi } from "vitest";
import {
  OverlayInputController,
  resolveEffectiveClickThrough,
  resolveHoverLookupEnabled,
  resolveOverlayAllowClickThrough,
  shouldShowHintBar,
  type OverlayInputTimerAdapter,
} from "./inputController";

function makeFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, () => void>();
  const timers: OverlayInputTimerAdapter = {
    setTimeout(fn) {
      const id = nextId++;
      tasks.set(id, fn);
      return id;
    },
    clearTimeout(handle) {
      tasks.delete(handle as number);
    },
  };
  return {
    timers,
    pendingCount: () => tasks.size,
    flushAll() {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, fn] of entries) fn();
    },
  };
}

describe("OverlayInputController", () => {
  it("gates clicks and synthetic hover behind lookupKey when click-through is enabled", () => {
    const controller = new OverlayInputController();
    controller.configure(
      {
        clickThrough: true,
        cardLook: "theme",
        hoverLookup: false,
        hoverDelayMs: 220,
      },
      { shiftGateSupported: true },
    );

    controller.handlePointerTarget("seg-0");
    expect(controller.getSnapshot().hoveredTargetId).toBeNull();
    expect(controller.resolveClick("text")).toBe("pass_through");

    controller.setLookupKeyHeld(true);
    expect(controller.getSnapshot().hoveredTargetId).toBe("seg-0");
    expect(controller.resolveClick("text")).toBe("lookup");

    // Once popup is open, next click outside dismisses it instead of passing through.
    controller.setPopupState(true, false);
    expect(controller.resolveClick("popup")).toBe("keep_popup");
    expect(controller.resolveClick("outside")).toBe("dismiss_popup");
    expect(controller.getSnapshot().popupOpen).toBe(false);
  });

  it("opens lookup after hover dwell, rejects fast sweeps, and closes when leaving text and popup", () => {
    const fake = makeFakeTimers();
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const controller = new OverlayInputController(
      { onOpenHoverLookup: onOpen, onCloseHoverLookup: onClose },
      fake.timers,
    );
    controller.configure(
      {
        clickThrough: true,
        cardLook: "theme",
        hoverLookup: true,
        hoverDelayMs: 220,
      },
      { shiftGateSupported: true },
    );

    // Fast sweep: move from seg-0 to seg-4 before dwell expires -> only seg-4 opens.
    controller.handlePointerTarget("seg-0");
    controller.handlePointerTarget("seg-4");
    expect(fake.pendingCount()).toBe(1);
    fake.flushAll();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("seg-4");

    // Moving onto popup keeps it open even after leaving text.
    controller.setPointerOverPopup(true);
    controller.handlePointerTarget(null);
    fake.flushAll();
    expect(onClose).not.toHaveBeenCalled();

    // Leaving popup closes hover-opened lookup.
    controller.setPointerOverPopup(false);
    fake.flushAll();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks clickThrough on transparent looks and forces hoverLookup + hides hint bar when shiftGateSupported is false", () => {
    expect(
      resolveEffectiveClickThrough({
        clickThrough: false,
        cardLook: "transparent",
      }),
    ).toBe(true);
    expect(
      resolveEffectiveClickThrough({
        clickThrough: false,
        cardLook: "theme",
        ocrLook: "transparent",
      }),
    ).toBe(true);
    expect(
      resolveEffectiveClickThrough({
        clickThrough: false,
        cardLook: "theme",
      }),
    ).toBe(false);

    expect(
      resolveHoverLookupEnabled(
        { hoverLookup: false },
        { shiftGateSupported: false },
      ),
    ).toBe(true);
    expect(
      shouldShowHintBar({ showHintBar: true }, { shiftGateSupported: false }, true),
    ).toBe(false);
    expect(
      shouldShowHintBar({ showHintBar: true }, { shiftGateSupported: true }, true),
    ).toBe(true);
    expect(
      shouldShowHintBar({ showHintBar: false }, { shiftGateSupported: true }, true),
    ).toBe(false);
  });

  it("accepts normal clicks without Shift when Hook Card is dragged outside game bounds", () => {
    const controller = new OverlayInputController();
    controller.configure(
      {
        clickThrough: true,
        cardLook: "theme",
        hoverLookup: false,
        hoverDelayMs: 220,
      },
      { shiftGateSupported: true },
    );

    controller.handlePointerTarget("hook-card-row-0");
    expect(controller.getSnapshot().cardOutsideGameBounds).toBe(false);
    expect(controller.getSnapshot().interactiveTextActive).toBe(false);
    expect(controller.resolveClick("text")).toBe("pass_through");
    expect(
      controller.resolveClick("text", { outsideGameBounds: true }),
    ).toBe("lookup");

    controller.setCardOutsideGameBounds(true);
    expect(controller.getSnapshot().cardOutsideGameBounds).toBe(true);
    expect(controller.getSnapshot().interactiveTextActive).toBe(true);
    expect(controller.getSnapshot().hoveredTargetId).toBe("hook-card-row-0");
    expect(controller.resolveClick("text")).toBe("lookup");

    expect(
      resolveOverlayAllowClickThrough(
        { clickThrough: true, cardLook: "theme" },
        { popupOpen: false, cardOutsideGameBounds: false },
      ),
    ).toBe(true);
    expect(
      resolveOverlayAllowClickThrough(
        { clickThrough: true, cardLook: "theme" },
        { popupOpen: false, cardOutsideGameBounds: true },
      ),
    ).toBe(false);
    expect(
      resolveOverlayAllowClickThrough(
        { clickThrough: true, cardLook: "theme" },
        { popupOpen: true, cardOutsideGameBounds: false },
      ),
    ).toBe(false);
  });

  it("emits change from handlePointerFeed when lookupKeyHeld toggles while hovering the same target", () => {
    const onChange = vi.fn();
    const controller = new OverlayInputController({ onChange });
    controller.configure(
      {
        clickThrough: true,
        cardLook: "theme",
        hoverLookup: false,
        hoverDelayMs: 220,
      },
      { shiftGateSupported: true },
    );

    controller.handlePointerFeed(
      { x: 100, y: 100, lookupKeyHeld: true, hovering: true, buttonDown: false },
      "hook-card-row-0",
      false,
    );
    expect(controller.getSnapshot().lookupKeyHeld).toBe(true);
    expect(controller.getSnapshot().hoveredTargetId).toBe("hook-card-row-0");

    onChange.mockClear();
    controller.handlePointerFeed(
      { x: 100, y: 100, lookupKeyHeld: false, hovering: true, buttonDown: false },
      "hook-card-row-0",
      false,
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].lookupKeyHeld).toBe(false);
    expect(onChange.mock.calls[0][0].hoveredTargetId).toBeNull();
  });

  it("cancels pending hover-close when a hover-opened popup is promoted to pinned (nested popup / click)", () => {
    const fake = makeFakeTimers();
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const controller = new OverlayInputController(
      { onOpenHoverLookup: onOpen, onCloseHoverLookup: onClose },
      fake.timers,
    );
    controller.configure(
      {
        clickThrough: true,
        cardLook: "theme",
        hoverLookup: true,
        hoverDelayMs: 150,
      },
      { shiftGateSupported: true },
    );

    controller.handlePointerTarget("hook-card-row-0");
    fake.flushAll();
    expect(onOpen).toHaveBeenCalledWith("hook-card-row-0");
    expect(controller.getSnapshot().popupOpenedByHover).toBe(true);

    // Leave text -> schedules hover close timer.
    controller.handlePointerTarget(null);
    expect(fake.pendingCount()).toBe(1);

    // Nested child popup or click promotes popup to pinned -> cancels close timer.
    controller.setPopupState(true, false);
    expect(fake.pendingCount()).toBe(0);
    expect(controller.getSnapshot().popupOpen).toBe(true);
    expect(controller.getSnapshot().popupOpenedByHover).toBe(false);

    // Leaving popup later must not trigger hover-close.
    controller.setPointerOverPopup(true);
    controller.setPointerOverPopup(false);
    fake.flushAll();
    expect(onClose).not.toHaveBeenCalled();
    expect(controller.getSnapshot().popupOpen).toBe(true);
  });
});
