import type {
  NormalizedRect,
  RadialMenuConfig,
  RadialSlotId,
} from "../services/types";

export type { RadialMenuConfig, RadialSlotId };

export interface RadialSlotMeta {
  id: RadialSlotId;
  label: string;
  shortLabel: string;
  description: string;
  defaultShortcut: string;
}

export const MAX_RADIAL_SLOTS = 8;
export const MIN_RADIAL_OPACITY = 0.2;
export const MAX_RADIAL_OPACITY = 1.0;
export const DEFAULT_RADIAL_DEADZONE = 0.22;

export const ALL_RADIAL_SLOT_IDS: readonly RadialSlotId[] = [
  "scan",
  "read_along",
  "auto_ocr",
  "text_hooker",
  "recent_text",
  "mine_latest",
  "pause_game",
  "pause_and_scan",
  "pause_and_read_along",
  "show_kyaru",
  "settings",
] as const;

const RADIAL_SLOT_ID_SET: ReadonlySet<string> = new Set(ALL_RADIAL_SLOT_IDS);

export const DEFAULT_OCR_RADIAL_SLOTS: readonly RadialSlotId[] = [
  "scan",
  "read_along",
  "auto_ocr",
  "recent_text",
  "mine_latest",
  "pause_game",
  "show_kyaru",
  "settings",
] as const;

export const DEFAULT_HOOKED_RADIAL_SLOTS: readonly RadialSlotId[] = [
  "scan",
  "read_along",
  "text_hooker",
  "recent_text",
  "mine_latest",
  "pause_game",
  "show_kyaru",
  "settings",
] as const;

export const DEFAULT_RADIAL_MENU_CONFIG: RadialMenuConfig = {
  slots: [...DEFAULT_OCR_RADIAL_SLOTS],
  baseColor: "#18181b",
  accentColor: "#facc15",
  opacity: 0.92,
  shortcuts: {},
};

export const RADIAL_SLOT_METADATA: Record<RadialSlotId, RadialSlotMeta> = {
  scan: {
    id: "scan",
    label: "Scan OCR",
    shortLabel: "Scan",
    description: "Run an immediate OCR scan on the active game window.",
    defaultShortcut: "Shift+F10",
  },
  read_along: {
    id: "read_along",
    label: "Read-Along",
    shortLabel: "Read",
    description: "Step word-by-word over active text with your controller.",
    defaultShortcut: "Shift+R",
  },
  auto_ocr: {
    id: "auto_ocr",
    label: "Auto OCR",
    shortLabel: "Auto OCR",
    description: "Toggle automatic OCR scanning as dialogue changes.",
    defaultShortcut: "Shift+A",
  },
  text_hooker: {
    id: "text_hooker",
    label: "Text Hooker",
    shortLabel: "Hooker",
    description: "Switch hook threads, card look, visibility, and position.",
    defaultShortcut: "Shift+H",
  },
  recent_text: {
    id: "recent_text",
    label: "Recent Text",
    shortLabel: "Recent",
    description: "Browse recent hooked or OCR lines to inspect or read along.",
    defaultShortcut: "Shift+T",
  },
  mine_latest: {
    id: "mine_latest",
    label: "Mine Latest",
    shortLabel: "Mine",
    description: "Capture screenshot, audio, and mine the latest line.",
    defaultShortcut: "Shift+M",
  },
  pause_game: {
    id: "pause_game",
    label: "Pause Game",
    shortLabel: "Pause",
    description: "Pause or resume the active game process.",
    defaultShortcut: "Shift+P",
  },
  pause_and_scan: {
    id: "pause_and_scan",
    label: "Pause & Scan",
    shortLabel: "Pause+Scan",
    description: "Pause the active game and run an immediate OCR scan.",
    defaultShortcut: "Shift+F11",
  },
  pause_and_read_along: {
    id: "pause_and_read_along",
    label: "Pause & Read-Along",
    shortLabel: "Pause+Read",
    description: "Pause the active game and start Read-Along word navigation.",
    defaultShortcut: "Shift+F12",
  },
  show_kyaru: {
    id: "show_kyaru",
    label: "Show Kyaru",
    shortLabel: "Kyaru",
    description: "Bring the main Kyaru window to the front.",
    defaultShortcut: "Shift+K",
  },
  settings: {
    id: "settings",
    label: "Overlay Settings",
    shortLabel: "Settings",
    description: "Open Play Overlay and Controller settings.",
    defaultShortcut: "Shift+,",
  },
};

export function isRadialSlotId(value: unknown): value is RadialSlotId {
  return typeof value === "string" && RADIAL_SLOT_ID_SET.has(value);
}

export function getRadialSlotMeta(slotId: RadialSlotId): RadialSlotMeta {
  return RADIAL_SLOT_METADATA[slotId];
}

export function clampRadialOpacity(opacity: number | undefined): number {
  if (opacity === undefined || !Number.isFinite(opacity)) {
    return DEFAULT_RADIAL_MENU_CONFIG.opacity;
  }
  return Math.min(MAX_RADIAL_OPACITY, Math.max(MIN_RADIAL_OPACITY, opacity));
}

function sanitizeColor(value: string | undefined, fallback: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Deduplicates and caps radial slots to `MAX_RADIAL_SLOTS` (8), falling back
 * to the default OCR slot list if empty.
 */
export function sanitizeRadialSlots(
  slots: readonly RadialSlotId[] | null | undefined,
): RadialSlotId[] {
  if (!slots || slots.length === 0) {
    return [...DEFAULT_OCR_RADIAL_SLOTS];
  }
  const seen = new Set<RadialSlotId>();
  const out: RadialSlotId[] = [];
  for (const id of slots) {
    if (!isRadialSlotId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_RADIAL_SLOTS) break;
  }
  return out.length > 0 ? out : [...DEFAULT_OCR_RADIAL_SLOTS];
}

export function normalizeRadialMenuConfig(
  config?: Partial<RadialMenuConfig> | null,
): RadialMenuConfig {
  const shortcuts: Partial<Record<RadialSlotId, string>> = {};
  if (config?.shortcuts) {
    for (const [k, v] of Object.entries(config.shortcuts)) {
      if (isRadialSlotId(k) && typeof v === "string") {
        const trimmed = v.trim();
        if (trimmed.length > 0) {
          shortcuts[k] = trimmed;
        }
      }
    }
  }
  return {
    slots: sanitizeRadialSlots(config?.slots),
    baseColor: sanitizeColor(
      config?.baseColor,
      DEFAULT_RADIAL_MENU_CONFIG.baseColor,
    ),
    accentColor: sanitizeColor(
      config?.accentColor,
      DEFAULT_RADIAL_MENU_CONFIG.accentColor,
    ),
    opacity: clampRadialOpacity(config?.opacity),
    shortcuts,
  };
}

/**
 * Resolves the effective radial slot order for the active text source mode:
 * - Hooked games (`isHookedGame === true`): maps `"auto_ocr"` -> `"text_hooker"`
 *   when `"text_hooker"` is not already present.
 * - OCR sources (`isHookedGame === false`): maps `"text_hooker"` -> `"auto_ocr"`
 *   when `"auto_ocr"` is not already present.
 * - Preserves custom slot order when the user explicitly includes both or neither.
 */
export function resolveEffectiveRadialSlots(
  configSlots: readonly RadialSlotId[] | null | undefined,
  isHookedGame: boolean,
): RadialSlotId[] {
  if (!configSlots || configSlots.length === 0) {
    return [
      ...(isHookedGame ? DEFAULT_HOOKED_RADIAL_SLOTS : DEFAULT_OCR_RADIAL_SLOTS),
    ];
  }
  const base = sanitizeRadialSlots(configSlots);
  if (isHookedGame) {
    if (base.includes("auto_ocr") && !base.includes("text_hooker")) {
      return base.map((id) => (id === "auto_ocr" ? "text_hooker" : id));
    }
    return base;
  }
  if (base.includes("text_hooker") && !base.includes("auto_ocr")) {
    return base.map((id) => (id === "text_hooker" ? "auto_ocr" : id));
  }
  return base;
}

/**
 * Appends `slotId` to the radial slot list, enforcing max 8 slots and preventing duplicates.
 */
export function addRadialSlot(
  slots: readonly RadialSlotId[],
  slotId: RadialSlotId,
): RadialSlotId[] {
  if (!isRadialSlotId(slotId)) return [...slots];
  if (slots.length >= MAX_RADIAL_SLOTS) return [...slots];
  if (slots.includes(slotId)) return [...slots];
  return [...slots, slotId];
}

/**
 * Removes the slot at `index` while always retaining at least 1 slot.
 */
export function removeRadialSlot(
  slots: readonly RadialSlotId[],
  index: number,
): RadialSlotId[] {
  if (slots.length <= 1) return [...slots];
  if (!Number.isInteger(index) || index < 0 || index >= slots.length) {
    return [...slots];
  }
  return [...slots.slice(0, index), ...slots.slice(index + 1)];
}

/**
 * Moves a slot from `fromIndex` to `toIndex`, returning a new array.
 */
export function reorderRadialSlots(
  slots: readonly RadialSlotId[],
  fromIndex: number,
  toIndex: number,
): RadialSlotId[] {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    fromIndex >= slots.length ||
    toIndex < 0 ||
    toIndex >= slots.length ||
    fromIndex === toIndex
  ) {
    return [...slots];
  }
  const next = [...slots];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Resolves which radial wedge a thumbstick vector `(x, y)` points at.
 * Uses screen/W3C Gamepad coordinates (`x`: -1 left / +1 right, `y`: -1 up / +1 down).
 * Slot 0 is centered at 12 o'clock (top) and indices increase clockwise.
 * Returns `null` when inside `deadzone` or when `slotCount <= 0`.
 */
export function resolveStickSlotIndex(
  x: number,
  y: number,
  slotCount: number,
  deadzone: number = DEFAULT_RADIAL_DEADZONE,
): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || slotCount <= 0) {
    return null;
  }
  const safeDeadzone = Number.isFinite(deadzone)
    ? Math.min(0.95, Math.max(0.01, deadzone))
    : DEFAULT_RADIAL_DEADZONE;
  const magnitude = Math.hypot(x, y);
  if (magnitude < safeDeadzone) {
    return null;
  }

  // atan2(x, -y): 0 at 12 o'clock (0, -1), +PI/2 at 3 o'clock (1, 0), PI at 6 o'clock (0, 1).
  let angle = Math.atan2(x, -y);
  if (angle < 0) {
    angle += Math.PI * 2;
  }
  const step = (Math.PI * 2) / slotCount;
  const shifted = (angle + step / 2) % (Math.PI * 2);
  return Math.floor(shifted / step) % slotCount;
}

/**
 * Steps the highlighted radial wedge index with wrap-around for D-pad navigation.
 */
export function stepRadialSlotIndex(
  currentIndex: number | null | undefined,
  delta: number,
  slotCount: number,
): number {
  if (slotCount <= 0) return -1;
  const stepDelta = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  if (
    currentIndex === null ||
    currentIndex === undefined ||
    !Number.isFinite(currentIndex) ||
    currentIndex < 0 ||
    currentIndex >= slotCount
  ) {
    return stepDelta < 0 ? slotCount - 1 : 0;
  }
  const base = Math.trunc(currentIndex);
  return (((base + stepDelta) % slotCount) + slotCount) % slotCount;
}

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "meta"] as const;
const MODIFIER_SET: ReadonlySet<string> = new Set(MODIFIER_ORDER);

const GAMEPAD_TOKEN_ALIASES: Record<string, string> = {
  a: "a",
  cross: "a",
  "✕": "a",
  b: "b",
  circle: "b",
  "○": "b",
  x: "x",
  square: "x",
  "□": "x",
  y: "y",
  triangle: "y",
  "△": "y",
  lb: "lb",
  l1: "lb",
  rb: "rb",
  r1: "rb",
  lt: "lt",
  l2: "lt",
  zl: "lt",
  rt: "rt",
  r2: "rt",
  zr: "rt",
  ls: "ls",
  l3: "ls",
  rs: "rs",
  r3: "rs",
  dpad_up: "dpad_up",
  dpad_down: "dpad_down",
  dpad_left: "dpad_left",
  dpad_right: "dpad_right",
  view: "view",
  select: "view",
  create: "view",
  back: "view",
  menu: "menu",
  start: "menu",
  options: "menu",
  l4: "l4",
  r4: "r4",
  l5: "l5",
  r5: "r5",
  touchpad: "touchpad",
};

const GAMEPAD_ONLY_TOKENS: ReadonlySet<string> = new Set([
  "lb",
  "l1",
  "rb",
  "r1",
  "lt",
  "l2",
  "zl",
  "rt",
  "r2",
  "zr",
  "ls",
  "l3",
  "rs",
  "r3",
  "dpad_up",
  "dpad_down",
  "dpad_left",
  "dpad_right",
  "view",
  "select",
  "create",
  "menu",
  "start",
  "options",
  "l4",
  "r4",
  "l5",
  "r5",
  "touchpad",
  "cross",
  "circle",
  "square",
  "triangle",
]);

function normalizeKeyToken(raw: string): string {
  const token = raw.trim().toLowerCase();
  if (!token) return "";
  if (token === "control" || token === "ctl" || token === "ctrl") return "ctrl";
  if (token === "option" || token === "alt") return "alt";
  if (token === "shift") return "shift";
  if (
    token === "meta" ||
    token === "cmd" ||
    token === "command" ||
    token === "super" ||
    token === "win"
  ) {
    return "meta";
  }
  if (token === " " || token === "space" || token === "spacebar") return "space";
  if (token === "esc" || token === "escape") return "escape";
  if (token === "return" || token === "enter") return "enter";
  if (token === "comma") return ",";
  if (token === "period") return ".";
  if (token === "slash") return "/";
  if (/^key[a-z]$/.test(token)) return token.slice(3);
  if (/^digit[0-9]$/.test(token)) return token.slice(5);
  return token;
}

/**
 * Normalizes a keyboard or gamepad shortcut string into a canonical form for matching.
 * - Keyboard combos order modifiers canonically: `ctrl+alt+shift+meta+<key>`.
 * - Pure gamepad combos (e.g. `"LB+X"`, `"R4"`, `"LS+RS"`) normalize aliases and sort
 *   tokens order-independently prefixed with `"gp:"`.
 */
export function normalizeShortcutCombo(combo: string): string {
  const trimmed = combo.trim();
  if (!trimmed) return "";

  // Handle standalone "+" key or combos ending with "++" (e.g. "Shift++")
  const rawParts: string[] = [];
  if (trimmed === "+") {
    rawParts.push("+");
  } else {
    const pieces = trimmed.split("+");
    for (let i = 0; i < pieces.length; i += 1) {
      const part = pieces[i].trim();
      if (part === "" && i === pieces.length - 1 && i > 0) {
        rawParts.push("+");
      } else if (part.length > 0) {
        rawParts.push(part);
      }
    }
  }
  if (rawParts.length === 0) return "";

  const lowered = rawParts.map((p) => p.toLowerCase());
  const hasKeyboardModifier = lowered.some((p) =>
    MODIFIER_SET.has(normalizeKeyToken(p)),
  );
  const allAreGamepadButtons =
    !hasKeyboardModifier &&
    lowered.every((p) => p in GAMEPAD_TOKEN_ALIASES) &&
    (lowered.some((p) => GAMEPAD_ONLY_TOKENS.has(p)) || lowered.length >= 2);

  if (allAreGamepadButtons) {
    const unique = Array.from(
      new Set(lowered.map((p) => GAMEPAD_TOKEN_ALIASES[p])),
    ).sort();
    return `gp:${unique.join("+")}`;
  }

  const mods = new Set<string>();
  const keys: string[] = [];
  for (const part of rawParts) {
    const norm = normalizeKeyToken(part);
    if (!norm) continue;
    if (MODIFIER_SET.has(norm)) {
      mods.add(norm);
    } else {
      keys.push(norm);
    }
  }

  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, ...keys].join("+");
}

export interface ShortcutKeyboardInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

export interface ShortcutGamepadInput {
  buttons: readonly string[];
}

export type RadialShortcutInput =
  | string
  | readonly string[]
  | ShortcutKeyboardInput
  | ShortcutGamepadInput;

export function formatKeyboardEventCombo(input: ShortcutKeyboardInput): string {
  const mods: string[] = [];
  if (input.ctrlKey) mods.push("ctrl");
  if (input.altKey) mods.push("alt");
  if (input.shiftKey) mods.push("shift");
  if (input.metaKey) mods.push("meta");

  let keyToken = normalizeKeyToken(input.key);
  // If Shift mutated a letter/punctuation or key is dead, fall back to code when helpful.
  if (
    (!keyToken || MODIFIER_SET.has(keyToken)) &&
    typeof input.code === "string" &&
    input.code.length > 0
  ) {
    const codeNorm = normalizeKeyToken(input.code);
    if (codeNorm && !MODIFIER_SET.has(codeNorm)) {
      keyToken = codeNorm;
    }
  }
  if (!keyToken || MODIFIER_SET.has(keyToken)) {
    return mods.join("+");
  }
  return [...mods, keyToken].join("+");
}

export function formatGamepadCombo(buttons: readonly string[]): string {
  const normalized: string[] = [];
  for (const btn of buttons) {
    const alias = GAMEPAD_TOKEN_ALIASES[btn.trim().toLowerCase()];
    if (alias && !normalized.includes(alias)) {
      normalized.push(alias);
    }
  }
  if (normalized.length === 0) return "";
  normalized.sort();
  return `gp:${normalized.join("+")}`;
}

function normalizeShortcutInput(input: RadialShortcutInput): string[] {
  if (typeof input === "string") {
    const norm = normalizeShortcutCombo(input);
    return norm ? [norm] : [];
  }
  if (Array.isArray(input)) {
    const gp = formatGamepadCombo(input);
    return gp ? [gp] : [];
  }
  if ("buttons" in input && Array.isArray(input.buttons)) {
    const gp = formatGamepadCombo(input.buttons);
    return gp ? [gp] : [];
  }
  const kb = input as ShortcutKeyboardInput;
  const candidates: string[] = [];
  const fromKey = formatKeyboardEventCombo(kb);
  if (fromKey) candidates.push(fromKey);
  if (kb.code) {
    const fromCode = formatKeyboardEventCombo({
      ...kb,
      key: kb.code,
    });
    if (fromCode && !candidates.includes(fromCode)) {
      candidates.push(fromCode);
    }
  }
  return candidates;
}

export interface MatchRadialShortcutOptions {
  /** When true, fall back to `getRadialSlotMeta(slotId).defaultShortcut` if a slot has no explicit shortcut entry. */
  useDefaults?: boolean;
  /** When true, restrict matching to slots present in `config.slots`. */
  onlyActiveSlots?: boolean;
}

/**
 * Matches a keyboard event, shortcut combo string, or pressed gamepad button list
 * against `config.shortcuts`, returning the matched `RadialSlotId` or `null`.
 */
export function matchRadialShortcut(
  keyEventOrCombo: RadialShortcutInput,
  config: Pick<RadialMenuConfig, "shortcuts"> &
    Partial<Pick<RadialMenuConfig, "slots">>,
  options: MatchRadialShortcutOptions = {},
): RadialSlotId | null {
  const candidates = normalizeShortcutInput(keyEventOrCombo);
  if (candidates.length === 0) return null;

  const activeSlots = config.slots ? sanitizeRadialSlots(config.slots) : [];
  const searchOrder: RadialSlotId[] = options.onlyActiveSlots
    ? activeSlots
    : [
        ...activeSlots,
        ...ALL_RADIAL_SLOT_IDS.filter((id) => !activeSlots.includes(id)),
      ];

  const shortcuts = config.shortcuts ?? {};

  for (const slotId of searchOrder) {
    const configured = shortcuts[slotId];
    const effective =
      configured !== undefined
        ? configured.trim()
        : options.useDefaults
          ? RADIAL_SLOT_METADATA[slotId].defaultShortcut
          : "";
    if (!effective) continue;

    const normalizedTarget = normalizeShortcutCombo(effective);
    if (!normalizedTarget) continue;

    if (candidates.includes(normalizedTarget)) {
      return slotId;
    }
    // Also allow matching single-button gamepad shortcuts written as e.g. "A" or "X"
    // when input is a single-button gamepad array `["a"]`
    if (
      !normalizedTarget.startsWith("gp:") &&
      normalizedTarget in GAMEPAD_TOKEN_ALIASES
    ) {
      const asGamepad = `gp:${GAMEPAD_TOKEN_ALIASES[normalizedTarget]}`;
      if (candidates.includes(asGamepad)) {
        return slotId;
      }
    }
  }

  return null;
}

export const MIN_CARD_NORM_WIDTH = 0.12;
export const MIN_CARD_NORM_HEIGHT = 0.06;

function roundNorm(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function clampCardRectNorm(rect: NormalizedRect): NormalizedRect {
  const width = Math.min(
    1,
    Math.max(
      MIN_CARD_NORM_WIDTH,
      Number.isFinite(rect.width) ? rect.width : 0.72,
    ),
  );
  const height = Math.min(
    1,
    Math.max(
      MIN_CARD_NORM_HEIGHT,
      Number.isFinite(rect.height) ? rect.height : 0.2,
    ),
  );
  const x = Math.min(
    1 - width,
    Math.max(0, Number.isFinite(rect.x) ? rect.x : 0.14),
  );
  const y = Math.min(
    1 - height,
    Math.max(0, Number.isFinite(rect.y) ? rect.y : 0.74),
  );
  return {
    x: roundNorm(x),
    y: roundNorm(y),
    width: roundNorm(width),
    height: roundNorm(height),
  };
}

export function nudgeCardRectNorm(
  rect: NormalizedRect,
  delta: { dx?: number; dy?: number; dw?: number; dh?: number },
): NormalizedRect {
  const safe = clampCardRectNorm(rect);
  const nextWidth = Math.min(
    1,
    Math.max(MIN_CARD_NORM_WIDTH, safe.width + (delta.dw ?? 0)),
  );
  const nextHeight = Math.min(
    1,
    Math.max(MIN_CARD_NORM_HEIGHT, safe.height + (delta.dh ?? 0)),
  );
  const nextX = Math.min(1 - nextWidth, Math.max(0, safe.x + (delta.dx ?? 0)));
  const nextY = Math.min(1 - nextHeight, Math.max(0, safe.y + (delta.dy ?? 0)));
  return {
    x: roundNorm(nextX),
    y: roundNorm(nextY),
    width: roundNorm(nextWidth),
    height: roundNorm(nextHeight),
  };
}
