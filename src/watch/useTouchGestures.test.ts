import { createElement } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useTouchGestures,
  type UseTouchGesturesOptions,
} from "./useTouchGestures";

function Harness({ opts }: { opts: UseTouchGesturesOptions }) {
  const { handlers, feedback } = useTouchGestures(opts);
  return createElement(
    "div",
    {
      "data-testid": "stage",
      ...handlers,
      style: { width: 800, height: 400 },
    },
    createElement(
      "div",
      { "data-subtitle-overlay": "true", "data-testid": "sub" },
      "Subtitle",
    ),
    createElement(
      "div",
      { "data-player-osc": "true", "data-testid": "osc" },
      "Controls",
    ),
    createElement("button", { type: "button", "data-testid": "btn" }, "Action"),
    feedback
      ? createElement(
          "div",
          { "data-testid": "feedback", "data-kind": feedback.kind },
          feedback.label,
        )
      : null,
  );
}

function makeOpts(
  overrides: Partial<UseTouchGesturesOptions> = {},
): UseTouchGesturesOptions {
  return {
    enabled: true,
    doubleTapAction: "seek_5s",
    longPressSpeed: 2.0,
    currentTime: 60,
    duration: 300,
    volume: 50,
    brightness: 1.0,
    playbackRate: 1.0,
    onSeekTo: vi.fn(),
    onStepCue: vi.fn(),
    onSetVolume: vi.fn(),
    onSetBrightness: vi.fn(),
    onSetTempSpeed: vi.fn(),
    onSingleTapStage: vi.fn(),
    ...overrides,
  };
}

function mockStageRect(el: HTMLElement) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    right: 800,
    bottom: 400,
    width: 800,
    height: 400,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

function firePointer(
  el: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: {
    pointerId: number;
    pointerType: string;
    clientX: number;
    clientY: number;
  },
) {
  // jsdom lacks native PointerEvent and drops pointerType/pointerId from MouseEvent init.
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  Object.defineProperty(ev, "pointerId", { value: init.pointerId });
  Object.defineProperty(ev, "pointerType", { value: init.pointerType });
  fireEvent(el, ev);
}

describe("useTouchGestures", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores mouse pointers and taps inside subtitle overlay, OSC, or buttons", () => {
    const opts = makeOpts();
    const { getByTestId } = render(createElement(Harness, { opts }));
    const stage = getByTestId("stage");
    mockStageRect(stage);

    // Mouse pointer ignored
    firePointer(stage, "pointerdown", {
      pointerId: 1,
      pointerType: "mouse",
      clientX: 400,
      clientY: 200,
    });
    firePointer(stage, "pointerup", {
      pointerId: 1,
      pointerType: "mouse",
      clientX: 400,
      clientY: 200,
    });

    // Touch inside subtitle overlay ignored
    const sub = getByTestId("sub");
    firePointer(sub, "pointerdown", {
      pointerId: 2,
      pointerType: "touch",
      clientX: 400,
      clientY: 360,
    });
    firePointer(sub, "pointerup", {
      pointerId: 2,
      pointerType: "touch",
      clientX: 400,
      clientY: 360,
    });

    // Touch inside OSC ignored
    const osc = getByTestId("osc");
    firePointer(osc, "pointerdown", {
      pointerId: 3,
      pointerType: "touch",
      clientX: 400,
      clientY: 380,
    });
    firePointer(osc, "pointerup", {
      pointerId: 3,
      pointerType: "touch",
      clientX: 400,
      clientY: 380,
    });

    // Touch on button ignored
    const btn = getByTestId("btn");
    firePointer(btn, "pointerdown", {
      pointerId: 4,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    firePointer(btn, "pointerup", {
      pointerId: 4,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });

    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(opts.onSingleTapStage).not.toHaveBeenCalled();
    expect(opts.onSeekTo).not.toHaveBeenCalled();
    expect(opts.onSetTempSpeed).not.toHaveBeenCalled();
  });

  it("handles left/right double-tap seek and cue_step, and center single-tap immediately", () => {
    const opts = makeOpts({ doubleTapAction: "seek_5s", currentTime: 60 });
    const { getByTestId, rerender } = render(createElement(Harness, { opts }));
    const stage = getByTestId("stage");
    mockStageRect(stage);

    // Center single tap fires immediately
    firePointer(stage, "pointerdown", {
      pointerId: 1,
      pointerType: "touch",
      clientX: 400,
      clientY: 200,
    });
    firePointer(stage, "pointerup", {
      pointerId: 1,
      pointerType: "touch",
      clientX: 400,
      clientY: 200,
    });
    expect(opts.onSingleTapStage).toHaveBeenCalledTimes(1);

    // Right double-tap seeks +5s
    firePointer(stage, "pointerdown", {
      pointerId: 2,
      pointerType: "touch",
      clientX: 700,
      clientY: 200,
    });
    firePointer(stage, "pointerup", {
      pointerId: 2,
      pointerType: "touch",
      clientX: 700,
      clientY: 200,
    });
    act(() => {
      vi.advanceTimersByTime(120);
    });
    firePointer(stage, "pointerdown", {
      pointerId: 3,
      pointerType: "touch",
      clientX: 705,
      clientY: 202,
    });
    firePointer(stage, "pointerup", {
      pointerId: 3,
      pointerType: "touch",
      clientX: 705,
      clientY: 202,
    });
    expect(opts.onSeekTo).toHaveBeenCalledWith(65);
    expect(getByTestId("feedback").textContent).toBe("+5s");

    // Switch to cue_step and left double-tap steps backward
    const cueOpts = makeOpts({ doubleTapAction: "cue_step" });
    rerender(createElement(Harness, { opts: cueOpts }));
    firePointer(stage, "pointerdown", {
      pointerId: 4,
      pointerType: "touch",
      clientX: 80,
      clientY: 200,
    });
    firePointer(stage, "pointerup", {
      pointerId: 4,
      pointerType: "touch",
      clientX: 80,
      clientY: 200,
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    firePointer(stage, "pointerdown", {
      pointerId: 5,
      pointerType: "touch",
      clientX: 82,
      clientY: 200,
    });
    firePointer(stage, "pointerup", {
      pointerId: 5,
      pointerType: "touch",
      clientX: 82,
      clientY: 200,
    });
    expect(cueOpts.onStepCue).toHaveBeenCalledWith(-1);
    expect(getByTestId("feedback").textContent).toBe("Prev cue");
  });

  it("activates long-press temp speed and restores on pointerUp", () => {
    const opts = makeOpts({ longPressSpeed: 2.0 });
    const { getByTestId, queryByTestId } = render(
      createElement(Harness, { opts }),
    );
    const stage = getByTestId("stage");
    mockStageRect(stage);

    firePointer(stage, "pointerdown", {
      pointerId: 10,
      pointerType: "touch",
      clientX: 400,
      clientY: 200,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(opts.onSetTempSpeed).toHaveBeenCalledWith(2.0);
    expect(getByTestId("feedback").textContent).toBe("2×");

    firePointer(stage, "pointerup", {
      pointerId: 10,
      pointerType: "touch",
      clientX: 400,
      clientY: 200,
    });
    expect(opts.onSetTempSpeed).toHaveBeenLastCalledWith(null);
    expect(queryByTestId("feedback")).toBeNull();
  });

  it("supports horizontal drag seek, left vertical brightness, and right vertical volume", () => {
    const opts = makeOpts({
      currentTime: 100,
      duration: 300,
      volume: 50,
      brightness: 1.0,
    });
    const { getByTestId } = render(createElement(Harness, { opts }));
    const stage = getByTestId("stage");
    mockStageRect(stage);

    // Horizontal swipe right seeks forward
    firePointer(stage, "pointerdown", {
      pointerId: 20,
      pointerType: "touch",
      clientX: 300,
      clientY: 200,
    });
    firePointer(stage, "pointermove", {
      pointerId: 20,
      pointerType: "touch",
      clientX: 460,
      clientY: 205,
    });
    firePointer(stage, "pointerup", {
      pointerId: 20,
      pointerType: "touch",
      clientX: 460,
      clientY: 205,
    });
    expect(opts.onSeekTo).toHaveBeenCalled();
    const seekArg = (opts.onSeekTo as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as number;
    expect(seekArg).toBeGreaterThan(100);

    // Left vertical swipe up increases brightness
    firePointer(stage, "pointerdown", {
      pointerId: 21,
      pointerType: "touch",
      clientX: 120,
      clientY: 240,
    });
    firePointer(stage, "pointermove", {
      pointerId: 21,
      pointerType: "touch",
      clientX: 122,
      clientY: 140,
    });
    firePointer(stage, "pointerup", {
      pointerId: 21,
      pointerType: "touch",
      clientX: 122,
      clientY: 140,
    });
    expect(opts.onSetBrightness).toHaveBeenCalled();
    const brightArg = (opts.onSetBrightness as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as number;
    expect(brightArg).toBeGreaterThan(1.0);

    // Right vertical swipe down decreases volume
    firePointer(stage, "pointerdown", {
      pointerId: 22,
      pointerType: "touch",
      clientX: 680,
      clientY: 120,
    });
    firePointer(stage, "pointermove", {
      pointerId: 22,
      pointerType: "touch",
      clientX: 682,
      clientY: 240,
    });
    firePointer(stage, "pointerup", {
      pointerId: 22,
      pointerType: "touch",
      clientX: 682,
      clientY: 240,
    });
    expect(opts.onSetVolume).toHaveBeenCalled();
    const volArg = (opts.onSetVolume as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as number;
    expect(volArg).toBeLessThan(50);
  });
});
