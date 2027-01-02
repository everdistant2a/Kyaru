import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type {
  AppServices,
  DictionaryLookupResponse,
  OverlayPixelRect,
} from "../services/types";
import {
  clampOverlayDictionaryOpacity,
  computeAnchoredPopupRect,
  focusOverlayPopupLevel,
  MAX_OVERLAY_POPUP_DEPTH,
  OverlayDictionaryStack,
  popTopOverlayPopup,
  pushOverlayPopup,
  type OverlayDictionaryStackProps,
  type OverlayPopupEntry,
} from "./OverlayDictionaryStack";

function makeEntry(
  overrides: Partial<OverlayPopupEntry> = {},
): OverlayPopupEntry {
  return {
    id: overrides.id ?? "popup-1",
    query: overrides.query ?? "食べる",
    sentence: overrides.sentence ?? "ご飯を食べる",
    anchorRect: overrides.anchorRect ?? { x: 200, y: 120, width: 80, height: 28 },
    lineId: overrides.lineId ?? "line-42",
    openedByHover: overrides.openedByHover ?? false,
  };
}

function makeLookupResponse(
  query: string,
  headword: string,
  reading: string,
  glosses: string[],
): DictionaryLookupResponse {
  return {
    query,
    matchedLength: headword.length,
    entries: [
      {
        headword,
        reading,
        tags: [],
        deinflectionTrace: [],
        pitchAccents: [],
        frequencies: [],
        definitions: [
          {
            dictionary: "JMdict",
            tags: ["v1"],
            glosses,
          },
        ],
      },
    ],
  };
}

function makeProps(
  overrides: Partial<OverlayDictionaryStackProps> = {},
): OverlayDictionaryStackProps {
  const services = overrides.services ?? createMockServices();
  return {
    services,
    entries: [makeEntry()],
    workUid: "work-vn-1",
    currentLineId: "line-current",
    dictionaryOpacity: 0.9,
    lookupKey: "shift",
    lookupKeyHeld: false,
    hoverLookup: false,
    hoverDelayMs: 180,
    viewportWidth: 1280,
    viewportHeight: 720,
    onPushChild: vi.fn(),
    onFocusLevel: vi.fn(),
    onPopTop: vi.fn(),
    onCloseAll: vi.fn(),
    onPointerOverPopupChange: vi.fn(),
    onLayoutChange: vi.fn(),
    ...overrides,
  };
}

function rectsOverlap(
  a: { left: number; top: number; width: number; height: number },
  b: { left: number; top: number; width: number; height: number },
): boolean {
  const overlapW =
    Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const overlapH =
    Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return overlapW > 0 && overlapH > 0;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("computeAnchoredPopupRect", () => {
  const margin = 12;
  const cases: Array<{
    name: string;
    anchor: OverlayPixelRect;
    vw: number;
    vh: number;
    expectedPlacement: "below" | "above" | "right" | "left";
  }> = [
    {
      name: "places below anchor when room below is plentiful",
      anchor: { x: 240, y: 120, width: 90, height: 32 },
      vw: 1280,
      vh: 720,
      expectedPlacement: "below",
    },
    {
      name: "flips above anchor when near bottom edge",
      anchor: { x: 240, y: 610, width: 120, height: 36 },
      vw: 1280,
      vh: 720,
      expectedPlacement: "above",
    },
    {
      name: "flips right when both above and below vertical space is tight",
      anchor: { x: 80, y: 120, width: 180, height: 180 },
      vw: 1280,
      vh: 420,
      expectedPlacement: "right",
    },
    {
      name: "flips left when vertical space is tight and anchor is near right edge",
      anchor: { x: 980, y: 120, width: 220, height: 180 },
      vw: 1280,
      vh: 420,
      expectedPlacement: "left",
    },
    {
      name: "clamps horizontally near left viewport edge without clipping",
      anchor: { x: 2, y: 100, width: 60, height: 28 },
      vw: 1280,
      vh: 720,
      expectedPlacement: "below",
    },
    {
      name: "clamps horizontally near right viewport edge without clipping",
      anchor: { x: 1210, y: 100, width: 64, height: 28 },
      vw: 1280,
      vh: 720,
      expectedPlacement: "below",
    },
    {
      name: "anchors nested child popup cleanly beside span inside parent popup near bottom-right",
      anchor: { x: 960, y: 560, width: 96, height: 22 },
      vw: 1280,
      vh: 720,
      expectedPlacement: "above",
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const rect = computeAnchoredPopupRect(c.anchor, c.vw, c.vh);
      expect(rect.placement).toBe(c.expectedPlacement);
      expect(rect.left).toBeGreaterThanOrEqual(margin);
      expect(rect.left + rect.width).toBeLessThanOrEqual(c.vw - margin);
      expect(rect.top).toBeGreaterThanOrEqual(margin);
      expect(rect.top + rect.maxHeight).toBeLessThanOrEqual(c.vh - margin);
      expect(
        rectsOverlap(
          {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.maxHeight,
          },
          {
            left: c.anchor.x,
            top: c.anchor.y,
            width: c.anchor.width,
            height: c.anchor.height,
          },
        ),
      ).toBe(false);
    });
  }

  it("stays clamped inside an impossibly small viewport while minimizing overlap", () => {
    const anchor: OverlayPixelRect = { x: 10, y: 10, width: 220, height: 180 };
    const rect = computeAnchoredPopupRect(anchor, 240, 200);
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.left + rect.width).toBeLessThanOrEqual(240);
    expect(rect.top + rect.maxHeight).toBeLessThanOrEqual(200);
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.maxHeight).toBeGreaterThan(0);
  });
});

describe("overlay popup stack transition helpers", () => {
  it("pushes children up to depth 5, caps at depth 5 by replacing leaf, and truncates when pushing from an earlier parent", () => {
    let stack: OverlayPopupEntry[] = [];
    stack = pushOverlayPopup(stack, -1, makeEntry({ id: "p0", query: "語0" }));
    expect(stack.map((e) => e.id)).toEqual(["p0"]);

    for (let i = 1; i < MAX_OVERLAY_POPUP_DEPTH; i += 1) {
      stack = pushOverlayPopup(
        stack,
        i - 1,
        makeEntry({ id: `p${i}`, query: `語${i}` }),
      );
    }
    expect(stack).toHaveLength(MAX_OVERLAY_POPUP_DEPTH);
    expect(stack.map((e) => e.id)).toEqual(["p0", "p1", "p2", "p3", "p4"]);

    // Pushing from the depth-5 leaf caps length at 5 by replacing the leaf
    const capped = pushOverlayPopup(
      stack,
      MAX_OVERLAY_POPUP_DEPTH - 1,
      makeEntry({ id: "p4-replaced", query: "語5" }),
    );
    expect(capped).toHaveLength(MAX_OVERLAY_POPUP_DEPTH);
    expect(capped.map((e) => e.id)).toEqual([
      "p0",
      "p1",
      "p2",
      "p3",
      "p4-replaced",
    ]);

    // Pushing from an earlier parent truncates descendants above parentIndex
    const branched = pushOverlayPopup(
      capped,
      1,
      makeEntry({ id: "p2-branch", query: "分岐" }),
    );
    expect(branched.map((e) => e.id)).toEqual(["p0", "p1", "p2-branch"]);

    // parentIndex < 0 replaces root
    const reset = pushOverlayPopup(
      branched,
      -1,
      makeEntry({ id: "root-new", query: "新根" }),
    );
    expect(reset.map((e) => e.id)).toEqual(["root-new"]);
  });

  it("pops only the top popup and focuses an earlier level by closing children above it", () => {
    const stack = [
      makeEntry({ id: "p0" }),
      makeEntry({ id: "p1" }),
      makeEntry({ id: "p2" }),
    ];
    expect(popTopOverlayPopup(stack).map((e) => e.id)).toEqual(["p0", "p1"]);
    expect(popTopOverlayPopup([])).toEqual([]);
    expect(focusOverlayPopupLevel(stack, 0).map((e) => e.id)).toEqual(["p0"]);
    expect(focusOverlayPopupLevel(stack, 1).map((e) => e.id)).toEqual([
      "p0",
      "p1",
    ]);
  });
});

describe("clampOverlayDictionaryOpacity", () => {
  const cases = [
    { name: "clamps values below 10% up to 0.1", input: 0.02, expected: 0.1 },
    { name: "preserves in-range opacity", input: 0.65, expected: 0.65 },
    { name: "clamps values above 100% down to 1", input: 1.4, expected: 1 },
    { name: "defaults non-finite opacity to 0.96", input: Number.NaN, expected: 0.96 },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(clampOverlayDictionaryOpacity(c.input)).toBeCloseTo(c.expected, 5);
    });
  }
});

describe("OverlayDictionaryStack", () => {
  it("renders every open popup with data-overlay-hit='popup', cascading z-index, clamped opacity, and fires onLayoutChange including ResizeObserver", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      makeLookupResponse("食べる", "食べる", "たべる", ["to eat"]),
    );

    const resizeCallbacks: Array<() => void> = [];
    const observedNodes: Element[] = [];
    class FakeResizeObserver {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe(el: Element) {
        observedNodes.push(el);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const onLayoutChange = vi.fn();
    const entries = [
      makeEntry({
        id: "p0",
        query: "食べる",
        anchorRect: { x: 180, y: 120, width: 80, height: 28 },
      }),
      makeEntry({
        id: "p1",
        query: "食事",
        anchorRect: { x: 260, y: 240, width: 64, height: 22 },
      }),
    ];

    const { container } = render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries,
          dictionaryOpacity: 0.04, // clamps to 0.1
          onLayoutChange,
        })}
      />,
    );

    await screen.findAllByText("to eat");

    const popups = Array.from(
      container.querySelectorAll<HTMLElement>('[data-overlay-hit="popup"]'),
    );
    expect(popups).toHaveLength(2);
    expect(popups[0].getAttribute("data-overlay-popup")).toBe("true");
    expect(popups[0].getAttribute("data-overlay-popup-depth")).toBe("0");
    expect(popups[0].style.zIndex).toBe("40");
    expect(popups[0].style.opacity).toBe("0.1");
    expect(popups[0].style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.1");

    expect(popups[1].getAttribute("data-overlay-popup")).toBe("true");
    expect(popups[1].getAttribute("data-overlay-popup-depth")).toBe("1");
    expect(popups[1].style.zIndex).toBe("41");
    expect(popups[1].style.opacity).toBe("0.1");

    expect(observedNodes).toEqual(popups);
    const countBeforeResize = onLayoutChange.mock.calls.length;
    expect(countBeforeResize).toBeGreaterThanOrEqual(1);

    act(() => {
      resizeCallbacks[0]?.();
    });
    expect(onLayoutChange.mock.calls.length).toBeGreaterThan(countBeforeResize);
  });

  it("unwinds one popup level per Esc keypress and closes child popups when clicking inside an earlier popup without leaking clicks", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      makeLookupResponse("語", "語", "ご", ["word"]),
    );

    const outerClickSpy = vi.fn();
    function Harness() {
      const [stack, setStack] = useState<OverlayPopupEntry[]>([
        makeEntry({ id: "p0", query: "語0" }),
        makeEntry({ id: "p1", query: "語1" }),
        makeEntry({ id: "p2", query: "語2" }),
      ]);
      return (
        <div onClick={outerClickSpy}>
          <OverlayDictionaryStack
            {...makeProps({
              services,
              entries: stack,
              onPushChild: (parentIdx, child) =>
                setStack((prev) => pushOverlayPopup(prev, parentIdx, child)),
              onFocusLevel: (idx) =>
                setStack((prev) => focusOverlayPopupLevel(prev, idx)),
              onPopTop: () => setStack((prev) => popTopOverlayPopup(prev)),
              onCloseAll: () => setStack([]),
            })}
          />
        </div>
      );
    }

    const { container } = render(<Harness />);
    await screen.findAllByText("word");
    expect(container.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(3);

    // First Esc pops only depth 2 -> leaves 2 popups
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(2);

    // Clicking inside popup 0 focuses level 0 (closing popup 1) and stops propagation
    const rootPopup = container.querySelector(
      '[data-overlay-popup-depth="0"]',
    ) as HTMLElement;
    fireEvent.click(rootPopup);
    expect(container.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(1);
    expect(outerClickSpy).not.toHaveBeenCalled();

    // Final Esc closes root popup
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelectorAll('[data-overlay-popup="true"]')).toHaveLength(0);
  });

  it("tracks pointer hover across multiple popups and resets on leave or unmount", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      makeLookupResponse("語", "語", "ご", ["word"]),
    );

    const onPointerOverPopupChange = vi.fn();
    const entries = [
      makeEntry({ id: "p0", query: "語0" }),
      makeEntry({ id: "p1", query: "語1" }),
    ];

    const { container, rerender } = render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries,
          onPointerOverPopupChange,
        })}
      />,
    );

    await screen.findAllByText("word");

    const p0 = container.querySelector('[data-overlay-popup-depth="0"]') as HTMLElement;
    const p1 = container.querySelector('[data-overlay-popup-depth="1"]') as HTMLElement;

    fireEvent.mouseEnter(p0);
    expect(onPointerOverPopupChange).toHaveBeenLastCalledWith(true);

    // Moving from p0 into p1 keeps pointer-over true
    fireEvent.mouseEnter(p1);
    fireEvent.mouseLeave(p0);
    expect(onPointerOverPopupChange).toHaveBeenCalledTimes(1);

    // Closing p1 while hovered clears hover back to false
    rerender(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries: [entries[0]],
          onPointerOverPopupChange,
        })}
      />,
    );
    expect(onPointerOverPopupChange).toHaveBeenLastCalledWith(false);
  });

  it("invokes services.minePlayLine with active lineId, headword, reading, audio, and screenshot on one-click Mine", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      makeLookupResponse("食べる", "食べる", "たべる", ["to eat"]),
    );
    const mineSpy = vi.spyOn(services, "minePlayLine").mockResolvedValue({
      lineId: "line-99",
      workUid: "work-vn-1",
      sentence: "ご飯を食べる",
      expression: "食べる",
      reading: "たべる",
      hasAudio: true,
      audioDurationMs: 2400,
      hasScreenshot: true,
      telemetryRecorded: true,
      minedAtMs: Date.now(),
    });

    render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries: [makeEntry({ id: "p0", query: "食べる", lineId: "line-99" })],
          currentLineId: "line-fallback",
        })}
      />,
    );

    const mineButton = await screen.findByRole("button", { name: /^Mine$/i });
    fireEvent.click(mineButton);

    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith({
        lineId: "line-99",
        expression: "食べる",
        reading: "たべる",
        includeAudio: true,
        includeScreenshot: true,
      });
    });
  });

  it("records LookupEvent telemetry with workUid, source='kyaru:play_overlay', and dwellMs when popup closes", async () => {
    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      makeLookupResponse("食べる", "食べる", "たべる", ["to eat"]),
    );
    const lookupEventSpy = vi
      .spyOn(services, "ingestLookupEvent")
      .mockResolvedValue(await services.getLiveStats());

    const { unmount } = render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          workUid: "work-play-77",
          entries: [
            makeEntry({
              id: "p0",
              query: "食べる",
              sentence: "今日はご飯を食べる。",
            }),
          ],
        })}
      />,
    );

    await screen.findByText("to eat");

    nowMs += 1350;
    unmount();

    expect(lookupEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        workUid: "work-play-77",
        source: "kyaru:play_overlay",
        headword: "食べる",
        reading: "たべる",
        contextSentence: "今日はご飯を食べる。",
        dwellMs: 1350,
      }),
    );
  });

  it("opens nested child popup via Shift+click on Japanese text inside a definition without truncating via parent click, and caps nesting at depth 5", async () => {
    const services: AppServices = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockImplementation(async (req) => {
      if (req.text.startsWith("食事")) {
        return makeLookupResponse("食事", "食事", "しょくじ", ["meal; 料理を食べること"]);
      }
      if (req.text === "旧子") {
        return makeLookupResponse("旧子", "旧子", "きゅうこ", ["previous child"]);
      }
      return makeLookupResponse(req.text, "食べる", "たべる", ["食事をとること"]);
    });

    const onFocusLevel = vi.fn();
    const onPushChild = vi.fn();

    render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries: [
            makeEntry({ id: "p0", query: "食べる", lineId: "line-7" }),
            makeEntry({ id: "p1", query: "旧子", lineId: "line-7" }),
          ],
          lookupKey: "shift",
          lookupKeyHeld: true,
          onFocusLevel,
          onPushChild,
        })}
      />,
    );

    const glossItem = await screen.findByText("食事をとること");
    fireEvent.click(glossItem, { shiftKey: true, clientX: 250, clientY: 220 });

    await waitFor(() => {
      expect(onPushChild).toHaveBeenCalledWith(
        0,
        expect.objectContaining({
          query: expect.stringContaining("食事"),
          lineId: "line-7",
          openedByHover: false,
        }),
      );
    });
    // Bubbling click from the nested lookup must NOT immediately collapse via onFocusLevel(0)
    expect(onFocusLevel).not.toHaveBeenCalled();

    // At depth 5 (index 4), nested lookup must not push a 6th popup
    cleanup();
    const onPushAtCap = vi.fn();
    render(
      <OverlayDictionaryStack
        {...makeProps({
          services,
          entries: [
            makeEntry({ id: "p0", query: "語0" }),
            makeEntry({ id: "p1", query: "語1" }),
            makeEntry({ id: "p2", query: "語2" }),
            makeEntry({ id: "p3", query: "語3" }),
            makeEntry({ id: "p4", query: "食べる" }),
          ],
          lookupKey: "shift",
          lookupKeyHeld: true,
          onPushChild: onPushAtCap,
        })}
      />,
    );

    const depth5Popup = document.querySelector(
      '[data-overlay-popup-depth="4"]',
    ) as HTMLElement;
    const depth5Gloss = await waitFor(() => {
      const el = Array.from(depth5Popup.querySelectorAll("li")).find((li) =>
        li.textContent?.includes("食事をとること"),
      );
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(depth5Gloss, { shiftKey: true, clientX: 300, clientY: 300 });
    expect(onPushAtCap).not.toHaveBeenCalled();
  });
});
