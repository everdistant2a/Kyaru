import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type Ref,
} from "react";
import { BookOpen, X } from "lucide-react";
import {
  DictionaryPopup,
  type DictionaryPopupControllerProps,
  type DictionaryPopupHandle,
} from "../dictionary/DictionaryPopup";
import type {
  AppServices,
  DictionaryEntry,
  LookupKey,
  OverlayPixelRect,
} from "../services/types";
import "./overlay-popup.css";

export const MAX_OVERLAY_POPUP_DEPTH = 5;

export interface OverlayPopupEntry {
  id: string;
  query: string;
  sentence: string;
  anchorRect: OverlayPixelRect;
  lineId?: string | null;
  openedByHover?: boolean;
}

export interface OverlayDictionaryStackProps {
  services: AppServices;
  entries: OverlayPopupEntry[];
  workUid?: string | null;
  currentLineId?: string | null;
  dictionaryOpacity: number;
  lookupKey: LookupKey;
  lookupKeyHeld: boolean;
  hoverLookup: boolean;
  hoverDelayMs?: number;
  viewportWidth: number;
  viewportHeight: number;
  onPushChild: (parentIndex: number, child: Omit<OverlayPopupEntry, "id">) => void;
  onFocusLevel: (index: number) => void;
  onPopTop: () => void;
  onCloseAll: () => void;
  onPointerOverPopupChange?: (over: boolean) => void;
  onLayoutChange?: () => void;
  /** Optional imperative handle forwarded to the top-most DictionaryPopup for O6 controller navigation. */
  topPopupRef?: Ref<DictionaryPopupHandle>;
  /** Optional O6 controller navigation props forwarded to the top-most DictionaryPopup. */
  controller?: DictionaryPopupControllerProps;
}

export type PopupPlacement = "below" | "above" | "right" | "left";

export interface AnchoredPopupRectOptions {
  preferredWidth?: number;
  preferredHeight?: number;
  minWidth?: number;
  minHeight?: number;
  margin?: number;
  gap?: number;
  depth?: number;
}

export interface AnchoredPopupRect {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: PopupPlacement;
}

const DEFAULT_PREFERRED_WIDTH = 400;
const DEFAULT_PREFERRED_HEIGHT = 360;
const DEFAULT_MIN_WIDTH = 220;
const DEFAULT_MIN_HEIGHT = 180;
const DEFAULT_MARGIN = 12;
const DEFAULT_GAP = 8;
const MIN_USABLE_SIDE_PX = 40;

let overlayPopupIdSeq = 0;

export function createOverlayPopupId(): string {
  overlayPopupIdSeq += 1;
  return `overlay-popup-${overlayPopupIdSeq}`;
}

export function clampOverlayDictionaryOpacity(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0.96;
  return Math.min(1, Math.max(0.1, value));
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function rectIntersectionArea(
  a: { left: number; top: number; width: number; height: number },
  b: { left: number; top: number; width: number; height: number },
): number {
  const overlapW = Math.max(
    0,
    Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left),
  );
  const overlapH = Math.max(
    0,
    Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top),
  );
  return overlapW * overlapH;
}

/**
 * Computes a viewport-clamped, non-obscuring floating popup rectangle anchored
 * beside `anchorRect`. Evaluates `below` -> `above` -> `right` -> `left`
 * (preferring comfortable vertical room, flipping vertically when near edges,
 * falling back to horizontal sides when vertical room is tight, and only
 * overlapping `anchorRect` in impossibly small viewports where it minimizes
 * overlap while staying strictly inside the viewport).
 */
export function computeAnchoredPopupRect(
  anchorRect: OverlayPixelRect,
  viewportWidth: number,
  viewportHeight: number,
  options: AnchoredPopupRectOptions = {},
): AnchoredPopupRect {
  const vw =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const vh =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 720;

  const requestedMargin =
    options.margin !== undefined && Number.isFinite(options.margin)
      ? Math.max(0, options.margin)
      : DEFAULT_MARGIN;
  const margin =
    vw > requestedMargin * 2 + 40 && vh > requestedMargin * 2 + 40
      ? requestedMargin
      : Math.max(0, Math.min(requestedMargin, Math.floor(Math.min(vw, vh) / 8)));

  const gap =
    options.gap !== undefined && Number.isFinite(options.gap)
      ? Math.max(0, options.gap)
      : DEFAULT_GAP;

  const availW = Math.max(1, Math.floor(vw - margin * 2));
  const availH = Math.max(1, Math.floor(vh - margin * 2));

  const preferredW =
    options.preferredWidth !== undefined && Number.isFinite(options.preferredWidth)
      ? Math.max(1, options.preferredWidth)
      : DEFAULT_PREFERRED_WIDTH;
  const preferredH =
    options.preferredHeight !== undefined &&
    Number.isFinite(options.preferredHeight)
      ? Math.max(1, options.preferredHeight)
      : DEFAULT_PREFERRED_HEIGHT;
  const minW =
    options.minWidth !== undefined && Number.isFinite(options.minWidth)
      ? Math.max(1, options.minWidth)
      : DEFAULT_MIN_WIDTH;
  const minH =
    options.minHeight !== undefined && Number.isFinite(options.minHeight)
      ? Math.max(1, options.minHeight)
      : DEFAULT_MIN_HEIGHT;

  const targetW = Math.min(Math.floor(preferredW), availW);
  const targetH = Math.min(Math.floor(preferredH), availH);
  const effMinW = Math.min(Math.floor(minW), availW);
  const effMinH = Math.min(Math.floor(minH), availH);

  const ax = Number.isFinite(anchorRect.x) ? anchorRect.x : vw / 2;
  const ay = Number.isFinite(anchorRect.y) ? anchorRect.y : vh / 2;
  const aw = Number.isFinite(anchorRect.width) ? Math.max(0, anchorRect.width) : 0;
  const ah = Number.isFinite(anchorRect.height) ? Math.max(0, anchorRect.height) : 0;

  const anchorLeft = ax;
  const anchorTop = ay;
  const anchorRight = ax + aw;
  const anchorBottom = ay + ah;

  const makeCandidate = (placement: PopupPlacement): AnchoredPopupRect | null => {
    if (placement === "below") {
      const top = Math.ceil(Math.max(margin, anchorBottom + gap));
      const avail = Math.floor(vh - margin - top);
      if (avail <= 0) return null;
      const width = targetW;
      const maxHeight = Math.min(targetH, avail);
      const left = Math.round(clamp(anchorLeft, margin, vw - margin - width));
      return { left, top, width, maxHeight, placement };
    }
    if (placement === "above") {
      const bottom = Math.floor(Math.min(vh - margin, anchorTop - gap));
      const avail = Math.floor(bottom - margin);
      if (avail <= 0) return null;
      const width = targetW;
      const maxHeight = Math.min(targetH, avail);
      const top = bottom - maxHeight;
      const left = Math.round(clamp(anchorLeft, margin, vw - margin - width));
      return { left, top, width, maxHeight, placement };
    }
    if (placement === "right") {
      const left = Math.ceil(Math.max(margin, anchorRight + gap));
      const avail = Math.floor(vw - margin - left);
      if (avail <= 0) return null;
      const width = Math.min(targetW, avail);
      const maxHeight = targetH;
      const top = Math.round(clamp(anchorTop, margin, vh - margin - maxHeight));
      return { left, top, width, maxHeight, placement };
    }
    // left
    const right = Math.floor(Math.min(vw - margin, anchorLeft - gap));
    const avail = Math.floor(right - margin);
    if (avail <= 0) return null;
    const width = Math.min(targetW, avail);
    const maxHeight = targetH;
    const left = right - width;
    const top = Math.round(clamp(anchorTop, margin, vh - margin - maxHeight));
    return { left, top, width, maxHeight, placement };
  };

  const below = makeCandidate("below");
  const above = makeCandidate("above");
  const right = makeCandidate("right");
  const left = makeCandidate("left");

  // Tier 1: full preferred vertical fit (below -> above)
  if (below && below.maxHeight >= targetH) return below;
  if (above && above.maxHeight >= targetH) return above;

  // Tier 2: comfortable vertical fit (>= effMinH), preferring the taller side (tie -> below)
  const comfortableBelow = below && below.maxHeight >= effMinH ? below : null;
  const comfortableAbove = above && above.maxHeight >= effMinH ? above : null;
  if (comfortableBelow || comfortableAbove) {
    if (comfortableBelow && comfortableAbove) {
      return comfortableBelow.maxHeight >= comfortableAbove.maxHeight
        ? comfortableBelow
        : comfortableAbove;
    }
    return (comfortableBelow ?? comfortableAbove)!;
  }

  // Tier 3: full preferred horizontal fit (right -> left), then comfortable horizontal fit
  if (right && right.width >= targetW) return right;
  if (left && left.width >= targetW) return left;

  const comfortableRight = right && right.width >= effMinW ? right : null;
  const comfortableLeft = left && left.width >= effMinW ? left : null;
  if (comfortableRight || comfortableLeft) {
    if (comfortableRight && comfortableLeft) {
      return comfortableRight.width >= comfortableLeft.width
        ? comfortableRight
        : comfortableLeft;
    }
    return (comfortableRight ?? comfortableLeft)!;
  }

  // Tier 4: any non-overlapping candidate with usable dimensions (largest area, tie -> priority order)
  const usableNonOverlapping = [below, above, right, left].filter(
    (c): c is AnchoredPopupRect =>
      c !== null &&
      c.width >= Math.min(MIN_USABLE_SIDE_PX, availW) &&
      c.maxHeight >= Math.min(MIN_USABLE_SIDE_PX, availH),
  );
  if (usableNonOverlapping.length > 0) {
    let best = usableNonOverlapping[0];
    let bestArea = best.width * best.maxHeight;
    for (let i = 1; i < usableNonOverlapping.length; i += 1) {
      const candidate = usableNonOverlapping[i];
      const area = candidate.width * candidate.maxHeight;
      if (area > bestArea) {
        best = candidate;
        bestArea = area;
      }
    }
    return best;
  }

  // Tier 5: viewport is impossibly tight relative to anchor + popup; clamp inside
  // viewport and pick the edge placement that minimizes overlap with anchorRect.
  const anchorBox = {
    left: anchorLeft,
    top: anchorTop,
    width: aw,
    height: ah,
  };
  const fallbackCandidates: AnchoredPopupRect[] = [
    {
      placement: "below",
      left: Math.round(clamp(anchorLeft, margin, vw - margin - targetW)),
      top: Math.max(margin, vh - margin - targetH),
      width: targetW,
      maxHeight: targetH,
    },
    {
      placement: "above",
      left: Math.round(clamp(anchorLeft, margin, vw - margin - targetW)),
      top: margin,
      width: targetW,
      maxHeight: targetH,
    },
    {
      placement: "right",
      left: Math.max(margin, vw - margin - targetW),
      top: Math.round(clamp(anchorTop, margin, vh - margin - targetH)),
      width: targetW,
      maxHeight: targetH,
    },
    {
      placement: "left",
      left: margin,
      top: Math.round(clamp(anchorTop, margin, vh - margin - targetH)),
      width: targetW,
      maxHeight: targetH,
    },
  ];

  let bestFallback = fallbackCandidates[0];
  let smallestOverlap = rectIntersectionArea(
    {
      left: bestFallback.left,
      top: bestFallback.top,
      width: bestFallback.width,
      height: bestFallback.maxHeight,
    },
    anchorBox,
  );
  for (let i = 1; i < fallbackCandidates.length; i += 1) {
    const candidate = fallbackCandidates[i];
    const overlap = rectIntersectionArea(
      {
        left: candidate.left,
        top: candidate.top,
        width: candidate.width,
        height: candidate.maxHeight,
      },
      anchorBox,
    );
    if (overlap < smallestOverlap) {
      bestFallback = candidate;
      smallestOverlap = overlap;
    }
  }
  return bestFallback;
}

/**
 * Pure stack push helper:
 * - `parentIndex < 0`: replaces the entire stack with `[child]`.
 * - `parentIndex >= 0`: truncates to `0..=parentIndex` and pushes `child`.
 * - Enforces `maxDepth` (default `MAX_OVERLAY_POPUP_DEPTH = 5`): if the parent
 *   is already at the deepest allowed level (`prefix.length >= maxDepth`), the
 *   deepest leaf is replaced so stack length never exceeds `maxDepth`.
 */
export function pushOverlayPopup(
  stack: readonly OverlayPopupEntry[],
  parentIndex: number,
  child: Omit<OverlayPopupEntry, "id"> & { id?: string },
  maxDepth: number = MAX_OVERLAY_POPUP_DEPTH,
): OverlayPopupEntry[] {
  const cap = Math.max(1, Math.floor(maxDepth));
  const entry: OverlayPopupEntry = {
    ...child,
    id:
      child.id && child.id.trim().length > 0
        ? child.id
        : createOverlayPopupId(),
  };

  if (parentIndex < 0) {
    return [entry];
  }

  const clampedParent = Math.min(parentIndex, stack.length - 1);
  const prefix = clampedParent >= 0 ? stack.slice(0, clampedParent + 1) : [];

  if (prefix.length >= cap) {
    return [...prefix.slice(0, cap - 1), entry];
  }

  return [...prefix, entry];
}

/** Removes only the top-most popup from the stack. */
export function popTopOverlayPopup(
  stack: readonly OverlayPopupEntry[],
): OverlayPopupEntry[] {
  if (stack.length === 0) return [];
  return stack.slice(0, -1);
}

/** Focuses popup at `index`, closing any child popups above it. */
export function focusOverlayPopupLevel(
  stack: readonly OverlayPopupEntry[],
  index: number,
): OverlayPopupEntry[] {
  if (index < 0 || stack.length === 0) return [];
  return stack.slice(0, Math.min(stack.length, index + 1));
}

export function OverlayDictionaryStack({
  services,
  entries,
  workUid = null,
  currentLineId = null,
  dictionaryOpacity,
  lookupKey,
  lookupKeyHeld,
  hoverLookup,
  hoverDelayMs,
  viewportWidth,
  viewportHeight,
  onPushChild,
  onFocusLevel,
  onPopTop,
  onCloseAll,
  onPointerOverPopupChange,
  onLayoutChange,
  topPopupRef,
  controller,
}: OverlayDictionaryStackProps) {
  const popupNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const hoveredIdsRef = useRef<Set<string>>(new Set());
  const isPointerOverRef = useRef(false);
  const suppressNextFocusRef = useRef(false);

  const onPopTopRef = useRef(onPopTop);
  onPopTopRef.current = onPopTop;
  const onLayoutChangeRef = useRef(onLayoutChange);
  onLayoutChangeRef.current = onLayoutChange;
  const onPointerOverChangeRef = useRef(onPointerOverPopupChange);
  onPointerOverChangeRef.current = onPointerOverPopupChange;

  const notifyPointerOver = useCallback((nextOver: boolean) => {
    if (isPointerOverRef.current === nextOver) return;
    isPointerOverRef.current = nextOver;
    onPointerOverChangeRef.current?.(nextOver);
  }, []);

  // Reconcile hovered popup IDs when entries change so unmounted popups never leave hover stuck.
  useEffect(() => {
    const activeIds = new Set(entries.map((entry) => entry.id));
    for (const id of Array.from(hoveredIdsRef.current)) {
      if (!activeIds.has(id)) {
        hoveredIdsRef.current.delete(id);
      }
    }
    notifyPointerOver(hoveredIdsRef.current.size > 0);
  }, [entries, notifyPointerOver]);

  // Ensure pointer-over state resets cleanly on unmount.
  useEffect(() => {
    const hoveredIds = hoveredIdsRef.current;
    return () => {
      hoveredIds.clear();
      notifyPointerOver(false);
    };
  }, [notifyPointerOver]);

  // Notify OverlayWindowApp to refresh native OS hit-regions on mount, entries/viewport changes, and element resize.
  useEffect(() => {
    onLayoutChangeRef.current?.();

    if (entries.length === 0 || typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(() => {
      onLayoutChangeRef.current?.();
    });
    for (const entry of entries) {
      const node = popupNodesRef.current.get(entry.id);
      if (node) {
        observer.observe(node);
      }
    }

    return () => {
      observer.disconnect();
    };
  }, [entries, viewportWidth, viewportHeight]);

  // Esc unwinds ONE popup level at a time without leaking to the game or root overlay.
  useEffect(() => {
    if (entries.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onPopTopRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [entries.length]);

  const handlePopupRef = useCallback(
    (id: string) => (node: HTMLDivElement | null) => {
      if (node) {
        popupNodesRef.current.set(id, node);
      } else {
        popupNodesRef.current.delete(id);
      }
    },
    [],
  );

  const handleMouseEnter = useCallback(
    (id: string) => {
      hoveredIdsRef.current.add(id);
      notifyPointerOver(true);
    },
    [notifyPointerOver],
  );

  const handleMouseLeave = useCallback(
    (id: string) => {
      hoveredIdsRef.current.delete(id);
      notifyPointerOver(hoveredIdsRef.current.size > 0);
    },
    [notifyPointerOver],
  );

  if (entries.length === 0) {
    return null;
  }

  const clampedOpacity = clampOverlayDictionaryOpacity(dictionaryOpacity);

  return (
    <>
      {entries.map((entry, index) => {
        const rect = computeAnchoredPopupRect(
          entry.anchorRect,
          viewportWidth,
          viewportHeight,
          { depth: index },
        );
        const isTop = index === entries.length - 1;
        const canNestChild = index + 1 < MAX_OVERLAY_POPUP_DEPTH;
        const resolvedLineId = entry.lineId ?? currentLineId ?? null;

        const handleCloseButtonClick = (
          e: React.MouseEvent<HTMLButtonElement>,
        ) => {
          e.stopPropagation();
          if (isTop) {
            onPopTop();
          } else if (index === 0) {
            onCloseAll();
          } else {
            onFocusLevel(index - 1);
          }
        };

        const handleMineAction = async (dictEntry: DictionaryEntry) => {
          await services.minePlayLine({
            lineId: resolvedLineId,
            expression: dictEntry.headword,
            reading: dictEntry.reading || null,
            includeAudio: true,
            includeScreenshot: true,
          });
        };

        const handleNestedLookup = canNestChild
          ? (req: {
              query: string;
              sentence: string;
              anchorRect: OverlayPixelRect;
              byHover: boolean;
            }) => {
              const cleaned = req.query.trim();
              if (!cleaned) return;
              suppressNextFocusRef.current = true;
              queueMicrotask(() => {
                suppressNextFocusRef.current = false;
              });
              onPushChild(index, {
                query: cleaned,
                sentence: req.sentence,
                anchorRect: req.anchorRect,
                lineId: resolvedLineId,
                openedByHover: req.byHover,
              });
            }
          : undefined;

        return (
          <div
            key={entry.id}
            ref={handlePopupRef(entry.id)}
            role="region"
            aria-label={
              index === 0
                ? "Overlay Dictionary Lookup"
                : `Overlay Dictionary Lookup (Depth ${index + 1})`
            }
            data-overlay-popup="true"
            data-overlay-popup-depth={index}
            data-overlay-popup-placement={rect.placement}
            data-overlay-hit="popup"
            style={
              {
                position: "fixed",
                left: `${rect.left}px`,
                top: `${rect.top}px`,
                width: `${rect.width}px`,
                maxHeight: `${rect.maxHeight}px`,
                zIndex: 40 + index,
                "--kyaru-dict-opacity": String(clampedOpacity),
                opacity: clampedOpacity,
              } as CSSProperties
            }
            onMouseEnter={() => handleMouseEnter(entry.id)}
            onMouseLeave={() => handleMouseLeave(entry.id)}
            onClick={(e) => {
              e.stopPropagation();
              if (suppressNextFocusRef.current) {
                suppressNextFocusRef.current = false;
                return;
              }
              if (!isTop) {
                onFocusLevel(index);
              }
            }}
            className="kyaru-overlay-popup p-3"
          >
            <div className="mb-2 flex shrink-0 items-center justify-between gap-2 text-xs">
              <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-[var(--m3-on-surface)]">
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
                <span lang="ja" className="truncate">
                  {entry.query}
                </span>
                {entries.length > 1 && (
                  <span className="shrink-0 rounded-full bg-[var(--m3-surface-high)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                    {index + 1}/{MAX_OVERLAY_POPUP_DEPTH}
                  </span>
                )}
              </span>
              <button
                type="button"
                aria-label={
                  index === 0
                    ? "Close dictionary lookup"
                    : `Close nested lookup ${index + 1}`
                }
                onClick={handleCloseButtonClick}
                className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="kyaru-overlay-popup-body">
              <DictionaryPopup
                ref={isTop ? topPopupRef : undefined}
                services={services}
                inline
                recordTelemetry
                controller={isTop ? controller : undefined}
                context={{
                  query: entry.query,
                  sentence: entry.sentence,
                  workUid: workUid ?? undefined,
                  source: "kyaru:play_overlay",
                }}
                mineButtonLabel="Mine"
                mineAction={handleMineAction}
                onNestedLookup={handleNestedLookup}
                nestedLookupKey={lookupKey}
                nestedLookupKeyHeld={lookupKeyHeld}
                nestedHoverLookup={hoverLookup}
                nestedHoverDelayMs={hoverDelayMs}
                onLookupResult={() => onLayoutChangeRef.current?.()}
                onClose={isTop ? onPopTop : () => onFocusLevel(index - 1)}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}
