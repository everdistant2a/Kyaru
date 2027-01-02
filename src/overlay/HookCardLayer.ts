import {
  computeLetterboxViewport,
  mapOcrLineToViewport,
  type LetterboxViewport,
} from "../play/ocr/boxes";
import type {
  BoxSurface,
  CardLook,
  NormalizedRect,
  OverlayConfig,
  OverlayPixelRect,
  OverlayStateSnapshot,
  ShowCardMode,
  TexthookerDefaults,
  UpdateOverlayConfigInput,
} from "../services/types";
import {
  resolveEffectiveClickThrough,
  resolveHoverLookupEnabled,
} from "./inputController";

export const DEFAULT_HOOK_SCAN_SLICE_CHARS = 32;
export const MIN_HOOK_CARD_WIDTH_PX = 180;
export const MIN_HOOK_CARD_HEIGHT_PX = 56;

export const HOOK_CARD_CURLY_QUOTES: ReadonlySet<string> = new Set([
  "「",
  "」",
  "『",
  "』",
  "“",
  "”",
  "‘",
  "’",
]);

export const HOOK_CARD_OPACITY_PRESETS = [0.4, 0.6, 0.8, 0.9, 1.0] as const;

export type HookCardTextSize = TexthookerDefaults["textSize"];

export const HOOK_CARD_TEXT_SIZE_STEPS: readonly {
  size: HookCardTextSize;
  fontSizePx: number;
}[] = [
  { size: "small", fontSizePx: 18 },
  { size: "medium", fontSizePx: 24 },
  { size: "large", fontSizePx: 32 },
  { size: "larger", fontSizePx: 42 },
] as const;

export interface HookCardCellMargin {
  left: number;
  right: number;
}

export interface HookCardConfigPatchMeta {
  reason: "drag" | "resize" | "text_size" | "opacity";
  textSize?: HookCardTextSize;
}

export interface HookCardHitTestResult {
  targetId: string;
  rowIndex: number;
  charOffset: number;
  rowCharOffset: number;
  query: string;
  sentence: string;
  range: Range | null;
}

export interface HookCardAppliedMatch {
  charOffset: number;
  matchLength: number;
  matchedText: string;
}

export interface HookCardUpdateInput {
  snapshot: OverlayStateSnapshot;
  /** Whether the configured lookup modifier/button is currently held. */
  lookupKeyHeld?: boolean;
  /** Optional dialogue text override (defaults to `snapshot.currentText`). */
  text?: string | null;
  /** Optional pre-wrapped dialogue rows rendered as inline `.hook-card-row` spans. */
  rows?: string[] | null;
  /** Optional per-row, per-character DP pixel margins parallel to `rows`. */
  rowCellMargins?: Array<Array<HookCardCellMargin | null | undefined>> | null;
  /** Optional separated speaker nameplate (defaults to `snapshot.currentSpeaker` if present). */
  speaker?: string | null;
  /** Optional pre-computed aligned bounding rect in overlay-local pixels. */
  alignedRect?: OverlayPixelRect | null;
  /** Optional pre-computed aligned font size in px. */
  alignedFontSizePx?: number | null;
  /** Optional sampled background surface for `cardLook === "blend"`. */
  surface?: BoxSurface | null;
  /** Optional game window bounds in desktop pixels (defaults to `snapshot.platform.bounds`). */
  gameBounds?: { x: number; y: number; width: number; height: number } | null;
  /** Optional overlay window desktop origin for multi-monitor bounds checks. */
  overlayOrigin?: { x: number; y: number } | null;
  /** Optional explicit overlay viewport width (useful for tests & resize observers). */
  viewportWidth?: number;
  /** Optional explicit overlay viewport height (useful for tests & resize observers). */
  viewportHeight?: number;
}

export interface HookCardLayerCallbacks {
  onConfigPatch?: (
    patch: UpdateOverlayConfigInput,
    meta?: HookCardConfigPatchMeta,
  ) => void;
  onCardRectCommit?: (cardRectNorm: NormalizedRect) => void;
  onOpenSettings?: () => void;
  onTextLookup?: (hit: HookCardHitTestResult, event: MouseEvent) => void;
  onPointerTargetChange?: (
    targetId: string | null,
    hit: HookCardHitTestResult | null,
  ) => void;
  onDomMutated?: () => void;
  onMineLine?: () => void;
}

export interface HookCardPreviewStyleInput {
  cardLook: CardLook;
  backgroundOpacity?: number;
  textSize?: HookCardTextSize;
  fontSizePx?: number;
  surface?: BoxSurface | null;
  highlightColor?: string;
  highlightOpacity?: number;
  outlineLookedUpWord?: boolean;
}

export interface HookCardPreviewAttributes {
  stageClassName: string;
  cardClassName: string;
  dataCardLook: CardLook;
  dataTone: "light" | "dark";
  dataAutoAlign: "true" | "false";
  dataOutlineWord: "true" | "false";
  dataHighlightOff: "true" | "false";
  cssVars: Record<string, string>;
  fontSizePx: number;
}

interface RenderedHookRow {
  rowIndex: number;
  targetId: string;
  text: string;
  chars: string[];
  startCharOffset: number;
  rowEl: HTMLSpanElement;
}

interface DragInteractionState {
  kind: "drag" | "resize";
  pointerId: number | null;
  startClientX: number;
  startClientY: number;
  startRect: OverlayPixelRect;
  moved: boolean;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundNorm(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function computeLowerMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function utf16OffsetToCodePointOffset(str: string, utf16Offset: number): number {
  const clamped = clamp(Math.floor(utf16Offset), 0, str.length);
  return Array.from(str.slice(0, clamped)).length;
}

/**
 * Pure gating rule for `showCard`:
 * - `"always"` -> always visible
 * - `"while_holding_lookup"` -> visible when holding lookup key, or always when
 *   the platform does not support Shift gating (`shiftGateSupported === false`)
 * - `"never"` -> hidden
 */
export function resolveShowCardVisible(
  showCard: ShowCardMode,
  lookupKeyHeld: boolean,
  shiftGateSupported: boolean,
): boolean {
  switch (showCard) {
    case "always":
      return true;
    case "while_holding_lookup":
      return shiftGateSupported === false ? true : lookupKeyHeld;
    case "never":
      return false;
  }
}

/**
 * Resolves effective `autoAlign`, locking it to `true` when `cardLook === "transparent"`.
 */
export function resolveEffectiveAutoAlign(
  config: Pick<OverlayConfig, "autoAlign" | "cardLook">,
): boolean {
  if (config.cardLook === "transparent") return true;
  return config.autoAlign ?? true;
}

/**
 * Returns `true` when the Hook Card's center lies outside the game window's desktop
 * bounds so a card dragged outside the game accepts normal clicks without holding Shift.
 */
export function isCardOutsideGameBounds(
  cardPixelRect: OverlayPixelRect,
  gameBounds:
    | { x: number; y: number; width: number; height: number }
    | null
    | undefined,
  overlayOrigin: { x: number; y: number } = { x: 0, y: 0 },
): boolean {
  if (
    !gameBounds ||
    !Number.isFinite(gameBounds.x) ||
    !Number.isFinite(gameBounds.y) ||
    !Number.isFinite(gameBounds.width) ||
    !Number.isFinite(gameBounds.height) ||
    gameBounds.width <= 0 ||
    gameBounds.height <= 0
  ) {
    return false;
  }
  if (
    !Number.isFinite(cardPixelRect.x) ||
    !Number.isFinite(cardPixelRect.y) ||
    !Number.isFinite(cardPixelRect.width) ||
    !Number.isFinite(cardPixelRect.height) ||
    cardPixelRect.width <= 0 ||
    cardPixelRect.height <= 0
  ) {
    return false;
  }

  const originX = Number.isFinite(overlayOrigin.x) ? overlayOrigin.x : 0;
  const originY = Number.isFinite(overlayOrigin.y) ? overlayOrigin.y : 0;

  const centerX = originX + cardPixelRect.x + cardPixelRect.width / 2;
  const centerY = originY + cardPixelRect.y + cardPixelRect.height / 2;

  return (
    centerX < gameBounds.x ||
    centerX >= gameBounds.x + gameBounds.width ||
    centerY < gameBounds.y ||
    centerY >= gameBounds.y + gameBounds.height
  );
}

export function fontSizePxForTextSize(size: HookCardTextSize): number {
  const step = HOOK_CARD_TEXT_SIZE_STEPS.find((s) => s.size === size);
  return step ? step.fontSizePx : 24;
}

export function textSizeForFontSizePx(fontSizePx: number): HookCardTextSize {
  const px = Number.isFinite(fontSizePx) ? fontSizePx : 24;
  let best = HOOK_CARD_TEXT_SIZE_STEPS[1];
  let bestDist = Infinity;
  for (const step of HOOK_CARD_TEXT_SIZE_STEPS) {
    const dist = Math.abs(step.fontSizePx - px);
    if (dist < bestDist) {
      bestDist = dist;
      best = step;
    }
  }
  return best.size;
}

export function stepHookCardFontSize(
  currentFontSizePx: number,
  direction: -1 | 1,
): { textSize: HookCardTextSize; fontSizePx: number } {
  const currentSize = textSizeForFontSizePx(currentFontSizePx);
  const idx = HOOK_CARD_TEXT_SIZE_STEPS.findIndex(
    (s) => s.size === currentSize,
  );
  const safeIdx = idx >= 0 ? idx : 1;
  const nextIdx = clamp(
    safeIdx + direction,
    0,
    HOOK_CARD_TEXT_SIZE_STEPS.length - 1,
  );
  const next = HOOK_CARD_TEXT_SIZE_STEPS[nextIdx];
  return { textSize: next.size, fontSizePx: next.fontSizePx };
}

/**
 * Shared static preview descriptor so `TexthookerSettingsModal` can render a
 * static Hook Card preview using the exact same `hook-card.css` rules.
 */
export function getHookCardPreviewProps(
  input: HookCardPreviewStyleInput,
): HookCardPreviewAttributes {
  const opacity = clamp(input.backgroundOpacity ?? 0.9, 0.4, 1);
  const highlightColor = input.highlightColor ?? "#facc15";
  const highlightOpacity = clamp(input.highlightOpacity ?? 0.32, 0, 1);
  const outlineWord = input.outlineLookedUpWord ?? true;
  const fontSizePx =
    input.fontSizePx !== undefined && Number.isFinite(input.fontSizePx)
      ? clamp(Math.round(input.fontSizePx), 12, 72)
      : fontSizePxForTextSize(input.textSize ?? "medium");

  const cssVars: Record<string, string> = {
    "--kyaru-hook-card-opacity": String(opacity),
    "--kyaru-highlight-color": highlightColor,
    "--kyaru-highlight-opacity": String(highlightOpacity),
  };
  if (input.surface) {
    cssVars["--surface-top"] = input.surface.topHex;
    cssVars["--surface-bottom"] = input.surface.bottomHex;
  }

  return {
    stageClassName: "hook-card-preview",
    cardClassName: "hook-card",
    dataCardLook: input.cardLook,
    dataTone: input.surface?.textTone ?? "light",
    dataAutoAlign: input.cardLook === "transparent" ? "true" : "false",
    dataOutlineWord: outlineWord ? "true" : "false",
    dataHighlightOff: highlightOpacity <= 0 ? "true" : "false",
    cssVars,
    fontSizePx,
  };
}

function resolveDialogueRows(
  snapshot: OverlayStateSnapshot,
  explicitText: string | null | undefined,
  explicitRows: string[] | null | undefined,
  effectiveAutoAlign: boolean,
): string[] {
  if (explicitRows !== undefined && explicitRows !== null) {
    return explicitRows
      .map((r) => r.replace(/\r?\n/g, ""))
      .filter((r) => r.length > 0);
  }

  const rawText = (explicitText ?? snapshot.currentText ?? "").trim();
  if (!rawText) return [];

  if (effectiveAutoAlign && snapshot.alignedSpans.length > 0) {
    const spanRows = snapshot.alignedSpans
      .map((s) => s.text.replace(/\r?\n/g, ""))
      .filter((r) => r.length > 0);
    const normalizedRaw = rawText.replace(/\r?\n/g, "");
    if (spanRows.length > 0 && spanRows.join("") === normalizedRaw) {
      return spanRows;
    }
  }

  return rawText
    .split(/\r?\n/)
    .map((r) => r.replace(/\r/g, ""))
    .filter((r) => r.length > 0);
}

function resolveCardSurface(
  snapshot: OverlayStateSnapshot,
  explicitSurface: BoxSurface | null | undefined,
): BoxSurface | null {
  if (explicitSurface) return explicitSurface;
  const alignedSurface = snapshot.alignedSpans.find((s) => s.surface)?.surface;
  if (alignedSurface) return alignedSurface;
  const ocrLineSurface = snapshot.ocrLines?.find((l) => l.surface)?.surface;
  if (ocrLineSurface) return ocrLineSurface;
  return null;
}

function pixelRectToNormalized(
  rect: OverlayPixelRect,
  viewportW: number,
  viewportH: number,
): NormalizedRect {
  const safeW = Math.max(1, viewportW);
  const safeH = Math.max(1, viewportH);
  const x = clamp(rect.x / safeW, 0, 0.99);
  const y = clamp(rect.y / safeH, 0, 0.99);
  const width = clamp(rect.width / safeW, 0.01, 1 - x);
  const height = clamp(rect.height / safeH, 0.01, 1 - y);
  return {
    x: roundNorm(x),
    y: roundNorm(y),
    width: roundNorm(width),
    height: roundNorm(height),
  };
}

/**
 * Imperative plain-DOM interactive Hook Card mounted on `#kyaru-hook-card`
 * above `#kyaru-ocr-words` (`z-index: 25`).
 *
 * All `data-no-scan="true"` chrome elements are placed BEFORE `.hook-card-text`
 * in DOM order so dictionary scanners walking trailing text nodes never drop
 * the final character. Wrapped lines use CSS-generated line breaks so
 * `textContent` stays continuous across rows without raw `\n` or `<br>`.
 */
export class HookCardLayer {
  readonly stageEl: HTMLElement;
  private readonly callbacks: HookCardLayerCallbacks;

  private readonly cardEl: HTMLDivElement;
  private readonly barEl: HTMLDivElement;
  private readonly gripEl: HTMLSpanElement;
  private readonly smallerBtn: HTMLButtonElement;
  private readonly largerBtn: HTMLButtonElement;
  private readonly mineBtn: HTMLButtonElement;
  private readonly menuBtn: HTMLButtonElement;
  private readonly menuEl: HTMLDivElement;
  private readonly opacityButtons: HTMLButtonElement[] = [];
  private readonly settingsBtn: HTMLButtonElement;
  private readonly resizeEl: HTMLDivElement;
  private readonly speakerEl: HTMLDivElement;
  private readonly textEl: HTMLDivElement;

  private renderedRows: RenderedHookRow[] = [];
  private currentRows: string[] = [];
  private currentMargins: Array<Array<HookCardCellMargin | null | undefined>> | null =
    null;
  private currentSentence = "";
  private currentSentenceChars: string[] = [];
  private activeMatch: HookCardAppliedMatch | null = null;
  private lastTextSignature = "";

  private cardVisible = false;
  private lookupKeyHeld = false;
  private shiftGateSupported = true;
  private showCardMode: ShowCardMode = "always";
  private cardLook: CardLook = "theme";
  private effectiveAutoAlign = true;
  private effectiveClickThrough = true;
  private hoverLookupEnabled = false;
  private currentOpacity = 0.9;
  private currentFontSizePx = 24;
  private currentCardRect: OverlayPixelRect = {
    x: 128,
    y: 520,
    width: 1024,
    height: 144,
  };
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private gameBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null = null;
  private overlayOrigin: { x: number; y: number } = { x: 0, y: 0 };
  private outsideGameBounds = false;
  private menuOpen = false;
  private dragState: DragInteractionState | null = null;
  private lastHoverHit: HookCardHitTestResult | null = null;
  private lastInput: HookCardUpdateInput | null = null;
  private disposed = false;

  private readonly handleWindowPointerMove: (e: PointerEvent) => void;
  private readonly handleWindowPointerUp: (e: PointerEvent) => void;
  private readonly handleDocumentPointerDown: (e: PointerEvent) => void;
  private readonly handleWindowKeyDown: (e: KeyboardEvent) => void;

  constructor(stageEl: HTMLElement, callbacks: HookCardLayerCallbacks = {}) {
    this.stageEl = stageEl;
    this.callbacks = callbacks;

    if (!this.stageEl.id) {
      this.stageEl.id = "kyaru-hook-card";
    }
    this.stageEl.classList.add("kyaru-hook-card-stage");
    this.stageEl.style.display = "none";

    const doc = this.stageEl.ownerDocument;

    this.cardEl = doc.createElement("div");
    this.cardEl.className = "hook-card";
    this.cardEl.setAttribute("data-overlay-card", "hook");
    this.cardEl.setAttribute("data-card-look", "theme");
    this.cardEl.setAttribute("data-auto-align", "true");
    this.cardEl.setAttribute("data-chrome-visible", "false");
    this.cardEl.setAttribute("data-outside-game", "false");

    // 1. Top drag bar (data-no-scan="true", BEFORE scannable text)
    this.barEl = doc.createElement("div");
    this.barEl.className = "hook-card-bar";
    this.barEl.setAttribute("data-no-scan", "true");

    this.gripEl = doc.createElement("span");
    this.gripEl.className = "hook-card-drag-grip";
    this.gripEl.setAttribute("data-no-scan", "true");
    this.gripEl.textContent = "Hook";
    this.barEl.appendChild(this.gripEl);

    const actionsEl = doc.createElement("div");
    actionsEl.className = "hook-card-bar-actions";
    actionsEl.setAttribute("data-no-scan", "true");

    this.smallerBtn = doc.createElement("button");
    this.smallerBtn.type = "button";
    this.smallerBtn.className = "hook-card-btn";
    this.smallerBtn.setAttribute("data-no-scan", "true");
    this.smallerBtn.setAttribute("data-hook-action", "text-smaller");
    this.smallerBtn.setAttribute("aria-label", "Decrease text size");
    this.smallerBtn.textContent = "−";

    this.largerBtn = doc.createElement("button");
    this.largerBtn.type = "button";
    this.largerBtn.className = "hook-card-btn";
    this.largerBtn.setAttribute("data-no-scan", "true");
    this.largerBtn.setAttribute("data-hook-action", "text-larger");
    this.largerBtn.setAttribute("aria-label", "Increase text size");
    this.largerBtn.textContent = "+";

    this.mineBtn = doc.createElement("button");
    this.mineBtn.type = "button";
    this.mineBtn.className = "hook-card-btn";
    this.mineBtn.setAttribute("data-no-scan", "true");
    this.mineBtn.setAttribute("data-hook-action", "mine");
    this.mineBtn.setAttribute("aria-label", "Mine latest line");
    this.mineBtn.textContent = "✦";
    if (!callbacks.onMineLine) {
      this.mineBtn.hidden = true;
    }

    this.menuBtn = doc.createElement("button");
    this.menuBtn.type = "button";
    this.menuBtn.className = "hook-card-btn";
    this.menuBtn.setAttribute("data-no-scan", "true");
    this.menuBtn.setAttribute("data-hook-action", "menu");
    this.menuBtn.setAttribute("aria-label", "Hook card options");
    this.menuBtn.setAttribute("aria-haspopup", "menu");
    this.menuBtn.setAttribute("aria-expanded", "false");
    this.menuBtn.textContent = "⋯";

    actionsEl.appendChild(this.smallerBtn);
    actionsEl.appendChild(this.largerBtn);
    actionsEl.appendChild(this.mineBtn);
    actionsEl.appendChild(this.menuBtn);
    this.barEl.appendChild(actionsEl);

    // 2. Overflow menu popover (data-no-scan="true", BEFORE scannable text)
    this.menuEl = doc.createElement("div");
    this.menuEl.className = "hook-card-menu";
    this.menuEl.setAttribute("data-no-scan", "true");
    this.menuEl.setAttribute("role", "menu");
    this.menuEl.hidden = true;

    const opacityLabel = doc.createElement("div");
    opacityLabel.className = "hook-card-menu-label";
    opacityLabel.textContent = "Opacity";
    this.menuEl.appendChild(opacityLabel);

    const opacityRow = doc.createElement("div");
    opacityRow.className = "hook-card-opacity-row";
    for (const preset of HOOK_CARD_OPACITY_PRESETS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "hook-card-opacity-btn";
      btn.setAttribute("data-no-scan", "true");
      btn.setAttribute("data-hook-opacity", String(preset));
      btn.setAttribute("aria-pressed", "false");
      btn.textContent = `${Math.round(preset * 100)}%`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.applyOpacityPreset(preset);
      });
      opacityRow.appendChild(btn);
      this.opacityButtons.push(btn);
    }
    this.menuEl.appendChild(opacityRow);

    const divider = doc.createElement("div");
    divider.className = "hook-card-menu-divider";
    this.menuEl.appendChild(divider);

    this.settingsBtn = doc.createElement("button");
    this.settingsBtn.type = "button";
    this.settingsBtn.className = "hook-card-menu-item";
    this.settingsBtn.setAttribute("data-no-scan", "true");
    this.settingsBtn.setAttribute("data-hook-action", "open-settings");
    this.settingsBtn.setAttribute("role", "menuitem");
    this.settingsBtn.textContent = "Text Hooker Settings…";
    this.menuEl.appendChild(this.settingsBtn);

    // 3. Bottom-right resize handle (data-no-scan="true", BEFORE scannable text)
    this.resizeEl = doc.createElement("div");
    this.resizeEl.className = "hook-card-resize";
    this.resizeEl.setAttribute("data-no-scan", "true");
    this.resizeEl.setAttribute("data-hook-action", "resize");
    this.resizeEl.setAttribute("role", "separator");
    this.resizeEl.setAttribute("aria-label", "Resize hook card");

    // 4. Optional separated speaker badge (data-no-scan="true", BEFORE scannable text)
    this.speakerEl = doc.createElement("div");
    this.speakerEl.className = "hook-card-speaker";
    this.speakerEl.setAttribute("data-no-scan", "true");
    this.speakerEl.hidden = true;

    // 5. Scannable dialogue text container (MUST be LAST child in .hook-card DOM order)
    this.textEl = doc.createElement("div");
    this.textEl.className = "hook-card-text";
    this.textEl.lang = "ja";

    this.cardEl.appendChild(this.barEl);
    this.cardEl.appendChild(this.menuEl);
    this.cardEl.appendChild(this.resizeEl);
    this.cardEl.appendChild(this.speakerEl);
    this.cardEl.appendChild(this.textEl);
    this.stageEl.appendChild(this.cardEl);

    this.handleWindowPointerMove = (e: PointerEvent) => {
      this.onDragPointerMove(e);
    };
    this.handleWindowPointerUp = (e: PointerEvent) => {
      this.onDragPointerEnd(e);
    };
    this.handleDocumentPointerDown = (e: PointerEvent) => {
      if (!this.menuOpen) return;
      const target = e.target as Node | null;
      if (
        target &&
        (this.menuEl.contains(target) || this.menuBtn.contains(target))
      ) {
        return;
      }
      this.setMenuOpen(false);
    };
    this.handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && this.menuOpen) {
        e.preventDefault();
        this.setMenuOpen(false);
      }
    };

    this.attachListeners();
  }

  isVisible(): boolean {
    return this.cardVisible;
  }

  isOutsideGameBounds(): boolean {
    return this.outsideGameBounds;
  }

  isChromeVisible(): boolean {
    return this.cardEl.getAttribute("data-chrome-visible") === "true";
  }

  isMenuOpen(): boolean {
    return this.menuOpen;
  }

  getCardElement(): HTMLDivElement {
    return this.cardEl;
  }

  getTextElement(): HTMLDivElement {
    return this.textEl;
  }

  getCardPixelRect(): OverlayPixelRect | null {
    if (!this.cardVisible) return null;
    return { ...this.currentCardRect };
  }

  getActiveMatch(): HookCardAppliedMatch | null {
    return this.activeMatch ? { ...this.activeMatch } : null;
  }

  getLastHitForTarget(targetId: string): HookCardHitTestResult | null {
    if (this.lastHoverHit && this.lastHoverHit.targetId === targetId) {
      return this.lastHoverHit;
    }
    const rowMatch = /^hook-card-row-(\d+)$/.exec(targetId);
    if (rowMatch) {
      const rowIndex = Number(rowMatch[1]);
      const row = this.renderedRows[rowIndex];
      if (row) {
        return this.buildHitAt(row.startCharOffset);
      }
    }
    if (targetId === "hook-card" || targetId === "hook-card-text") {
      return this.buildHitAt(0);
    }
    return null;
  }

  setLookupKeyHeld(held: boolean): void {
    if (this.disposed) return;
    if (this.lookupKeyHeld === held) return;
    this.lookupKeyHeld = held;
    if (this.lastInput) {
      this.syncVisibilityAndChrome(this.lastInput.snapshot.visible);
    } else {
      this.syncChromeState();
    }
  }

  setHoveredTargetId(targetId: string | null): void {
    if (this.disposed) return;
    for (const row of this.renderedRows) {
      if (targetId !== null && row.targetId === targetId) {
        row.rowEl.setAttribute("data-hover", "true");
      } else {
        row.rowEl.removeAttribute("data-hover");
      }
    }
  }

  setMenuOpen(open: boolean): void {
    if (this.disposed) return;
    if (this.menuOpen === open) return;
    this.menuOpen = open;
    this.menuEl.hidden = !open;
    this.menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    this.syncChromeState();
    this.syncHitAttributes();
    this.callbacks.onDomMutated?.();
  }

  update(input: HookCardUpdateInput): void {
    if (this.disposed) return;
    this.lastInput = input;

    const { snapshot } = input;
    const { config } = snapshot;

    if (input.lookupKeyHeld !== undefined) {
      this.lookupKeyHeld = input.lookupKeyHeld;
    }
    this.shiftGateSupported = snapshot.platform.shiftGateSupported !== false;
    this.showCardMode = config.showCard ?? "always";
    this.cardLook = config.cardLook ?? "theme";
    this.effectiveAutoAlign = resolveEffectiveAutoAlign(config);
    this.effectiveClickThrough = resolveEffectiveClickThrough(config);
    this.hoverLookupEnabled = resolveHoverLookupEnabled(
      config,
      snapshot.platform,
    );
    this.currentOpacity = clamp(config.opacity ?? 0.9, 0.4, 1);

    const { width: vpW, height: vpH } = this.resolveContainerSize(
      input.viewportWidth,
      input.viewportHeight,
    );
    this.viewportWidth = vpW;
    this.viewportHeight = vpH;

    this.gameBounds =
      input.gameBounds !== undefined
        ? input.gameBounds
        : (snapshot.platform.bounds ?? null);
    this.overlayOrigin = input.overlayOrigin ?? { x: 0, y: 0 };

    const rows = resolveDialogueRows(
      snapshot,
      input.text,
      input.rows,
      this.effectiveAutoAlign,
    );
    this.currentRows = rows;
    this.currentMargins = input.rowCellMargins ?? null;
    this.currentSentence = rows.join("");
    this.currentSentenceChars = Array.from(this.currentSentence);

    const snapshotSpeaker = (
      snapshot as OverlayStateSnapshot & { currentSpeaker?: string | null }
    ).currentSpeaker;
    const rawSpeaker = (input.speaker ?? snapshotSpeaker ?? "").trim();
    const showSpeaker =
      rawSpeaker.length > 0 && config.separateSpeakerNames !== false;
    if (showSpeaker) {
      this.speakerEl.textContent = rawSpeaker;
      this.speakerEl.hidden = false;
    } else {
      this.speakerEl.textContent = "";
      this.speakerEl.hidden = true;
    }

    // Apply stage & card appearance tokens
    const highlightColor = config.highlightColor ?? "#facc15";
    const highlightOpacity = clamp(config.highlightOpacity ?? 0.32, 0, 1);
    const outlineWord = config.outlineLookedUpWord ?? true;
    const debugOverlay = config.debugOverlay ?? false;

    this.stageEl.setAttribute(
      "data-outline-word",
      outlineWord ? "true" : "false",
    );
    this.stageEl.setAttribute(
      "data-highlight-off",
      highlightOpacity <= 0 ? "true" : "false",
    );
    this.stageEl.setAttribute(
      "data-debug-overlay",
      debugOverlay ? "true" : "false",
    );
    this.stageEl.style.setProperty("--kyaru-highlight-color", highlightColor);
    this.stageEl.style.setProperty(
      "--kyaru-highlight-opacity",
      String(highlightOpacity),
    );
    this.stageEl.style.setProperty(
      "--kyaru-hook-card-opacity",
      String(this.currentOpacity),
    );

    this.cardEl.setAttribute("data-card-look", this.cardLook);
    this.cardEl.setAttribute(
      "data-auto-align",
      this.effectiveAutoAlign ? "true" : "false",
    );
    this.cardEl.style.setProperty(
      "--kyaru-hook-card-opacity",
      String(this.currentOpacity),
    );

    const surface = resolveCardSurface(snapshot, input.surface);
    const tone: "light" | "dark" = surface?.textTone ?? "light";
    this.cardEl.setAttribute("data-tone", tone);
    if (surface) {
      this.cardEl.style.setProperty("--surface-top", surface.topHex);
      this.cardEl.style.setProperty("--surface-bottom", surface.bottomHex);
    } else {
      this.cardEl.style.removeProperty("--surface-top");
      this.cardEl.style.removeProperty("--surface-bottom");
    }

    // Compute card geometry & font size unless actively dragging/resizing
    if (!this.dragState) {
      const { rect, fontSizePx } = this.computeGeometry(
        snapshot,
        input,
        vpW,
        vpH,
      );
      this.currentCardRect = rect;
      this.currentFontSizePx = fontSizePx;
      this.applyCardGeometryToDom();
    }

    this.syncOpacityButtons();
    this.syncTextSizeButtons();
    this.renderTextRowsIfChanged();
    this.syncVisibilityAndChrome(snapshot.visible);
  }

  applyMatch(
    charOffset: number,
    matchLength: number,
  ): HookCardAppliedMatch | null {
    if (
      this.disposed ||
      !Number.isFinite(matchLength) ||
      matchLength <= 0 ||
      this.currentSentenceChars.length === 0
    ) {
      this.clearMatch();
      return null;
    }

    const start = clamp(
      Math.floor(charOffset),
      0,
      this.currentSentenceChars.length - 1,
    );
    const len = Math.min(
      Math.floor(matchLength),
      this.currentSentenceChars.length - start,
    );
    if (len <= 0) {
      this.clearMatch();
      return null;
    }

    const matchedText = this.currentSentenceChars
      .slice(start, start + len)
      .join("");
    this.activeMatch = {
      charOffset: start,
      matchLength: len,
      matchedText,
    };
    this.renderTextRowsIfChanged();
    this.callbacks.onDomMutated?.();
    return { ...this.activeMatch };
  }

  clearMatch(): void {
    if (!this.activeMatch) return;
    this.activeMatch = null;
    this.renderTextRowsIfChanged();
    this.callbacks.onDomMutated?.();
  }

  hitTestPoint(clientX: number, clientY: number): HookCardHitTestResult | null {
    if (
      !this.cardVisible ||
      !Number.isFinite(clientX) ||
      !Number.isFinite(clientY) ||
      this.renderedRows.length === 0
    ) {
      return null;
    }

    const doc = this.stageEl.ownerDocument as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    };

    if (typeof doc.caretPositionFromPoint === "function") {
      const pos = doc.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        const resolved = this.resolveCaretNodeOffset(
          pos.offsetNode,
          pos.offset,
        );
        if (resolved) return resolved;
      }
    }

    if (typeof doc.caretRangeFromPoint === "function") {
      const range = doc.caretRangeFromPoint(clientX, clientY);
      if (range) {
        const resolved = this.resolveCaretNodeOffset(
          range.startContainer,
          range.startOffset,
        );
        if (resolved) return resolved;
      }
    }

    // Check individual `.hook-card-row` rects first (exact glyph bounding boxes,
    // critical for `transparent` mode so empty card background never hits).
    let anyRowHasRect = false;
    for (const row of this.renderedRows) {
      const r = row.rowEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        anyRowHasRect = true;
        if (
          clientX >= r.left &&
          clientX <= r.left + r.width &&
          clientY >= r.top &&
          clientY <= r.top + r.height
        ) {
          const rel = (clientX - r.left) / Math.max(1, r.width);
          const rowCharOffset = clamp(
            Math.floor(rel * Math.max(1, row.chars.length)),
            0,
            Math.max(0, row.chars.length - 1),
          );
          return this.buildHitAt(row.startCharOffset + rowCharOffset);
        }
      }
    }

    if (anyRowHasRect) {
      return null;
    }

    // Fallback to `.hook-card-text` bounding rect when inline row rects are zero
    // (e.g. jsdom with mocked rect on `.hook-card-text`). Never falls back to
    // `.hook-card` background so transparent glyph-only hit-testing stays exact.
    const textRect = this.textEl.getBoundingClientRect();
    if (
      textRect.width > 0 &&
      textRect.height > 0 &&
      clientX >= textRect.left &&
      clientX <= textRect.left + textRect.width &&
      clientY >= textRect.top &&
      clientY <= textRect.top + textRect.height
    ) {
      const rowCount = this.renderedRows.length;
      const relY = (clientY - textRect.top) / Math.max(1, textRect.height);
      const rowIndex = clamp(Math.floor(relY * rowCount), 0, rowCount - 1);
      const row = this.renderedRows[rowIndex];
      const relX = (clientX - textRect.left) / Math.max(1, textRect.width);
      const rowCharOffset = clamp(
        Math.floor(relX * Math.max(1, row.chars.length)),
        0,
        Math.max(0, row.chars.length - 1),
      );
      return this.buildHitAt(row.startCharOffset + rowCharOffset);
    }

    return null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachDragListeners();
    const win = this.stageEl.ownerDocument.defaultView;
    win?.removeEventListener("keydown", this.handleWindowKeyDown);
    this.stageEl.ownerDocument.removeEventListener(
      "pointerdown",
      this.handleDocumentPointerDown,
    );
    this.renderedRows = [];
    this.activeMatch = null;
    this.lastInput = null;
    this.cardEl.remove();
  }

  private attachListeners(): void {
    const doc = this.stageEl.ownerDocument;
    const win = doc.defaultView;
    doc.addEventListener("pointerdown", this.handleDocumentPointerDown);
    win?.addEventListener("keydown", this.handleWindowKeyDown);

    // Top bar drag (ignore clicks on action buttons inside bar)
    this.barEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (this.cardLook === "transparent") return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      this.beginDragInteraction("drag", e);
    });

    // Bottom-right resize handle
    this.resizeEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (this.cardLook === "transparent") return;
      e.preventDefault();
      e.stopPropagation();
      this.beginDragInteraction("resize", e);
    });

    // Text size − / + buttons
    this.smallerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.stepTextSize(-1);
    });
    this.largerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.stepTextSize(1);
    });

    // Mine button
    this.mineBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onMineLine?.();
    });

    // ⋯ menu toggle
    this.menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setMenuOpen(!this.menuOpen);
    });

    // "Text Hooker Settings…" item
    this.settingsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setMenuOpen(false);
      this.callbacks.onOpenSettings?.();
    });

    // Scannable text hover & click lookup
    this.textEl.addEventListener("mousemove", (e) => {
      const hit = this.hitTestPoint(e.clientX, e.clientY);
      if (hit) {
        this.lastHoverHit = hit;
        this.callbacks.onPointerTargetChange?.(hit.targetId, hit);
      }
    });

    this.textEl.addEventListener("mouseenter", (e) => {
      const hit =
        this.hitTestPoint(e.clientX, e.clientY) ??
        this.resolveHitFromEventTarget(e.target);
      if (hit) {
        this.lastHoverHit = hit;
        this.callbacks.onPointerTargetChange?.(hit.targetId, hit);
      }
    });

    this.textEl.addEventListener("mouseleave", () => {
      this.lastHoverHit = null;
      this.callbacks.onPointerTargetChange?.(null, null);
    });

    this.textEl.addEventListener("click", (e) => {
      if (!this.canAcceptTextClick()) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-no-scan="true"]')) return;
      // In transparent mode, ignore clicks that did not land on an actual text row/cell.
      if (
        this.cardLook === "transparent" &&
        !target?.closest(".hook-card-row, .hook-card-cell")
      ) {
        return;
      }
      e.stopPropagation();
      const hit =
        this.hitTestPoint(e.clientX, e.clientY) ??
        this.resolveHitFromEventTarget(e.target) ??
        this.lastHoverHit ??
        this.buildHitAt(0);
      if (hit) {
        this.callbacks.onTextLookup?.(hit, e);
      }
    });
  }

  private canAcceptTextClick(): boolean {
    if (this.outsideGameBounds) return true;
    if (this.lookupKeyHeld) return true;
    if (!this.effectiveClickThrough) return true;
    if (this.hoverLookupEnabled) return true;
    return false;
  }

  private beginDragInteraction(
    kind: "drag" | "resize",
    e: PointerEvent,
  ): void {
    const win = this.stageEl.ownerDocument.defaultView;
    if (!win) return;

    this.dragState = {
      kind,
      pointerId: typeof e.pointerId === "number" ? e.pointerId : null,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startRect: { ...this.currentCardRect },
      moved: false,
    };

    const captureTarget = kind === "drag" ? this.barEl : this.resizeEl;
    if (
      typeof captureTarget.setPointerCapture === "function" &&
      this.dragState.pointerId !== null
    ) {
      try {
        captureTarget.setPointerCapture(this.dragState.pointerId);
      } catch {
        // Ignore in jsdom or unsupported environments
      }
    }

    this.cardEl.setAttribute(
      kind === "drag" ? "data-dragging" : "data-resizing",
      "true",
    );
    win.addEventListener("pointermove", this.handleWindowPointerMove);
    win.addEventListener("pointerup", this.handleWindowPointerUp);
    win.addEventListener("pointercancel", this.handleWindowPointerUp);
    this.syncChromeState();
  }

  private onDragPointerMove(e: PointerEvent): void {
    const state = this.dragState;
    if (!state) return;
    if (
      state.pointerId !== null &&
      typeof e.pointerId === "number" &&
      e.pointerId !== state.pointerId
    ) {
      return;
    }

    const dx = e.clientX - state.startClientX;
    const dy = e.clientY - state.startClientY;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      state.moved = true;
    }

    const maxW = Math.max(MIN_HOOK_CARD_WIDTH_PX, this.viewportWidth);
    const maxH = Math.max(MIN_HOOK_CARD_HEIGHT_PX, this.viewportHeight);

    if (state.kind === "drag") {
      const nextX = clamp(
        state.startRect.x + dx,
        0,
        Math.max(0, maxW - state.startRect.width),
      );
      const nextY = clamp(
        state.startRect.y + dy,
        0,
        Math.max(0, maxH - state.startRect.height),
      );
      this.currentCardRect = {
        x: roundPx(nextX),
        y: roundPx(nextY),
        width: state.startRect.width,
        height: state.startRect.height,
      };
    } else {
      const nextWidth = clamp(
        state.startRect.width + dx,
        MIN_HOOK_CARD_WIDTH_PX,
        Math.max(MIN_HOOK_CARD_WIDTH_PX, maxW - state.startRect.x),
      );
      const nextHeight = clamp(
        state.startRect.height + dy,
        MIN_HOOK_CARD_HEIGHT_PX,
        Math.max(MIN_HOOK_CARD_HEIGHT_PX, maxH - state.startRect.y),
      );
      this.currentCardRect = {
        x: state.startRect.x,
        y: state.startRect.y,
        width: roundPx(nextWidth),
        height: roundPx(nextHeight),
      };
    }

    this.applyCardGeometryToDom();
    this.syncOutsideGameBounds();
    this.syncChromeState();
    this.callbacks.onDomMutated?.();
  }

  private onDragPointerEnd(e: PointerEvent): void {
    const state = this.dragState;
    if (!state) return;
    if (
      state.pointerId !== null &&
      typeof e.pointerId === "number" &&
      e.pointerId !== state.pointerId
    ) {
      return;
    }

    const kind = state.kind;
    const moved = state.moved;
    this.dragState = null;
    this.detachDragListeners();
    this.cardEl.removeAttribute("data-dragging");
    this.cardEl.removeAttribute("data-resizing");

    if (moved) {
      this.effectiveAutoAlign = false;
      this.cardEl.setAttribute("data-auto-align", "false");
      this.syncOutsideGameBounds();
      this.syncChromeState();

      const norm = pixelRectToNormalized(
        this.currentCardRect,
        this.viewportWidth,
        this.viewportHeight,
      );
      this.callbacks.onCardRectCommit?.(norm);
      this.callbacks.onConfigPatch?.(
        {
          autoAlign: false,
          cardRectNorm: norm,
        },
        { reason: kind },
      );
    } else {
      this.syncChromeState();
    }
    this.callbacks.onDomMutated?.();
  }

  private detachDragListeners(): void {
    const win = this.stageEl.ownerDocument.defaultView;
    if (!win) return;
    win.removeEventListener("pointermove", this.handleWindowPointerMove);
    win.removeEventListener("pointerup", this.handleWindowPointerUp);
    win.removeEventListener("pointercancel", this.handleWindowPointerUp);
  }

  private stepTextSize(direction: -1 | 1): void {
    if (this.cardLook === "transparent") return;
    const next = stepHookCardFontSize(this.currentFontSizePx, direction);
    this.currentFontSizePx = next.fontSizePx;
    this.effectiveAutoAlign = false;
    this.cardEl.setAttribute("data-auto-align", "false");
    this.cardEl.style.fontSize = `${next.fontSizePx}px`;
    this.syncTextSizeButtons();
    this.callbacks.onConfigPatch?.(
      {
        autoAlign: false,
        fontSizePx: next.fontSizePx,
      },
      { reason: "text_size", textSize: next.textSize },
    );
    this.callbacks.onDomMutated?.();
  }

  private applyOpacityPreset(preset: number): void {
    const clamped = clamp(preset, 0.4, 1);
    this.currentOpacity = clamped;
    this.stageEl.style.setProperty("--kyaru-hook-card-opacity", String(clamped));
    this.cardEl.style.setProperty("--kyaru-hook-card-opacity", String(clamped));
    this.syncOpacityButtons();
    this.callbacks.onConfigPatch?.({ opacity: clamped }, { reason: "opacity" });
    this.callbacks.onDomMutated?.();
  }

  private syncOpacityButtons(): void {
    for (const btn of this.opacityButtons) {
      const val = Number(btn.getAttribute("data-hook-opacity"));
      const active = Math.abs(val - this.currentOpacity) < 0.03;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  private syncTextSizeButtons(): void {
    const isTransparent = this.cardLook === "transparent";
    const size = textSizeForFontSizePx(this.currentFontSizePx);
    this.smallerBtn.disabled = isTransparent || size === "small";
    this.largerBtn.disabled = isTransparent || size === "larger";
  }

  private syncVisibilityAndChrome(overlayVisible: boolean): void {
    const showCardAllowed = resolveShowCardVisible(
      this.showCardMode,
      this.lookupKeyHeld,
      this.shiftGateSupported,
    );
    const hasDialogue = this.currentSentence.length > 0;
    const nextVisible = overlayVisible && showCardAllowed && hasDialogue;

    const visibilityChanged = nextVisible !== this.cardVisible;
    this.cardVisible = nextVisible;

    if (!nextVisible) {
      this.stageEl.style.display = "none";
      if (this.menuOpen) {
        this.menuOpen = false;
        this.menuEl.hidden = true;
        this.menuBtn.setAttribute("aria-expanded", "false");
      }
      this.outsideGameBounds = false;
      this.cardEl.setAttribute("data-outside-game", "false");
      this.cardEl.setAttribute("data-chrome-visible", "false");
      this.syncHitAttributes();
      if (visibilityChanged) {
        this.callbacks.onDomMutated?.();
      }
      return;
    }

    this.stageEl.style.display = "block";
    this.syncOutsideGameBounds();
    this.syncChromeState();
    this.syncHitAttributes();
    if (visibilityChanged) {
      this.callbacks.onDomMutated?.();
    }
  }

  private syncOutsideGameBounds(): void {
    const nextOutside =
      this.cardVisible &&
      isCardOutsideGameBounds(
        this.currentCardRect,
        this.gameBounds,
        this.overlayOrigin,
      );
    this.outsideGameBounds = nextOutside;
    this.cardEl.setAttribute(
      "data-outside-game",
      nextOutside ? "true" : "false",
    );
  }

  private syncChromeState(): void {
    const visible =
      this.cardVisible &&
      (this.lookupKeyHeld ||
        this.menuOpen ||
        this.outsideGameBounds ||
        this.dragState !== null);
    this.cardEl.setAttribute("data-chrome-visible", visible ? "true" : "false");
    this.syncHitAttributes();
  }

  private syncHitAttributes(): void {
    if (!this.cardVisible) {
      this.cardEl.removeAttribute("data-overlay-hit");
      this.barEl.removeAttribute("data-overlay-hit");
      this.menuEl.removeAttribute("data-overlay-hit");
      this.resizeEl.removeAttribute("data-overlay-hit");
      for (const row of this.renderedRows) {
        row.rowEl.removeAttribute("data-overlay-hit");
      }
      return;
    }

    const chromeVisible =
      this.cardEl.getAttribute("data-chrome-visible") === "true";

    if (this.cardLook === "transparent") {
      // Glyph-only hit markers: card box itself NEVER registers a hit rect.
      this.cardEl.removeAttribute("data-overlay-hit");
      for (const row of this.renderedRows) {
        row.rowEl.setAttribute("data-overlay-hit", row.targetId);
      }
      this.resizeEl.removeAttribute("data-overlay-hit");
    } else {
      this.cardEl.setAttribute("data-overlay-hit", "hook-card");
      for (const row of this.renderedRows) {
        row.rowEl.removeAttribute("data-overlay-hit");
      }
      if (chromeVisible) {
        this.resizeEl.setAttribute("data-overlay-hit", "hook-card-resize");
      } else {
        this.resizeEl.removeAttribute("data-overlay-hit");
      }
    }

    if (chromeVisible) {
      this.barEl.setAttribute("data-overlay-hit", "hook-card-bar");
    } else {
      this.barEl.removeAttribute("data-overlay-hit");
    }

    if (this.menuOpen) {
      this.menuEl.setAttribute("data-overlay-hit", "hook-card-menu");
    } else {
      this.menuEl.removeAttribute("data-overlay-hit");
    }
  }

  private resolveContainerSize(
    viewportWidth?: number,
    viewportHeight?: number,
  ): { width: number; height: number } {
    const winW =
      typeof window !== "undefined" && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
    const winH =
      typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerHeight
        : 720;

    const width =
      viewportWidth && viewportWidth > 0
        ? viewportWidth
        : this.stageEl.clientWidth > 0
          ? this.stageEl.clientWidth
          : winW;
    const height =
      viewportHeight && viewportHeight > 0
        ? viewportHeight
        : this.stageEl.clientHeight > 0
          ? this.stageEl.clientHeight
          : winH;

    return { width, height };
  }

  private resolveLetterboxViewport(
    snapshot: OverlayStateSnapshot,
    containerW: number,
    containerH: number,
  ): LetterboxViewport {
    let sourceW =
      snapshot.ocrFrameWidth && snapshot.ocrFrameWidth > 0
        ? snapshot.ocrFrameWidth
        : 0;
    let sourceH =
      snapshot.ocrFrameHeight && snapshot.ocrFrameHeight > 0
        ? snapshot.ocrFrameHeight
        : 0;

    if (sourceW <= 0 || sourceH <= 0) {
      let maxRight = containerW;
      let maxBottom = containerH;
      for (const s of snapshot.alignedSpans) {
        if (s.width > 1 || s.height > 1 || s.x > 1 || s.y > 1) {
          maxRight = Math.max(maxRight, s.x + s.width);
          maxBottom = Math.max(maxBottom, s.y + s.height);
        }
      }
      sourceW = maxRight;
      sourceH = maxBottom;
    }

    return computeLetterboxViewport(sourceW, sourceH, containerW, containerH);
  }

  private computeGeometry(
    snapshot: OverlayStateSnapshot,
    input: HookCardUpdateInput,
    vpW: number,
    vpH: number,
  ): { rect: OverlayPixelRect; fontSizePx: number } {
    const configFontPx = clamp(
      Math.round(snapshot.config.fontSizePx || 24),
      12,
      72,
    );

    if (this.effectiveAutoAlign) {
      if (
        input.alignedRect &&
        input.alignedRect.width > 0 &&
        input.alignedRect.height > 0
      ) {
        const alignedFontPx =
          input.alignedFontSizePx && input.alignedFontSizePx > 0
            ? clamp(Math.round(input.alignedFontSizePx), 12, 72)
            : configFontPx;
        return {
          rect: { ...input.alignedRect },
          fontSizePx: alignedFontPx,
        };
      }

      if (snapshot.alignedSpans.length > 0) {
        const vp = this.resolveLetterboxViewport(snapshot, vpW, vpH);
        const mapped = snapshot.alignedSpans
          .map((span) => mapOcrLineToViewport(span, vp))
          .filter((r) => r.width > 0 && r.height > 0);
        if (mapped.length > 0) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          const heights: number[] = [];
          for (const r of mapped) {
            minX = Math.min(minX, r.x);
            minY = Math.min(minY, r.y);
            maxX = Math.max(maxX, r.x + r.width);
            maxY = Math.max(maxY, r.y + r.height);
            heights.push(r.height);
          }
          const padX = this.cardLook === "transparent" ? 0 : 8;
          const padY = this.cardLook === "transparent" ? 0 : 4;
          const rect: OverlayPixelRect = {
            x: roundPx(Math.max(0, minX - padX)),
            y: roundPx(Math.max(0, minY - padY)),
            width: roundPx(Math.max(24, maxX - minX + padX * 2)),
            height: roundPx(Math.max(20, maxY - minY + padY * 2)),
          };
          const alignedFontPx =
            input.alignedFontSizePx && input.alignedFontSizePx > 0
              ? clamp(Math.round(input.alignedFontSizePx), 12, 72)
              : clamp(Math.round(computeLowerMedian(heights) || configFontPx), 12, 72);
          return { rect, fontSizePx: alignedFontPx };
        }
      }
    }

    const norm = snapshot.config.cardRectNorm ?? {
      x: 0.1,
      y: 0.74,
      width: 0.8,
      height: 0.2,
    };
    const width = Math.max(
      MIN_HOOK_CARD_WIDTH_PX,
      roundPx(norm.width * vpW),
    );
    const height = Math.max(
      MIN_HOOK_CARD_HEIGHT_PX,
      roundPx(norm.height * vpH),
    );
    const x = roundPx(clamp(norm.x * vpW, 0, Math.max(0, vpW - width)));
    const y = roundPx(clamp(norm.y * vpH, 0, Math.max(0, vpH - height)));

    return {
      rect: { x, y, width, height },
      fontSizePx: configFontPx,
    };
  }

  private applyCardGeometryToDom(): void {
    this.cardEl.style.left = `${this.currentCardRect.x}px`;
    this.cardEl.style.top = `${this.currentCardRect.y}px`;
    this.cardEl.style.width = `${this.currentCardRect.width}px`;
    this.cardEl.style.minHeight = `${this.currentCardRect.height}px`;
    this.cardEl.style.fontSize = `${this.currentFontSizePx}px`;
  }

  private renderTextRowsIfChanged(): void {
    const signature = JSON.stringify({
      rows: this.currentRows,
      margins: this.currentMargins,
      match: this.activeMatch
        ? [this.activeMatch.charOffset, this.activeMatch.matchLength]
        : null,
    });

    if (signature === this.lastTextSignature) {
      return;
    }
    this.lastTextSignature = signature;

    const doc = this.stageEl.ownerDocument;
    this.textEl.textContent = "";
    this.renderedRows = [];

    const matchStart = this.activeMatch ? this.activeMatch.charOffset : -1;
    const matchEnd = this.activeMatch
      ? this.activeMatch.charOffset + this.activeMatch.matchLength
      : -1;

    let globalCharOffset = 0;

    for (let rowIndex = 0; rowIndex < this.currentRows.length; rowIndex += 1) {
      const rowText = this.currentRows[rowIndex];
      const chars = Array.from(rowText);
      const rowMargins = this.currentMargins?.[rowIndex] ?? null;
      const targetId = `hook-card-row-${rowIndex}`;

      const rowEl = doc.createElement("span");
      rowEl.className = "hook-card-row";
      rowEl.setAttribute("data-row-index", String(rowIndex));
      rowEl.setAttribute("data-overlay-target-id", targetId);

      const startCharOffset = globalCharOffset;

      let plainBuffer = "";
      let plainInMatch = false;

      const flushPlain = () => {
        if (!plainBuffer) return;
        if (plainInMatch) {
          const matchSpan = doc.createElement("span");
          matchSpan.className = "hook-card-match";
          matchSpan.appendChild(doc.createTextNode(plainBuffer));
          rowEl.appendChild(matchSpan);
        } else {
          rowEl.appendChild(doc.createTextNode(plainBuffer));
        }
        plainBuffer = "";
      };

      for (let charIdx = 0; charIdx < chars.length; charIdx += 1) {
        const ch = chars[charIdx];
        const absIdx = globalCharOffset + charIdx;
        const inMatch =
          matchStart >= 0 && absIdx >= matchStart && absIdx < matchEnd;
        const margin = rowMargins?.[charIdx] ?? null;
        const isCurly = HOOK_CARD_CURLY_QUOTES.has(ch);
        const hasNonZeroMargin =
          margin !== null &&
          ((Number.isFinite(margin.left) && Math.abs(margin.left) > 1e-3) ||
            (Number.isFinite(margin.right) && Math.abs(margin.right) > 1e-3));

        if (isCurly || hasNonZeroMargin) {
          flushPlain();
          const cellEl = doc.createElement("span");
          cellEl.className = inMatch
            ? "hook-card-cell hook-card-match"
            : "hook-card-cell";
          if (isCurly) {
            cellEl.setAttribute("data-curly-quote", "true");
          }
          if (margin && Number.isFinite(margin.left) && Math.abs(margin.left) > 1e-3) {
            cellEl.style.marginLeft = `${roundPx(margin.left)}px`;
          }
          if (
            margin &&
            Number.isFinite(margin.right) &&
            Math.abs(margin.right) > 1e-3
          ) {
            cellEl.style.marginRight = `${roundPx(margin.right)}px`;
          }
          cellEl.appendChild(doc.createTextNode(ch));
          rowEl.appendChild(cellEl);
        } else {
          if (plainBuffer.length > 0 && plainInMatch !== inMatch) {
            flushPlain();
          }
          plainInMatch = inMatch;
          plainBuffer += ch;
        }
      }

      flushPlain();

      this.textEl.appendChild(rowEl);
      this.renderedRows.push({
        rowIndex,
        targetId,
        text: rowText,
        chars,
        startCharOffset,
        rowEl,
      });

      globalCharOffset += chars.length;
    }

    this.syncHitAttributes();
    this.callbacks.onDomMutated?.();
  }

  private resolveCaretNodeOffset(
    node: Node | null,
    utf16Offset: number,
  ): HookCardHitTestResult | null {
    if (!node) return null;
    const parentEl =
      node.nodeType === Node.ELEMENT_NODE
        ? (node as Element)
        : node.parentElement;
    if (!parentEl || !this.textEl.contains(parentEl)) return null;
    if (parentEl.closest('[data-no-scan="true"]')) return null;

    const walker = this.stageEl.ownerDocument.createTreeWalker(
      this.textEl,
      NodeFilter.SHOW_TEXT,
    );
    let prefixUtf16 = 0;
    let found = false;
    let cur = walker.nextNode();
    while (cur) {
      if (cur === node) {
        prefixUtf16 += clamp(utf16Offset, 0, (cur.nodeValue ?? "").length);
        found = true;
        break;
      }
      prefixUtf16 += (cur.nodeValue ?? "").length;
      cur = walker.nextNode();
    }
    if (!found) return null;

    const fullText = this.textEl.textContent ?? this.currentSentence;
    const cpOffset = utf16OffsetToCodePointOffset(fullText, prefixUtf16);
    return this.buildHitAt(cpOffset);
  }

  private resolveHitFromEventTarget(
    target: EventTarget | null,
  ): HookCardHitTestResult | null {
    if (!(target instanceof Element)) return null;
    const rowEl = target.closest(".hook-card-row");
    if (!rowEl || !this.textEl.contains(rowEl)) return null;
    const idxAttr = rowEl.getAttribute("data-row-index");
    if (idxAttr === null) return null;
    const rowIndex = Number(idxAttr);
    const row = this.renderedRows[rowIndex];
    if (!row) return null;
    return this.buildHitAt(row.startCharOffset);
  }

  private buildHitAt(charOffset: number): HookCardHitTestResult | null {
    if (this.currentSentenceChars.length === 0 || this.renderedRows.length === 0) {
      return null;
    }
    const clampedOffset = clamp(
      Math.floor(charOffset),
      0,
      this.currentSentenceChars.length - 1,
    );

    let matchedRow = this.renderedRows[0];
    for (const row of this.renderedRows) {
      const rowEnd = row.startCharOffset + row.chars.length;
      if (clampedOffset >= row.startCharOffset && clampedOffset < rowEnd) {
        matchedRow = row;
        break;
      }
    }

    const rowCharOffset = clamp(
      clampedOffset - matchedRow.startCharOffset,
      0,
      Math.max(0, matchedRow.chars.length - 1),
    );
    const query = this.currentSentenceChars
      .slice(clampedOffset, clampedOffset + DEFAULT_HOOK_SCAN_SLICE_CHARS)
      .join("")
      .trim();

    const range = this.buildRangeAtCodePoint(clampedOffset);

    return {
      targetId: matchedRow.targetId,
      rowIndex: matchedRow.rowIndex,
      charOffset: clampedOffset,
      rowCharOffset,
      query,
      sentence: this.currentSentence,
      range,
    };
  }

  private buildRangeAtCodePoint(cpOffset: number): Range | null {
    const doc = this.stageEl.ownerDocument;
    if (typeof doc.createRange !== "function") return null;

    const walker = doc.createTreeWalker(this.textEl, NodeFilter.SHOW_TEXT);
    let remaining = cpOffset;
    let cur = walker.nextNode();
    while (cur) {
      const nodeText = cur.nodeValue ?? "";
      const nodeChars = Array.from(nodeText);
      if (remaining < nodeChars.length) {
        let startUtf16 = 0;
        for (let i = 0; i < remaining; i += 1) {
          startUtf16 += nodeChars[i].length;
        }
        const endUtf16 = Math.min(
          nodeText.length,
          startUtf16 + nodeChars[remaining].length,
        );
        const r = doc.createRange();
        r.setStart(cur, startUtf16);
        r.setEnd(cur, endUtf16);
        return r;
      }
      remaining -= nodeChars.length;
      cur = walker.nextNode();
    }
    return null;
  }
}
