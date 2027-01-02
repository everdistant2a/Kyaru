import { describe, expect, it } from "vitest";
import {
  formatGamepadButton,
  formatGamepadChord,
  getGamepadGlyphs,
  type GamepadFamily,
} from "./gamepadGlyphs";
import {
  buildLookupQueryFromCursor,
  createInitialWordNavState,
  createWordNav,
  findNearestUnitAtPoint,
  getActiveUnit,
  moveFreeCursor,
  stepDirection,
  stepLine,
  stepUnit,
  toggleStepMode,
  type NavLine,
} from "./wordNav";

function makeHorizontalLines(): NavLine[] {
  return [
    {
      id: "line-0",
      text: "「製紙工場」を見学した。",
      rect: { x: 100, y: 120, width: 480, height: 32 },
      vertical: false,
      source: "hook",
    },
    {
      id: "line-1",
      text: "図書館で羊皮紙を調べる。",
      rect: { x: 100, y: 170, width: 480, height: 32 },
      vertical: false,
      source: "hook",
    },
  ];
}

function makeVerticalLines(): NavLine[] {
  // Deliberately passed left-to-right to verify vertical-rl reading order puts rightmost column first.
  return [
    {
      id: "col-left",
      text: "羊皮紙を読む。",
      rect: { x: 300, y: 80, width: 36, height: 280 },
      vertical: true,
      source: "ocr",
      boxIndex: 1,
    },
    {
      id: "col-right",
      text: "図書館に行く。",
      rect: { x: 380, y: 80, width: 36, height: 280 },
      vertical: true,
      source: "ocr",
      boxIndex: 0,
    },
  ];
}

describe("wordNav (Read-Along Word & Character Stepping)", () => {
  it("steps forward and backward through horizontal Japanese words across punctuation and line boundaries", () => {
    const nav = createWordNav(makeHorizontalLines());
    let state = createInitialWordNavState(nav, "word");

    expect(state.lineIndex).toBe(0);
    // Opening quote 「 is skipped so first word starts at 製紙 (offset 1)
    const first = getActiveUnit(nav, state);
    expect(first?.charStart).toBe(1);
    expect(first?.text).toContain("製紙");

    // Step across all units in line 0 until we cross into line 1
    const visitedLine0: string[] = [first!.text];
    for (let i = 0; i < 12 && state.lineIndex === 0; i += 1) {
      state = stepUnit(nav, state, 1);
      if (state.lineIndex === 0) {
        visitedLine0.push(getActiveUnit(nav, state)!.text);
      }
    }

    expect(state.lineIndex).toBe(1);
    expect(visitedLine0.join("")).not.toContain("「");
    expect(visitedLine0.join("")).not.toContain("。");
    expect(getActiveUnit(nav, state)?.text).toContain("図書館");

    // Stepping backward crosses cleanly back to the last word of line 0
    const back = stepUnit(nav, state, -1);
    expect(back.lineIndex).toBe(0);
    expect(getActiveUnit(nav, back)?.text).toBe(
      visitedLine0[visitedLine0.length - 1],
    );
  });

  it("moves up and down between horizontal lines preserving nearest spatial X position", () => {
    const nav = createWordNav(makeHorizontalLines());
    let state = createInitialWordNavState(nav, "word");

    // Advance partway into line 0
    state = stepUnit(nav, state, 1);
    state = stepUnit(nav, state, 1);
    const beforeCenterX =
      getActiveUnit(nav, state)!.rect.x +
      getActiveUnit(nav, state)!.rect.width / 2;

    const down = stepLine(nav, state, 1);
    expect(down.lineIndex).toBe(1);
    const downUnit = getActiveUnit(nav, down)!;
    const afterCenterX = downUnit.rect.x + downUnit.rect.width / 2;
    expect(Math.abs(afterCenterX - beforeCenterX)).toBeLessThan(120);

    const up = stepLine(nav, down, -1);
    expect(up.lineIndex).toBe(0);
  });

  it("supports Japanese vertical-rl columns (rightmost column first, down/up within column, left/right across columns)", () => {
    const nav = createWordNav(makeVerticalLines());
    let state = createInitialWordNavState(nav, "word");

    // Rightmost column (index 1, x=380) is first in vertical-rl reading order
    expect(state.lineIndex).toBe(1);
    expect(nav.lines[state.lineIndex].id).toBe("col-right");
    expect(getActiveUnit(nav, state)?.text).toContain("図書館");

    // D-pad down moves downward along the vertical column (increasing Y)
    const firstRectY = getActiveUnit(nav, state)!.rect.y;
    const movedDown = stepDirection(nav, state, "down");
    expect(movedDown.lineIndex).toBe(1);
    expect(getActiveUnit(nav, movedDown)!.rect.y).toBeGreaterThan(firstRectY);

    // D-pad left jumps to the next vertical-rl column on the left (col-left, index 0)
    const movedLeft = stepDirection(nav, movedDown, "left");
    expect(movedLeft.lineIndex).toBe(0);
    expect(nav.lines[movedLeft.lineIndex].id).toBe("col-left");
    const targetY = getActiveUnit(nav, movedLeft)!.rect.y;
    expect(Math.abs(targetY - getActiveUnit(nav, movedDown)!.rect.y)).toBeLessThan(
      90,
    );

    // D-pad right jumps back to the rightmost column
    const movedRight = stepDirection(nav, movedLeft, "right");
    expect(movedRight.lineIndex).toBe(1);

    // Stepping past the end of col-right flows into the top of col-left
    state = movedRight;
    for (let i = 0; i < 8 && state.lineIndex === 1; i += 1) {
      state = stepDirection(nav, state, "down");
    }
    expect(state.lineIndex).toBe(0);
    expect(getActiveUnit(nav, state)?.charStart).toBe(0);
  });

  it("toggles between word and char mode while keeping charOffset anchored", () => {
    const nav = createWordNav([
      {
        id: "l0",
        text: "図書館に行く",
        rect: { x: 0, y: 0, width: 300, height: 30 },
        vertical: false,
        source: "hook",
      },
    ]);
    let state = createInitialWordNavState(nav, "word");
    expect(state.mode).toBe("word");
    expect(state.charOffset).toBe(0);

    // Toggle to char mode and advance into the middle of 図書館 (offset 1 = 書)
    state = toggleStepMode(nav, state);
    expect(state.mode).toBe("char");
    expect(state.charOffset).toBe(0);
    expect(getActiveUnit(nav, state)?.text).toBe("図");

    state = stepUnit(nav, state, 1);
    expect(state.charOffset).toBe(1);
    expect(getActiveUnit(nav, state)?.text).toBe("書");

    // Lookup query in char mode slices from exact charOffset (書館に行く)
    const charLookup = buildLookupQueryFromCursor(nav, state);
    expect(charLookup?.query).toBe("書館に行く");
    expect(charLookup?.charOffset).toBe(1);

    // Toggle back to word mode: charOffset remains anchored at 1, active word resolves to 図書館
    const backToWord = toggleStepMode(nav, state);
    expect(backToWord.mode).toBe("word");
    expect(backToWord.charOffset).toBe(1);
    expect(getActiveUnit(nav, backToWord)?.text).toContain("図書館");

    // Toggling to char mode again lands right back on 書 (offset 1)
    const backToChar = toggleStepMode(nav, backToWord);
    expect(backToChar.mode).toBe("char");
    expect(backToChar.charOffset).toBe(1);
    expect(getActiveUnit(nav, backToChar)?.text).toBe("書");
  });

  it("moves left-stick free cursor within viewport and snaps to nearest unit under point", () => {
    const nav = createWordNav(makeHorizontalLines());
    const start = createInitialWordNavState(nav, "word");
    const viewport = { width: 1280, height: 720 };

    // Move downward by 55px into line-1
    const moved = moveFreeCursor(nav, start, 20, 55, viewport);
    expect(moved.freeCursor).not.toBeNull();
    expect(moved.lineIndex).toBe(1);

    // Direct hit lookup finds the exact vertical column unit at point
    const verticalNav = createWordNav(makeVerticalLines());
    const hit = findNearestUnitAtPoint(verticalNav, 315, 100, "word");
    expect(hit?.lineIndex).toBe(0);
    expect(hit?.unit.text).toContain("羊皮紙");

    // Moving far out of bounds clamps freeCursor to viewport
    const clamped = moveFreeCursor(nav, moved, 5000, -5000, viewport);
    expect(clamped.freeCursor).toEqual({ x: 1280, y: 0 });
  });

  it("builds Hachidori longest-prefix lookup payload with sentence, boxIndex, and source", () => {
    const nav = createWordNav(makeVerticalLines());
    const state = createInitialWordNavState(nav, "word");
    const payload = buildLookupQueryFromCursor(nav, state);

    expect(payload).toMatchObject({
      query: "図書館に行く。",
      sentence: "図書館に行く。",
      charOffset: 0,
      lineIndex: 1,
      boxIndex: 0,
      source: "ocr",
    });
    expect(payload!.matchedLength).toBeGreaterThanOrEqual(1);
  });
});

describe("gamepadGlyphs", () => {
  const cases: Array<{
    family: GamepadFamily;
    confirm: string;
    cancel: string;
    audio: string;
    toggleUnit: string;
    prevDef: string;
    nextDef: string;
    cheatSheet: string;
    chordLsRs: string;
  }> = [
    {
      family: "xbox",
      confirm: "A",
      cancel: "B",
      audio: "X",
      toggleUnit: "Y",
      prevDef: "LB",
      nextDef: "RB",
      cheatSheet: "View",
      chordLsRs: "LS + RS",
    },
    {
      family: "steam_deck",
      confirm: "A",
      cancel: "B",
      audio: "X",
      toggleUnit: "Y",
      prevDef: "LB",
      nextDef: "RB",
      cheatSheet: "View",
      chordLsRs: "LS + RS",
    },
    {
      family: "playstation",
      confirm: "✕",
      cancel: "○",
      audio: "□",
      toggleUnit: "△",
      prevDef: "L1",
      nextDef: "R1",
      cheatSheet: "Create",
      chordLsRs: "L3 + R3",
    },
    {
      family: "nintendo",
      confirm: "B",
      cancel: "A",
      audio: "Y",
      toggleUnit: "X",
      prevDef: "L",
      nextDef: "R",
      cheatSheet: "−",
      chordLsRs: "LS + RS",
    },
  ];

  for (const c of cases) {
    it(`maps ${c.family} semantic glyphs and chords accurately`, () => {
      const glyphs = getGamepadGlyphs(c.family);
      expect(glyphs.confirm).toBe(c.confirm);
      expect(glyphs.cancel).toBe(c.cancel);
      expect(glyphs.audio).toBe(c.audio);
      expect(glyphs.toggleUnit).toBe(c.toggleUnit);
      expect(glyphs.prevDef).toBe(c.prevDef);
      expect(glyphs.nextDef).toBe(c.nextDef);
      expect(glyphs.cheatSheet).toBe(c.cheatSheet);
      expect(formatGamepadChord(["ls", "rs"], c.family)).toBe(c.chordLsRs);
    });
  }

  it("formats Steam Deck back paddles and PlayStation touchpad", () => {
    expect(formatGamepadButton("r4", "steam_deck")).toBe("R4");
    expect(formatGamepadButton("l4", "steam_deck")).toBe("L4");
    expect(formatGamepadButton("touchpad", "playstation")).toBe("Touchpad");
    expect(formatGamepadButton("lt", "nintendo")).toBe("ZL");
    expect(formatGamepadButton("rt", "nintendo")).toBe("ZR");
  });
});
