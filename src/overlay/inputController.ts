import type {
  LookupKey,
  OverlayConfig,
  OverlayPixelRect,
  OverlayPlatformStatus,
  OverlayPointerEvent,
} from "../services/types";

export const DEFAULT_HOVER_DELAY_MS = 220;

export function resolveEffectiveClickThrough(
  config: Pick<OverlayConfig, "clickThrough" | "cardLook" | "ocrLook">,
): boolean {
  if (config.cardLook === "transparent" || config.ocrLook === "transparent") {
    return true;
  }
  return config.clickThrough;
}

export function resolveOverlayAllowClickThrough(
  config: Pick<OverlayConfig, "clickThrough" | "cardLook" | "ocrLook">,
  options?: {
    popupOpen?: boolean;
    cardOutsideGameBounds?: boolean;
  },
): boolean {
  if (options?.popupOpen) return false;
  if (options?.cardOutsideGameBounds) return false;
  return resolveEffectiveClickThrough(config);
}

export function resolveHoverLookupEnabled(
  config: Pick<OverlayConfig, "hoverLookup">,
  platform?: Pick<OverlayPlatformStatus, "shiftGateSupported"> | null,
): boolean {
  if (platform?.shiftGateSupported === false) {
    return true;
  }
  return Boolean(config.hoverLookup);
}

export function shouldShowHintBar(
  config: Pick<OverlayConfig, "showHintBar">,
  platform: Pick<OverlayPlatformStatus, "shiftGateSupported"> | null | undefined,
  hasActiveText: boolean,
): boolean {
  if (!hasActiveText) return false;
  if (platform?.shiftGateSupported === false) return false;
  return config.showHintBar !== false;
}

export function formatLookupKeyLabel(key: LookupKey = "shift"): string {
  switch (key) {
    case "ctrl":
      return "Ctrl";
    case "alt":
      return "Alt";
    case "meta":
      return "Super";
    case "mouse_middle":
      return "Middle Click";
    case "mouse_back":
      return "Mouse Back";
    case "mouse_forward":
      return "Mouse Forward";
    case "shift":
    default:
      return "Shift";
  }
}

export function isPointInRect(
  x: number,
  y: number,
  rect: OverlayPixelRect,
): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= rect.x &&
    y >= rect.y &&
    x < rect.x + rect.width &&
    y < rect.y + rect.height
  );
}

export function collectElementPixelRect(
  el: Element | null | undefined,
): OverlayPixelRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

export interface OverlayInputSnapshot {
  lookupKeyHeld: boolean;
  hoverLookupEnabled: boolean;
  effectiveClickThrough: boolean;
  hoveredTargetId: string | null;
  popupOpen: boolean;
  popupOpenedByHover: boolean;
  /** True when clicking should dismiss an open popup instead of passing through to the game. */
  captureClicksForPopup: boolean;
  /** True when overlay text tokens should be highlighted and clickable. */
  interactiveTextActive: boolean;
  /** True when the Hook Card has been dragged outside the game window's bounds. */
  cardOutsideGameBounds: boolean;
}

export type OverlayClickOutcome =
  | "pass_through"
  | "lookup"
  | "dismiss_popup"
  | "keep_popup";

export interface OverlayInputTimerAdapter {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimerAdapter: OverlayInputTimerAdapter = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface OverlayInputControllerCallbacks {
  onOpenHoverLookup?: (targetId: string) => void;
  onCloseHoverLookup?: () => void;
  onChange?: (snapshot: OverlayInputSnapshot) => void;
}

/**
 * Pure interaction controller implementing Kimochi's click-through, lookup-key
 * gating, synthetic unfocused `data-hover` lighting, hover dwell (with fast-sweep
 * rejection), outside-game-bounds card clicks, and outside-click popup dismissal.
 */
export class OverlayInputController {
  private readonly timers: OverlayInputTimerAdapter;
  private readonly callbacks: OverlayInputControllerCallbacks;

  private lookupKeyHeld = false;
  private hoverLookupEnabled = false;
  private hoverDelayMs = DEFAULT_HOVER_DELAY_MS;
  private effectiveClickThrough = true;
  private cardOutsideGameBounds = false;

  private hoveredTargetId: string | null = null;
  private pointerOverText = false;
  private pointerOverPopup = false;

  private popupOpen = false;
  private popupOpenedByHover = false;

  private dwellTimer: unknown = null;
  private dwellTargetId: string | null = null;
  private closeTimer: unknown = null;

  constructor(
    callbacks: OverlayInputControllerCallbacks = {},
    timers: OverlayInputTimerAdapter = defaultTimerAdapter,
  ) {
    this.callbacks = callbacks;
    this.timers = timers;
  }

  configure(
    config: Pick<
      OverlayConfig,
      "clickThrough" | "cardLook" | "ocrLook" | "hoverLookup" | "hoverDelayMs"
    >,
    platform?: Pick<OverlayPlatformStatus, "shiftGateSupported"> | null,
  ): void {
    const nextHover = resolveHoverLookupEnabled(config, platform);
    const nextDelay = Math.min(
      2000,
      Math.max(50, config.hoverDelayMs ?? DEFAULT_HOVER_DELAY_MS),
    );
    const nextClickThrough = resolveEffectiveClickThrough(config);

    const changed =
      nextHover !== this.hoverLookupEnabled ||
      nextDelay !== this.hoverDelayMs ||
      nextClickThrough !== this.effectiveClickThrough;

    this.hoverLookupEnabled = nextHover;
    this.hoverDelayMs = nextDelay;
    this.effectiveClickThrough = nextClickThrough;

    if (!this.hoverLookupEnabled) {
      this.clearDwellTimer();
    }
    if (changed) {
      this.emitChange();
    }
  }

  getSnapshot(): OverlayInputSnapshot {
    const interactiveTextActive =
      !this.effectiveClickThrough ||
      this.lookupKeyHeld ||
      this.hoverLookupEnabled ||
      this.cardOutsideGameBounds;
    return {
      lookupKeyHeld: this.lookupKeyHeld,
      hoverLookupEnabled: this.hoverLookupEnabled,
      effectiveClickThrough: this.effectiveClickThrough,
      hoveredTargetId: interactiveTextActive ? this.hoveredTargetId : null,
      popupOpen: this.popupOpen,
      popupOpenedByHover: this.popupOpenedByHover,
      captureClicksForPopup: this.popupOpen,
      interactiveTextActive,
      cardOutsideGameBounds: this.cardOutsideGameBounds,
    };
  }

  setLookupKeyHeld(held: boolean): void {
    if (this.lookupKeyHeld === held) return;
    this.lookupKeyHeld = held;
    this.emitChange();
  }

  setCardOutsideGameBounds(outside: boolean): void {
    const next = Boolean(outside);
    if (this.cardOutsideGameBounds === next) return;
    this.cardOutsideGameBounds = next;
    this.emitChange();
  }

  setPopupState(open: boolean, openedByHover = false): void {
    this.popupOpen = open;
    this.popupOpenedByHover = open ? openedByHover : false;
    if (!open) {
      this.pointerOverPopup = false;
      this.clearCloseTimer();
    } else if (!this.popupOpenedByHover) {
      this.clearCloseTimer();
    }
    this.emitChange();
  }

  setPointerOverPopup(over: boolean): void {
    if (this.pointerOverPopup === over) return;
    this.pointerOverPopup = over;
    if (over) {
      this.clearDwellTimer();
      this.clearCloseTimer();
    } else {
      this.maybeScheduleHoverClose();
    }
    this.emitChange();
  }

  handlePointerFeed(
    ev: OverlayPointerEvent,
    targetIdAtPoint: string | null,
    overPopup: boolean,
  ): void {
    const prevKeyHeld = this.lookupKeyHeld;
    const prevOverPopup = this.pointerOverPopup;
    const prevTarget = this.hoveredTargetId;
    this.lookupKeyHeld = ev.lookupKeyHeld;
    this.setPointerOverPopup(overPopup);
    this.handlePointerTarget(targetIdAtPoint);
    if (
      prevKeyHeld !== this.lookupKeyHeld &&
      prevOverPopup === this.pointerOverPopup &&
      prevTarget === this.hoveredTargetId
    ) {
      this.emitChange();
    }
  }

  handlePointerTarget(targetId: string | null): void {
    const nextOverText = targetId !== null;
    const prevTarget = this.hoveredTargetId;
    this.hoveredTargetId = targetId;
    this.pointerOverText = nextOverText;

    if (nextOverText) {
      this.clearCloseTimer();
    }

    if (this.hoverLookupEnabled && !this.pointerOverPopup) {
      if (targetId === null) {
        this.clearDwellTimer();
        this.maybeScheduleHoverClose();
      } else if (targetId !== prevTarget || this.dwellTargetId !== targetId) {
        // Fast sweep rejection: moving onto a different token restarts the dwell timer.
        this.clearDwellTimer();
        this.dwellTargetId = targetId;
        this.dwellTimer = this.timers.setTimeout(() => {
          this.dwellTimer = null;
          if (this.hoveredTargetId === targetId && this.hoverLookupEnabled) {
            this.popupOpen = true;
            this.popupOpenedByHover = true;
            this.callbacks.onOpenHoverLookup?.(targetId);
            this.emitChange();
          }
        }, this.hoverDelayMs);
      }
    } else if (targetId === null) {
      this.clearDwellTimer();
      this.maybeScheduleHoverClose();
    }

    if (prevTarget !== targetId) {
      this.emitChange();
    }
  }

  /**
   * Decides how a click should be routed:
   * - If a popup is open and the click is outside the popup -> `dismiss_popup` (consumed, does not reach the game).
   * - If a popup is open and the click is inside the popup -> `keep_popup`.
   * - If clicking on an active text target (or a Hook Card dragged outside the game window's bounds) -> `lookup`.
   * - If click-through is on and lookup key is not held (and hover-lookup is off and card is inside game bounds) -> `pass_through`.
   */
  resolveClick(
    target: "text" | "popup" | "outside",
    options?: { outsideGameBounds?: boolean },
  ): OverlayClickOutcome {
    const outsideGame = Boolean(
      options?.outsideGameBounds ?? this.cardOutsideGameBounds,
    );
    const textInteractive =
      outsideGame ||
      !this.effectiveClickThrough ||
      this.lookupKeyHeld ||
      this.hoverLookupEnabled;

    if (this.popupOpen) {
      if (target === "popup") return "keep_popup";
      if (target === "outside") {
        this.setPopupState(false, false);
        return "dismiss_popup";
      }
      if (target === "text" && textInteractive) {
        return "lookup";
      }
      this.setPopupState(false, false);
      return "dismiss_popup";
    }

    if (target === "text" && textInteractive) {
      return "lookup";
    }

    return "pass_through";
  }

  dispose(): void {
    this.clearDwellTimer();
    this.clearCloseTimer();
  }

  private maybeScheduleHoverClose(): void {
    if (!this.popupOpen || !this.popupOpenedByHover) return;
    if (this.pointerOverText || this.pointerOverPopup) return;
    this.clearCloseTimer();
    this.closeTimer = this.timers.setTimeout(() => {
      this.closeTimer = null;
      if (
        this.popupOpen &&
        this.popupOpenedByHover &&
        !this.pointerOverText &&
        !this.pointerOverPopup
      ) {
        this.popupOpen = false;
        this.popupOpenedByHover = false;
        this.callbacks.onCloseHoverLookup?.();
        this.emitChange();
      }
    }, 100);
  }

  private clearDwellTimer(): void {
    if (this.dwellTimer !== null) {
      this.timers.clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
    this.dwellTargetId = null;
  }

  private clearCloseTimer(): void {
    if (this.closeTimer !== null) {
      this.timers.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private emitChange(): void {
    this.callbacks.onChange?.(this.getSnapshot());
  }
}
