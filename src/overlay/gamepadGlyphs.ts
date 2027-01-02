export type GamepadFamily = "xbox" | "playstation" | "nintendo" | "steam_deck";

export type GamepadButton =
  | "a"
  | "b"
  | "x"
  | "y"
  | "lb"
  | "rb"
  | "lt"
  | "rt"
  | "ls"
  | "rs"
  | "dpad_up"
  | "dpad_down"
  | "dpad_left"
  | "dpad_right"
  | "view"
  | "menu"
  | "l4"
  | "r4"
  | "l5"
  | "r5"
  | "touchpad";

export const GAMEPAD_FAMILIES: readonly GamepadFamily[] = [
  "xbox",
  "playstation",
  "nintendo",
  "steam_deck",
] as const;

export const GAMEPAD_BUTTONS: readonly GamepadButton[] = [
  "a",
  "b",
  "x",
  "y",
  "lb",
  "rb",
  "lt",
  "rt",
  "ls",
  "rs",
  "dpad_up",
  "dpad_down",
  "dpad_left",
  "dpad_right",
  "view",
  "menu",
  "l4",
  "r4",
  "l5",
  "r5",
  "touchpad",
] as const;

export interface GamepadGlyphSet {
  family: GamepadFamily;
  familyLabel: string;
  buttons: Record<GamepadButton, string>;
  /** Semantic glyph helpers mapped to the family's physical button labels. */
  confirm: string;
  cancel: string;
  audio: string;
  toggleUnit: string;
  prevDef: string;
  nextDef: string;
  cheatSheet: string;
  menu: string;
  dpad: string;
  dpadHorizontal: string;
  dpadVertical: string;
  leftStick: string;
  rightStick: string;
}

const FAMILY_LABELS: Record<GamepadFamily, string> = {
  xbox: "Xbox",
  playstation: "PlayStation",
  nintendo: "Nintendo",
  steam_deck: "Steam Deck",
};

const FAMILY_BUTTONS: Record<GamepadFamily, Record<GamepadButton, string>> = {
  xbox: {
    a: "A",
    b: "B",
    x: "X",
    y: "Y",
    lb: "LB",
    rb: "RB",
    lt: "LT",
    rt: "RT",
    ls: "LS",
    rs: "RS",
    dpad_up: "▲",
    dpad_down: "▼",
    dpad_left: "◀",
    dpad_right: "▶",
    view: "View",
    menu: "Menu",
    l4: "L4",
    r4: "R4",
    l5: "L5",
    r5: "R5",
    touchpad: "Touchpad",
  },
  steam_deck: {
    a: "A",
    b: "B",
    x: "X",
    y: "Y",
    lb: "LB",
    rb: "RB",
    lt: "LT",
    rt: "RT",
    ls: "LS",
    rs: "RS",
    dpad_up: "▲",
    dpad_down: "▼",
    dpad_left: "◀",
    dpad_right: "▶",
    view: "View",
    menu: "Menu",
    l4: "L4",
    r4: "R4",
    l5: "L5",
    r5: "R5",
    touchpad: "Trackpad",
  },
  playstation: {
    a: "✕",
    b: "○",
    x: "□",
    y: "△",
    lb: "L1",
    rb: "R1",
    lt: "L2",
    rt: "R2",
    ls: "L3",
    rs: "R3",
    dpad_up: "▲",
    dpad_down: "▼",
    dpad_left: "◀",
    dpad_right: "▶",
    view: "Create",
    menu: "Options",
    l4: "L4",
    r4: "R4",
    l5: "L5",
    r5: "R5",
    touchpad: "Touchpad",
  },
  nintendo: {
    // Physical face positions: South=B, East=A, West=Y, North=X
    a: "B",
    b: "A",
    x: "Y",
    y: "X",
    lb: "L",
    rb: "R",
    lt: "ZL",
    rt: "ZR",
    ls: "LS",
    rs: "RS",
    dpad_up: "▲",
    dpad_down: "▼",
    dpad_left: "◀",
    dpad_right: "▶",
    view: "−",
    menu: "+",
    l4: "L4",
    r4: "R4",
    l5: "L5",
    r5: "R5",
    touchpad: "Touchpad",
  },
};

function buildGlyphSet(family: GamepadFamily): GamepadGlyphSet {
  const buttons = FAMILY_BUTTONS[family];
  return {
    family,
    familyLabel: FAMILY_LABELS[family],
    buttons,
    confirm: buttons.a,
    cancel: buttons.b,
    audio: buttons.x,
    toggleUnit: buttons.y,
    prevDef: buttons.lb,
    nextDef: buttons.rb,
    cheatSheet: buttons.view,
    menu: buttons.menu,
    dpad: "D-Pad",
    dpadHorizontal: `${buttons.dpad_left}/${buttons.dpad_right}`,
    dpadVertical: `${buttons.dpad_up}/${buttons.dpad_down}`,
    leftStick: buttons.ls,
    rightStick: buttons.rs,
  };
}

const GLYPH_SETS: Record<GamepadFamily, GamepadGlyphSet> = {
  xbox: buildGlyphSet("xbox"),
  playstation: buildGlyphSet("playstation"),
  nintendo: buildGlyphSet("nintendo"),
  steam_deck: buildGlyphSet("steam_deck"),
};

/**
 * Returns the full family-matched glyph set and semantic button helpers
 * for Xbox, PlayStation, Nintendo, and Steam Deck controllers.
 */
export function getGamepadGlyphs(
  family: GamepadFamily = "xbox",
): GamepadGlyphSet {
  return GLYPH_SETS[family] ?? GLYPH_SETS.xbox;
}

/**
 * Formats a canonical `GamepadButton` using the target controller family's label.
 */
export function formatGamepadButton(
  button: GamepadButton,
  family: GamepadFamily = "xbox",
): string {
  const glyphs = getGamepadGlyphs(family);
  return glyphs.buttons[button] ?? button.toUpperCase();
}

/**
 * Formats a multi-button chord (e.g. `["ls", "rs"]`) into a human-readable
 * family-matched label (e.g. `"LS + RS"` or `"L3 + R3"`).
 */
export function formatGamepadChord(
  buttons: readonly GamepadButton[],
  family: GamepadFamily = "xbox",
): string {
  return buttons.map((b) => formatGamepadButton(b, family)).join(" + ");
}

/**
 * Returns the human-readable name for a controller family.
 */
export function getGamepadFamilyLabel(family: GamepadFamily = "xbox"): string {
  return FAMILY_LABELS[family] ?? "Xbox";
}
