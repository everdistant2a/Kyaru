import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CardLook, NormalizedRect, ShowCardMode } from "../services/types";
import {
  addRadialSlot,
  DEFAULT_HOOKED_RADIAL_SLOTS,
  DEFAULT_OCR_RADIAL_SLOTS,
  getRadialSlotMeta,
  matchRadialShortcut,
  MAX_RADIAL_SLOTS,
  removeRadialSlot,
  reorderRadialSlots,
  resolveEffectiveRadialSlots,
  resolveStickSlotIndex,
  stepRadialSlotIndex,
  type RadialMenuConfig,
  type RadialSlotId,
} from "./radialConfig";
import {
  RadialMenu,
  type HookThreadOption,
  type RadialMenuHandle,
  type RadialMenuProps,
} from "./RadialMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeRadialProps(
  overrides: Partial<RadialMenuProps> = {},
): RadialMenuProps {
  return {
    open: true,
    sourceMode: "ocr",
    family: "xbox",
    onSelectAction: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe("radialConfig pure helpers", () => {
  it("resolves default OCR vs Hooked 8-slot sets and swaps auto_ocr <-> text_hooker automatically", () => {
    expect(resolveEffectiveRadialSlots(undefined, false)).toEqual(
      DEFAULT_OCR_RADIAL_SLOTS,
    );
    expect(resolveEffectiveRadialSlots(undefined, true)).toEqual(
      DEFAULT_HOOKED_RADIAL_SLOTS,
    );
    expect(DEFAULT_OCR_RADIAL_SLOTS).toHaveLength(8);
    expect(DEFAULT_HOOKED_RADIAL_SLOTS).toHaveLength(8);

    // Custom OCR config containing auto_ocr automatically maps auto_ocr -> text_hooker on hooked games.
    const customOcr: RadialSlotId[] = ["scan", "auto_ocr", "mine_latest"];
    expect(resolveEffectiveRadialSlots(customOcr, true)).toEqual([
      "scan",
      "text_hooker",
      "mine_latest",
    ]);

    // Vice versa: hooked list containing text_hooker maps back to auto_ocr on OCR sources.
    expect(
      resolveEffectiveRadialSlots(["scan", "text_hooker", "settings"], false),
    ).toEqual(["scan", "auto_ocr", "settings"]);

    // Explicit customization containing both preserves both without creating duplicates.
    const both: RadialSlotId[] = ["scan", "auto_ocr", "text_hooker", "settings"];
    expect(resolveEffectiveRadialSlots(both, true)).toEqual(both);
    expect(resolveEffectiveRadialSlots(both, false)).toEqual(both);
  });

  it("enforces max 8 slots, prevents duplicates, keeps at least 1 slot, and reorders immutably", () => {
    const start: RadialSlotId[] = ["scan", "read_along", "mine_latest"];
    const added = addRadialSlot(start, "pause_game");
    expect(added).toEqual(["scan", "read_along", "mine_latest", "pause_game"]);
    expect(start).toEqual(["scan", "read_along", "mine_latest"]);

    // Duplicate prevention
    expect(addRadialSlot(added, "scan")).toEqual(added);

    // Max 8 cap
    const full = [...DEFAULT_OCR_RADIAL_SLOTS];
    expect(full).toHaveLength(MAX_RADIAL_SLOTS);
    expect(addRadialSlot(full, "text_hooker")).toEqual(full);

    // Remove down to 1, then refuse to empty
    const removed = removeRadialSlot(added, 1);
    expect(removed).toEqual(["scan", "mine_latest", "pause_game"]);
    const single: RadialSlotId[] = ["scan"];
    expect(removeRadialSlot(single, 0)).toEqual(["scan"]);

    // Reorder without mutating original
    const reordered = reorderRadialSlots(added, 3, 0);
    expect(reordered).toEqual([
      "pause_game",
      "scan",
      "read_along",
      "mine_latest",
    ]);
    expect(added).toEqual(["scan", "read_along", "mine_latest", "pause_game"]);
  });

  it("resolves stick aiming clockwise from 12 o'clock and respects deadzone", () => {
    const cases: Array<{
      name: string;
      x: number;
      y: number;
      slots: number;
      expected: number | null;
    }> = [
      { name: "inside deadzone", x: 0.1, y: -0.1, slots: 8, expected: null },
      { name: "12 o'clock (top)", x: 0, y: -1, slots: 8, expected: 0 },
      { name: "1:30 (top-right)", x: 0.75, y: -0.75, slots: 8, expected: 1 },
      { name: "3 o'clock (right)", x: 1, y: 0, slots: 8, expected: 2 },
      { name: "4:30 (bottom-right)", x: 0.75, y: 0.75, slots: 8, expected: 3 },
      { name: "6 o'clock (bottom)", x: 0, y: 1, slots: 8, expected: 4 },
      { name: "7:30 (bottom-left)", x: -0.75, y: 0.75, slots: 8, expected: 5 },
      { name: "9 o'clock (left)", x: -1, y: 0, slots: 8, expected: 6 },
      { name: "10:30 (top-left)", x: -0.75, y: -0.75, slots: 8, expected: 7 },
      { name: "4-slot west", x: -0.9, y: 0.05, slots: 4, expected: 3 },
      { name: "single slot", x: 0.5, y: 0.5, slots: 1, expected: 0 },
    ];

    for (const c of cases) {
      expect(resolveStickSlotIndex(c.x, c.y, c.slots, 0.22), c.name).toBe(
        c.expected,
      );
    }
  });

  it("steps radial slot indices with wrap-around in both directions", () => {
    expect(stepRadialSlotIndex(0, 1, 8)).toBe(1);
    expect(stepRadialSlotIndex(7, 1, 8)).toBe(0);
    expect(stepRadialSlotIndex(0, -1, 8)).toBe(7);
    expect(stepRadialSlotIndex(null, 1, 8)).toBe(0);
    expect(stepRadialSlotIndex(null, -1, 8)).toBe(7);
  });

  it("matches shared keyboard and gamepad shortcuts across combos and aliases", () => {
    const config: RadialMenuConfig = {
      slots: [...DEFAULT_OCR_RADIAL_SLOTS],
      baseColor: "#18181b",
      accentColor: "#facc15",
      opacity: 0.9,
      shortcuts: {
        scan: "Ctrl+Shift+S",
        mine_latest: "LB+X",
        pause_game: "R5",
      },
    };

    expect(
      matchRadialShortcut(
        { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true },
        config,
      ),
    ).toBe("scan");
    expect(matchRadialShortcut("Shift+Ctrl+s", config)).toBe("scan");
    expect(matchRadialShortcut(["x", "lb"], config)).toBe("mine_latest");
    expect(matchRadialShortcut("L1+Square", config)).toBe("mine_latest");
    expect(matchRadialShortcut({ buttons: ["r5"] }, config)).toBe("pause_game");
    expect(matchRadialShortcut("Alt+Z", config)).toBeNull();

    // Default shortcut fallback when opted in
    expect(
      matchRadialShortcut(
        { key: "m", shiftKey: true },
        { shortcuts: {} },
        { useDefaults: true },
      ),
    ).toBe("mine_latest");
    expect(getRadialSlotMeta("mine_latest").defaultShortcut).toBe("Shift+M");
  });
});

describe("RadialMenu component", () => {
  it("renders OCR vs Hooked slots, applies custom colors/opacity, family glyphs, shortcut badges, and hit-mask attributes", () => {
    const { rerender } = render(
      <RadialMenu
        {...makeRadialProps({
          sourceMode: "ocr",
          family: "playstation",
          autoOcrEnabled: true,
          lookupPaused: true,
          config: {
            slots: [...DEFAULT_OCR_RADIAL_SLOTS],
            baseColor: "#102030",
            accentColor: "#22c55e",
            opacity: 0.78,
            shortcuts: { scan: "Shift+F10", mine_latest: "LB+X" },
          },
        })}
      />,
    );

    const root = screen.getByRole("region", { name: "Kyaru Radial Menu" });
    expect(root.getAttribute("data-overlay-hit")).toBe("radial-menu");
    expect(root.style.getPropertyValue("--radial-base-color")).toBe("#102030");
    expect(root.style.getPropertyValue("--radial-accent-color")).toBe("#22c55e");
    expect(root.style.getPropertyValue("--radial-opacity")).toBe("0.78");

    // OCR mode renders auto_ocr, not text_hooker
    expect(root.querySelector('[data-radial-slot="auto_ocr"]')).toBeTruthy();
    expect(root.querySelector('[data-radial-slot="text_hooker"]')).toBeNull();

    // Custom wedge styling applied to SVG paths
    const selectedWedge = root.querySelector('[data-radial-wedge="scan"]');
    const normalWedge = root.querySelector('[data-radial-wedge="read_along"]');
    expect(selectedWedge?.getAttribute("fill")).toBe("#22c55e");
    expect(selectedWedge?.getAttribute("fill-opacity")).toBe("0.78");
    expect(normalWedge?.getAttribute("fill")).toBe("#102030");

    // Shortcut & state badges rendered
    expect(
      root.querySelector('[data-radial-shortcut="scan"]')?.textContent,
    ).toBe("Shift+F10");
    expect(
      root.querySelector('[data-radial-state-badge="auto_ocr"]')?.textContent,
    ).toBe("ON");
    expect(
      root.querySelector('[data-radial-state-badge="pause_game"]')?.textContent,
    ).toBe("PAUSED");

    // PlayStation glyphs shown in footer legend
    expect(root.querySelector('[data-glyph="confirm"]')?.textContent).toBe("✕");
    expect(root.querySelector('[data-glyph="cancel"]')?.textContent).toBe("○");

    // Switch to hooked game + Xbox family -> auto_ocr becomes text_hooker, glyphs become A / B
    rerender(
      <RadialMenu
        {...makeRadialProps({
          sourceMode: "hook",
          family: "xbox",
        })}
      />,
    );
    expect(root.querySelector('[data-radial-slot="text_hooker"]')).toBeTruthy();
    expect(root.querySelector('[data-radial-slot="auto_ocr"]')).toBeNull();
    expect(root.querySelector('[data-glyph="confirm"]')?.textContent).toBe("A");
    expect(root.querySelector('[data-glyph="cancel"]')?.textContent).toBe("B");
  });

  it("supports left-stick aiming, D-pad stepping, A confirm, B close, and mouse click", () => {
    const onSelectAction = vi.fn();
    const onClose = vi.fn();
    const ref = createRef<RadialMenuHandle>();

    render(
      <RadialMenu
        ref={ref}
        {...makeRadialProps({
          sourceMode: "ocr",
          onSelectAction,
          onClose,
        })}
      />,
    );

    const root = screen.getByRole("region", { name: "Kyaru Radial Menu" });

    // Point left stick to 3 o'clock (slot index 2 -> auto_ocr) and press A
    act(() => {
      ref.current?.handleGamepadEvent({
        kind: "stick_move",
        leftStick: { x: 0.95, y: 0 },
      });
    });
    expect(
      root.querySelector('[data-radial-slot="auto_ocr"]')?.getAttribute("data-selected"),
    ).toBe("true");
    expect(
      root.querySelector('[data-radial-hub-title="true"]')?.textContent,
    ).toBe("Auto OCR");

    act(() => {
      ref.current?.handleButtonDown("a");
    });
    expect(onSelectAction).toHaveBeenLastCalledWith({
      slotId: "auto_ocr",
      slotIndex: 2,
    });

    // D-pad step forward twice (index 2 -> 3 -> 4 = mine_latest) and confirm
    act(() => {
      ref.current?.handleButtonDown("dpad_right");
      ref.current?.handleButtonDown("dpad_right");
    });
    act(() => {
      ref.current?.handleButtonDown("a");
    });
    expect(onSelectAction).toHaveBeenLastCalledWith({
      slotId: "mine_latest",
      slotIndex: 4,
    });

    // Mouse click directly activates a slot
    const settingsBtn = root.querySelector(
      '[data-radial-slot="settings"]',
    ) as HTMLElement;
    fireEvent.click(settingsBtn);
    expect(onSelectAction).toHaveBeenLastCalledWith({
      slotId: "settings",
      slotIndex: 7,
    });

    // B closes the radial wheel
    act(() => {
      ref.current?.handleButtonDown("b");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("navigates the in-overlay Text Hooker submenu (threads, visibility, look, auto-align) with controller and returns on B", () => {
    const onSelectAction = vi.fn();
    const onClose = vi.fn();
    const onSelectHookThread = vi.fn();
    const onChangeShowCard = vi.fn();
    const onChangeCardLook = vi.fn();
    const onChangeAutoAlign = vi.fn();
    const ref = createRef<RadialMenuHandle>();

    const threads: HookThreadOption[] = [
      { id: "t-1", label: "Textractor #1", sample: "おはよう", active: true },
      { id: "t-2", label: "Textractor #2", sample: "こんにちは", active: false },
    ];

    let showCard: ShowCardMode = "always";
    let cardLook: CardLook = "theme";
    let autoAlign = true;

    const buildProps = (): RadialMenuProps =>
      makeRadialProps({
        sourceMode: "hook",
        family: "steam_deck",
        onSelectAction,
        onClose,
        hookThreads: threads,
        onSelectHookThread,
        showCard,
        onChangeShowCard: (next) => {
          showCard = next;
          onChangeShowCard(next);
        },
        cardLook,
        onChangeCardLook: (next) => {
          cardLook = next;
          onChangeCardLook(next);
        },
        autoAlign,
        onChangeAutoAlign: (next) => {
          autoAlign = next;
          onChangeAutoAlign(next);
        },
      });

    const { rerender } = render(<RadialMenu ref={ref} {...buildProps()} />);

    // Select Text Hooker slot (index 2 on hooked games) -> enters Text Hooker submenu
    act(() => {
      ref.current?.handleStickMove({ x: 1, y: 0 });
    });
    act(() => {
      ref.current?.handleButtonDown("a");
    });

    expect(
      screen.getByRole("region", { name: "Text Hooker Submenu" }),
    ).toBeTruthy();

    // Row 0 is t-1; move down to row 1 (t-2) and press A to switch thread
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
    });
    act(() => {
      ref.current?.handleButtonDown("a");
    });
    expect(onSelectHookThread).toHaveBeenCalledWith("t-2");

    // Move down to Card Visibility (row 2) and press D-pad right -> while_holding_lookup
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
    });
    act(() => {
      ref.current?.handleButtonDown("dpad_right");
    });
    expect(onChangeShowCard).toHaveBeenLastCalledWith("while_holding_lookup");
    rerender(<RadialMenu ref={ref} {...buildProps()} />);

    // Press D-pad right again -> never
    act(() => {
      ref.current?.handleButtonDown("dpad_right");
    });
    expect(onChangeShowCard).toHaveBeenLastCalledWith("never");
    rerender(<RadialMenu ref={ref} {...buildProps()} />);

    // Move down to Card Look (row 3) and cycle theme -> light -> dark
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
    });
    act(() => {
      ref.current?.handleButtonDown("dpad_right");
    });
    expect(onChangeCardLook).toHaveBeenLastCalledWith("light");
    rerender(<RadialMenu ref={ref} {...buildProps()} />);

    act(() => {
      ref.current?.handleButtonDown("dpad_right");
    });
    expect(onChangeCardLook).toHaveBeenLastCalledWith("dark");
    rerender(<RadialMenu ref={ref} {...buildProps()} />);

    // Move down to Auto-Align (row 4) and toggle true -> false
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
    });
    act(() => {
      ref.current?.handleButtonDown("a");
    });
    expect(onChangeAutoAlign).toHaveBeenLastCalledWith(false);

    // Press B -> returns to radial wheel (does NOT close the whole menu yet)
    act(() => {
      ref.current?.handleButtonDown("b");
    });
    expect(screen.queryByRole("region", { name: "Text Hooker Submenu" })).toBeNull();
    expect(
      screen.getByRole("region", { name: "Kyaru Radial Menu" }).getAttribute(
        "data-radial-view",
      ),
    ).toBe("wheel");
    expect(onClose).not.toHaveBeenCalled();

    // Pressing B again on wheel closes the menu
    act(() => {
      ref.current?.handleButtonDown("b");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports Move / Resize Card Mode with sticks and LB+D-pad, saving on A and reverting on B", () => {
    const onPreviewCardRectNorm = vi.fn();
    const onCommitCardRectNorm = vi.fn();
    const onCancelCardRectNorm = vi.fn();
    const ref = createRef<RadialMenuHandle>();

    const initialRect: NormalizedRect = {
      x: 0.2,
      y: 0.6,
      width: 0.5,
      height: 0.2,
    };

    render(
      <RadialMenu
        ref={ref}
        {...makeRadialProps({
          sourceMode: "hook",
          initialView: "text_hooker",
          cardRectNorm: initialRect,
          onPreviewCardRectNorm,
          onCommitCardRectNorm,
          onCancelCardRectNorm,
        })}
      />,
    );

    // With 0 threads, rows are: [show_card(0), card_look(1), auto_align(2), move_resize(3)]
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
      ref.current?.handleButtonDown("dpad_down");
      ref.current?.handleButtonDown("dpad_down");
    });
    act(() => {
      ref.current?.handleButtonDown("a");
    });

    const hud = screen.getByRole("region", {
      name: "Move and Resize Hook Card",
    });
    expect(hud.getAttribute("data-overlay-hit")).toBe("radial-menu");

    // Left stick moves right (+x), right stick widens (+width) and shortens (-height)
    act(() => {
      ref.current?.handleStickMove({ x: 1, y: 0 }, { x: 1, y: -1 });
    });
    const afterStick = onPreviewCardRectNorm.mock.calls.at(-1)?.[0] as NormalizedRect;
    expect(afterStick.x).toBeGreaterThan(initialRect.x);
    expect(afterStick.width).toBeGreaterThan(initialRect.width);
    expect(afterStick.height).toBeLessThan(initialRect.height);

    // D-pad moves down (+y), LB + D-pad down increases height (+height)
    act(() => {
      ref.current?.handleButtonDown("dpad_down");
    });
    const afterDpadMove = onPreviewCardRectNorm.mock.calls.at(-1)?.[0] as NormalizedRect;
    expect(afterDpadMove.y).toBeGreaterThan(afterStick.y);

    act(() => {
      ref.current?.handleButtonDown("dpad_down", ["lb"]);
    });
    const afterDpadResize = onPreviewCardRectNorm.mock.calls.at(-1)?.[0] as NormalizedRect;
    expect(afterDpadResize.height).toBeGreaterThan(afterDpadMove.height);

    // Readout reflects live percentages
    const readout = hud.querySelector('[data-card-rect-readout="true"]')?.textContent ?? "";
    expect(readout).toContain(`X ${Math.round(afterDpadResize.x * 100)}%`);
    expect(readout).toContain(`W ${Math.round(afterDpadResize.width * 100)}%`);

    // Confirm with A -> commits live rect and returns to Text Hooker submenu
    act(() => {
      ref.current?.handleButtonDown("a");
    });
    expect(onCommitCardRectNorm).toHaveBeenCalledWith(afterDpadResize);
    expect(
      screen.getByRole("region", { name: "Text Hooker Submenu" }),
    ).toBeTruthy();

    // Re-enter Move/Resize, nudge, and cancel with B -> restores original rect
    act(() => {
      ref.current?.handleButtonDown("a");
    });
    act(() => {
      ref.current?.handleButtonDown("dpad_left");
    });
    act(() => {
      ref.current?.handleButtonDown("b");
    });
    expect(onCancelCardRectNorm).toHaveBeenCalledWith(initialRect);
    expect(onPreviewCardRectNorm).toHaveBeenLastCalledWith(initialRect);
    expect(
      screen.getByRole("region", { name: "Text Hooker Submenu" }),
    ).toBeTruthy();
  });

  it("activates a focused Text Hooker submenu row exactly once on Enter or Space without bubbling to window", () => {
    const onChangeShowCard = vi.fn();
    const onChangeAutoAlign = vi.fn();

    render(
      <RadialMenu
        {...makeRadialProps({
          sourceMode: "hook",
          initialView: "text_hooker",
          showCard: "always",
          autoAlign: true,
          onChangeShowCard,
          onChangeAutoAlign,
        })}
      />,
    );

    const submenu = screen.getByRole("region", { name: "Text Hooker Submenu" });
    const showCardRow = submenu.querySelector(
      '[data-submenu-row="show_card"]',
    ) as HTMLElement;
    const autoAlignRow = submenu.querySelector(
      '[data-submenu-row="auto_align"]',
    ) as HTMLElement;

    showCardRow.focus();
    fireEvent.keyDown(showCardRow, { key: "Enter" });
    expect(onChangeShowCard).toHaveBeenCalledTimes(1);
    expect(onChangeShowCard).toHaveBeenCalledWith("while_holding_lookup");

    autoAlignRow.focus();
    fireEvent.keyDown(autoAlignRow, { key: " " });
    expect(onChangeAutoAlign).toHaveBeenCalledTimes(1);
    expect(onChangeAutoAlign).toHaveBeenCalledWith(false);
  });

  it("supports pause_game, pause_and_scan, and pause_and_read_along slots, shortcuts, badges, and dispatch", () => {
    const onSelectAction = vi.fn();
    const customSlots: RadialSlotId[] = [
      "pause_game",
      "pause_and_scan",
      "pause_and_read_along",
      "settings",
    ];
    const config: RadialMenuConfig = {
      slots: customSlots,
      baseColor: "#18181b",
      accentColor: "#facc15",
      opacity: 0.9,
      shortcuts: {
        pause_and_scan: "LB+Y",
      },
    };

    expect(
      matchRadialShortcut({ key: "P", shiftKey: true }, config, {
        useDefaults: true,
      }),
    ).toBe("pause_game");
    expect(matchRadialShortcut(["y", "lb"], config)).toBe("pause_and_scan");
    expect(
      matchRadialShortcut({ key: "F12", shiftKey: true }, config, {
        useDefaults: true,
      }),
    ).toBe("pause_and_read_along");

    render(
      <RadialMenu
        {...makeRadialProps({
          config,
          lookupPaused: true,
          readAlongActive: false,
          onSelectAction,
        })}
      />,
    );

    const root = screen.getByRole("region", { name: "Kyaru Radial Menu" });
    expect(
      root.querySelector('[data-radial-state-badge="pause_game"]')?.textContent,
    ).toBe("PAUSED");
    expect(
      root.querySelector('[data-radial-state-badge="pause_and_scan"]')
        ?.textContent,
    ).toBe("PAUSED");
    expect(
      root.querySelector('[data-radial-state-badge="pause_and_read_along"]')
        ?.textContent,
    ).toBe("PAUSED");
    expect(
      root.querySelector('[data-radial-shortcut="pause_and_scan"]')
        ?.textContent,
    ).toBe("LB+Y");

    fireEvent.click(
      root.querySelector('[data-radial-slot="pause_and_scan"]') as HTMLElement,
    );
    expect(onSelectAction).toHaveBeenLastCalledWith({
      slotId: "pause_and_scan",
      slotIndex: 1,
    });

    fireEvent.click(
      root.querySelector(
        '[data-radial-slot="pause_and_read_along"]',
      ) as HTMLElement,
    );
    expect(onSelectAction).toHaveBeenLastCalledWith({
      slotId: "pause_and_read_along",
      slotIndex: 2,
    });
  });
});
