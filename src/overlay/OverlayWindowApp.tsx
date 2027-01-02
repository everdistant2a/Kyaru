import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { AlertTriangle, History, PauseCircle, PlayCircle, X } from "lucide-react";
import type { DictionaryPopupHandle } from "../dictionary/DictionaryPopup";
import { segmentJapaneseForOverlay } from "../play/hookAlign";
import {
  computeLetterboxViewport,
  mapOcrLineToViewport,
} from "../play/ocr/boxes";
import {
  computeRowCellMargins,
  fitHookGlyphGeometry,
  prepareHookDialogueRows,
  type GlyphPiece,
} from "../play/ocr/incremental";
import type {
  AppServices,
  CardLook,
  DictionaryLookupResponse,
  GameModeStyle,
  GamepadFamily,
  LookupKey,
  NormalizedRect,
  OverlayPixelRect,
  OverlayStateSnapshot,
  PlayGamepadEvent,
  ShowCardMode,
} from "../services/types";
import {
  FullScreenLookupView,
  type FullScreenFocusZone,
} from "./FullScreenLookupView";
import { getGamepadGlyphs } from "./gamepadGlyphs";
import { HintBar } from "./HintBar";
import {
  HookCardLayer,
  resolveEffectiveAutoAlign,
  resolveShowCardVisible,
  type HookCardCellMargin,
  type HookCardHitTestResult,
  type HookCardUpdateInput,
} from "./HookCardLayer";
import {
  collectElementPixelRect,
  OverlayInputController,
  resolveEffectiveClickThrough,
  resolveOverlayAllowClickThrough,
  shouldShowHintBar,
  type OverlayInputSnapshot,
} from "./inputController";
import { OcrTextLayer, type OcrHitTestResult } from "./OcrTextLayer";
import {
  clampOverlayDictionaryOpacity,
  createOverlayPopupId,
  focusOverlayPopupLevel,
  OverlayDictionaryStack,
  popTopOverlayPopup,
  pushOverlayPopup,
  type OverlayPopupEntry,
} from "./OverlayDictionaryStack";
import {
  DEFAULT_RADIAL_MENU_CONFIG,
  formatKeyboardEventCombo,
  matchRadialShortcut,
  normalizeRadialMenuConfig,
  normalizeShortcutCombo,
  type RadialSlotId,
} from "./radialConfig";
import {
  RadialMenu,
  type HookThreadOption,
  type RadialMenuHandle,
  type RadialMenuViewMode,
} from "./RadialMenu";
import { ReadAlongBar } from "./ReadAlongBar";
import { VocabMarksLayer, type VocabMarkTerm } from "./VocabMarksLayer";
import {
  buildLookupQueryFromCursor,
  createInitialWordNavState,
  createWordNav,
  getActiveUnit,
  getLineUnits,
  moveFreeCursor,
  stepDirection,
  toggleStepMode,
  type NavDirection,
  type NavLine,
  type WordNavDocument,
  type WordNavState,
} from "./wordNav";
import "./overlay-text.css";
import "./hook-card.css";

export interface OverlayWindowAppProps {
  services: AppServices;
  workUid?: string | null;
}

interface RecentTextItem {
  id: string;
  text: string;
  timestampMs: number;
}
interface PreparedHookLayout {
  updateInput: HookCardUpdateInput;
  dialogueText: string;
  hookSessionActive: boolean;
}

const HOOK_MEASURE_FONT_FAMILY =
  '"Hiragino Kaku Gothic ProN", "Noto Sans CJK JP", "Noto Sans JP", "Yu Gothic UI", "Meiryo", sans-serif';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function matchesLookupModifierKey(key: string, lookupKey: LookupKey): boolean {
  switch (lookupKey) {
    case "ctrl":
      return key === "Control";
    case "alt":
      return key === "Alt";
    case "meta":
      return key === "Meta";
    case "shift":
      return key === "Shift";
    default:
      return false;
  }
}

function toValidPixelRect(
  rect:
    | { left: number; top: number; width: number; height: number }
    | null
    | undefined,
  rootEl: HTMLElement | null,
): OverlayPixelRect | null {
  if (!rect) return null;
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }
  let offsetX = 0;
  let offsetY = 0;
  if (rootEl) {
    const rootRect = rootEl.getBoundingClientRect();
    if (
      rootRect.width > 0 &&
      rootRect.height > 0 &&
      Number.isFinite(rootRect.left) &&
      Number.isFinite(rootRect.top)
    ) {
      offsetX = rootRect.left;
      offsetY = rootRect.top;
    }
  }
  return {
    x: rect.left - offsetX,
    y: rect.top - offsetY,
    width: rect.width,
    height: rect.height,
  };
}

function captureRangePixelRect(
  range: Range | null | undefined,
  rootEl: HTMLElement | null,
): OverlayPixelRect | null {
  if (!range || typeof range.getBoundingClientRect !== "function") {
    return null;
  }
  try {
    return toValidPixelRect(range.getBoundingClientRect(), rootEl);
  } catch {
    return null;
  }
}

function collectElementsUnionPixelRect(
  elements: Iterable<Element>,
  rootEl: HTMLElement | null,
): OverlayPixelRect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const el of elements) {
    const rect = toValidPixelRect(el.getBoundingClientRect(), rootEl);
    if (!rect) continue;
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function parseInlineStylePixelRect(
  el: Element | null | undefined,
): OverlayPixelRect | null {
  if (!(el instanceof HTMLElement)) return null;
  const left = Number.parseFloat(el.style.left);
  const top = Number.parseFloat(el.style.top);
  const width = Number.parseFloat(el.style.width);
  const height = Number.parseFloat(el.style.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x: left, y: top, width, height };
}

function findOverlayTargetElement(
  rootEl: HTMLElement | null,
  targetId: string,
): Element | null {
  if (!rootEl || !targetId) return null;
  const candidates = rootEl.querySelectorAll("[data-overlay-target-id]");
  for (const candidate of candidates) {
    if (candidate.getAttribute("data-overlay-target-id") === targetId) {
      return candidate;
    }
  }
  return null;
}

function resolveLookupAnchorRect(options: {
  rangeRect: OverlayPixelRect | null;
  preTargetRect?: OverlayPixelRect | null;
  stageEl: HTMLElement | null;
  matchSelector: string;
  targetId: string;
  rootEl: HTMLElement | null;
  fallbackRect?: OverlayPixelRect | null;
}): OverlayPixelRect {
  const {
    rangeRect,
    preTargetRect,
    stageEl,
    matchSelector,
    targetId,
    rootEl,
    fallbackRect,
  } = options;

  if (stageEl) {
    const matchSpanRect = collectElementsUnionPixelRect(
      stageEl.querySelectorAll(matchSelector),
      rootEl,
    );
    if (matchSpanRect) return matchSpanRect;
  }

  if (rangeRect) return rangeRect;

  const targetEl = findOverlayTargetElement(rootEl, targetId);
  if (targetEl) {
    const targetRect = toValidPixelRect(
      targetEl.getBoundingClientRect(),
      rootEl,
    );
    if (targetRect) return targetRect;
  }

  if (preTargetRect) return preTargetRect;

  if (targetEl) {
    const inlineRect = parseInlineStylePixelRect(targetEl);
    if (inlineRect) return inlineRect;
  }

  if (
    fallbackRect &&
    Number.isFinite(fallbackRect.x) &&
    Number.isFinite(fallbackRect.y) &&
    Number.isFinite(fallbackRect.width) &&
    Number.isFinite(fallbackRect.height) &&
    fallbackRect.width > 0 &&
    fallbackRect.height > 0
  ) {
    return { ...fallbackRect };
  }

  const { width: vpW, height: vpH } = resolveOverlayViewportSize(rootEl);
  return {
    x: Math.max(0, Math.round(vpW / 2 - 40)),
    y: Math.max(0, Math.round(vpH / 2 - 16)),
    width: 80,
    height: 32,
  };
}

function resolveOverlayViewportSize(
  rootEl: HTMLElement | null,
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
    rootEl && rootEl.clientWidth > 0 ? rootEl.clientWidth : winW;
  const height =
    rootEl && rootEl.clientHeight > 0 ? rootEl.clientHeight : winH;
  return { width, height };
}

function isHookSessionActive(
  snapshot: OverlayStateSnapshot,
  dialogueText = snapshot.currentText,
): boolean {
  if (snapshot.textSourceMode !== undefined) {
    return snapshot.textSourceMode !== "ocr";
  }
  return dialogueText.trim().length > 0;
}

function buildHookCardLayout(
  snapshot: OverlayStateSnapshot,
  lookupKeyHeld: boolean,
  viewportWidth: number,
  viewportHeight: number,
): PreparedHookLayout {
  const hookSessionActive = isHookSessionActive(snapshot);
  if (!hookSessionActive) {
    return {
      updateInput: {
        snapshot,
        lookupKeyHeld,
        text: "",
        rows: [],
        rowCellMargins: null,
        speaker: null,
        alignedRect: null,
        alignedFontSizePx: null,
        surface: null,
        gameBounds: snapshot.platform.bounds ?? null,
        viewportWidth,
        viewportHeight,
      },
      dialogueText: "",
      hookSessionActive: false,
    };
  }

  const separateSpeaker = snapshot.config.separateSpeakerNames !== false;
  const rawText = snapshot.currentText ?? "";
  let speaker = separateSpeaker
    ? (snapshot.currentSpeaker?.trim() || null)
    : null;
  let dialogueText: string;
  let dialogueRows: string[];

  if (separateSpeaker && !speaker && rawText.trim().length > 0) {
    const prepared = prepareHookDialogueRows(rawText, {
      separateSpeakerNames: true,
    });
    speaker = prepared.speaker;
    dialogueText = prepared.dialogue;
    dialogueRows = prepared.rows;
  } else {
    const prepared = prepareHookDialogueRows(rawText, {
      separateSpeakerNames: false,
    });
    dialogueText = prepared.dialogue;
    dialogueRows = prepared.rows;
  }

  const effectiveAutoAlign = resolveEffectiveAutoAlign(snapshot.config);
  let rowCellMargins: Array<Array<HookCardCellMargin>> | null = null;
  let alignedRect: OverlayPixelRect | null = null;
  let alignedFontSizePx: number | null = null;
  let surface =
    snapshot.alignedSpans.find((s) => s.surface)?.surface ?? null;

  if (effectiveAutoAlign && snapshot.alignedSpans.length > 0) {
    const filteredSpans =
      separateSpeaker && speaker
        ? snapshot.alignedSpans.filter((s) => {
            const t = s.text.trim();
            return t !== speaker && t !== `【${speaker}】`;
          })
        : snapshot.alignedSpans;
    const activeSpans =
      filteredSpans.length > 0 ? filteredSpans : snapshot.alignedSpans;

    const spanRows = activeSpans
      .map((s) => s.text.replace(/\r?\n/g, ""))
      .filter((r) => r.length > 0);

    if (spanRows.length > 0) {
      dialogueRows = spanRows;
      if (!surface) {
        surface = activeSpans.find((s) => s.surface)?.surface ?? null;
      }

      let sourceW =
        snapshot.ocrFrameWidth && snapshot.ocrFrameWidth > 0
          ? snapshot.ocrFrameWidth
          : 0;
      let sourceH =
        snapshot.ocrFrameHeight && snapshot.ocrFrameHeight > 0
          ? snapshot.ocrFrameHeight
          : 0;
      if (sourceW <= 0 || sourceH <= 0) {
        sourceW = viewportWidth;
        sourceH = viewportHeight;
        for (const s of activeSpans) {
          if (s.width > 1 || s.height > 1 || s.x > 1 || s.y > 1) {
            sourceW = Math.max(sourceW, s.x + s.width);
            sourceH = Math.max(sourceH, s.y + s.height);
          }
        }
      }

      const vp = computeLetterboxViewport(
        sourceW,
        sourceH,
        viewportWidth,
        viewportHeight,
      );

      const mappedSpans = activeSpans.map((span) =>
        mapOcrLineToViewport(span, vp),
      );

      const pieceRows: GlyphPiece[][] = activeSpans.map((span, idx) => {
        const ocrLine = snapshot.ocrLines?.[span.sourceLineIndex];
        if (ocrLine && ocrLine.width > 0 && ocrLine.height > 0) {
          const r = mapOcrLineToViewport(ocrLine, vp);
          return [
            {
              text: ocrLine.text,
              box: [r.x, r.y, r.x + r.width, r.y + r.height],
            },
          ];
        }
        const r = mappedSpans[idx];
        return [
          {
            text: span.text,
            box: [r.x, r.y, r.x + r.width, r.y + r.height],
          },
        ];
      });

      const geom = fitHookGlyphGeometry(spanRows, pieceRows, {
        separateSpeakerNames: false,
      });

      if (geom && geom.pitch > 0 && geom.rows.length === spanRows.length) {
        alignedFontSizePx = Math.max(12, Math.min(72, Math.round(geom.pitch)));
        const font = `${alignedFontSizePx}px ${HOOK_MEASURE_FONT_FAMILY}`;
        rowCellMargins = spanRows.map((rowText, r) =>
          computeRowCellMargins(rowText, geom.rows[r].cells, geom.pitch, font),
        );
      }

      const validMapped = mappedSpans.filter((r) => r.width > 0 && r.height > 0);
      if (validMapped.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const r of validMapped) {
          minX = Math.min(minX, r.x);
          minY = Math.min(minY, r.y);
          maxX = Math.max(maxX, r.x + r.width);
          maxY = Math.max(maxY, r.y + r.height);
        }
        const isTransparent = snapshot.config.cardLook === "transparent";
        const padX = isTransparent ? 0 : 8;
        const padY = isTransparent ? 0 : 4;
        alignedRect = {
          x: Math.max(0, minX - padX),
          y: Math.max(0, minY - padY),
          width: Math.max(24, maxX - minX + padX * 2),
          height: Math.max(20, maxY - minY + padY * 2),
        };
      }
    }
  }

  return {
    updateInput: {
      snapshot,
      lookupKeyHeld,
      text: dialogueText,
      rows: dialogueRows,
      rowCellMargins,
      speaker,
      alignedRect,
      alignedFontSizePx,
      surface,
      gameBounds: snapshot.platform.bounds ?? null,
      viewportWidth,
      viewportHeight,
    },
    dialogueText,
    hookSessionActive,
  };
}

function buildReadAlongLines(
  snapshot: OverlayStateSnapshot,
  lookupKeyHeld: boolean,
  viewportWidth: number,
  viewportHeight: number,
  customText?: string | null,
): { lines: NavLine[]; hookLineBaseOffsets: Record<string, number> } {
  const hookLineBaseOffsets: Record<string, number> = {};
  const trimmedCustom = customText?.trim() ?? "";
  if (trimmedCustom.length > 0) {
    const customRows = trimmedCustom
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    const rectNorm = snapshot.config.cardRectNorm;
    const baseX = Math.round(rectNorm.x * viewportWidth);
    const baseY = Math.round(rectNorm.y * viewportHeight);
    const baseW = Math.max(200, Math.round(rectNorm.width * viewportWidth));
    const baseH = Math.max(44, Math.round(rectNorm.height * viewportHeight));
    const rowH = Math.max(24, Math.round(baseH / Math.max(1, customRows.length)));
    return {
      lines: customRows.map((text, idx) => ({
        id: `recent-line-${idx}`,
        text,
        rect: { x: baseX, y: baseY + idx * rowH, width: baseW, height: rowH },
        vertical: false,
        source: "hook" as const,
      })),
      hookLineBaseOffsets,
    };
  }

  const lines: NavLine[] = [];
  const layout = buildHookCardLayout(
    snapshot,
    lookupKeyHeld,
    viewportWidth,
    viewportHeight,
  );

  const hookRows = layout.updateInput.rows ?? [];
  if (layout.hookSessionActive && hookRows.length > 0) {
    const rectNorm = snapshot.config.cardRectNorm;
    const baseRect = layout.updateInput.alignedRect ?? {
      x: Math.round(rectNorm.x * viewportWidth),
      y: Math.round(rectNorm.y * viewportHeight),
      width: Math.max(200, Math.round(rectNorm.width * viewportWidth)),
      height: Math.max(44, Math.round(rectNorm.height * viewportHeight)),
    };
    const nonEmptyRows = hookRows.filter((r) => r.trim().length > 0);
    const rowHeight = Math.max(
      24,
      Math.round(baseRect.height / Math.max(1, nonEmptyRows.length)),
    );
    let cumulativeOffset = 0;
    nonEmptyRows.forEach((rowText, idx) => {
      const id = `hook-row-${idx}`;
      hookLineBaseOffsets[id] = cumulativeOffset;
      cumulativeOffset += Array.from(rowText).length;
      lines.push({
        id,
        text: rowText,
        rect: {
          x: baseRect.x,
          y: baseRect.y + idx * rowHeight,
          width: baseRect.width,
          height: rowHeight,
        },
        vertical: false,
        source: "hook",
      });
    });
  }

  const includeOcr =
    !layout.hookSessionActive || snapshot.ocrOtherText !== false;
  const rawOcrLines = snapshot.ocrLines ?? [];
  if (includeOcr && rawOcrLines.length > 0) {
    let sourceW =
      snapshot.ocrFrameWidth && snapshot.ocrFrameWidth > 0
        ? snapshot.ocrFrameWidth
        : viewportWidth;
    let sourceH =
      snapshot.ocrFrameHeight && snapshot.ocrFrameHeight > 0
        ? snapshot.ocrFrameHeight
        : viewportHeight;
    for (const ocrLine of rawOcrLines) {
      if (
        ocrLine.width > 1 ||
        ocrLine.height > 1 ||
        ocrLine.x > 1 ||
        ocrLine.y > 1
      ) {
        sourceW = Math.max(sourceW, ocrLine.x + ocrLine.width);
        sourceH = Math.max(sourceH, ocrLine.y + ocrLine.height);
      }
    }
    const vp = computeLetterboxViewport(
      sourceW,
      sourceH,
      viewportWidth,
      viewportHeight,
    );
    rawOcrLines.forEach((ocrLine, idx) => {
      const text = ocrLine.text.trim();
      if (!text) return;
      const mapped = mapOcrLineToViewport(ocrLine, vp);
      const isVertical =
        mapped.height > mapped.width * 1.4 && Array.from(text).length >= 2;
      lines.push({
        id: `ocr-line-${idx}`,
        text: ocrLine.text,
        rect: {
          x: mapped.x,
          y: mapped.y,
          width: Math.max(16, mapped.width),
          height: Math.max(16, mapped.height),
        },
        vertical: isVertical,
        source: "ocr",
        boxIndex: idx,
      });
    });
  }

  if (lines.length === 0 && snapshot.currentText.trim().length > 0) {
    const rectNorm = snapshot.config.cardRectNorm;
    const text = snapshot.currentText.trim();
    hookLineBaseOffsets["fallback-line-0"] = 0;
    lines.push({
      id: "fallback-line-0",
      text,
      rect: {
        x: Math.round(rectNorm.x * viewportWidth),
        y: Math.round(rectNorm.y * viewportHeight),
        width: Math.max(200, Math.round(rectNorm.width * viewportWidth)),
        height: Math.max(44, Math.round(rectNorm.height * viewportHeight)),
      },
      vertical: false,
      source: layout.hookSessionActive ? "hook" : "ocr",
    });
  }

  return { lines, hookLineBaseOffsets };
}

export function OverlayWindowApp({
  services,
  workUid = null,
}: OverlayWindowAppProps) {
  const [overlay, setOverlay] = useState<OverlayStateSnapshot | null>(null);
  const [popupStack, setPopupStack] = useState<OverlayPopupEntry[]>([]);
  const [, setViewportResizeTick] = useState(0);
  const [inputSnap, setInputSnap] = useState<OverlayInputSnapshot>({
    lookupKeyHeld: false,
    hoverLookupEnabled: false,
    effectiveClickThrough: true,
    hoveredTargetId: null,
    popupOpen: false,
    popupOpenedByHover: false,
    captureClicksForPopup: false,
    interactiveTextActive: false,
    cardOutsideGameBounds: false,
  });

  // Phase O6 controller, radial menu, Read-Along, and Recent Text state
  const [radialMenuOpen, setRadialMenuOpen] = useState(false);
  const [radialInitialView, setRadialInitialView] =
    useState<RadialMenuViewMode>("wheel");
  const [hookThreads, setHookThreads] = useState<HookThreadOption[]>([]);
  const [autoOcrEnabled, setAutoOcrEnabled] = useState(false);
  const [previewCardRectNorm, setPreviewCardRectNorm] =
    useState<NormalizedRect | null>(null);
  const [recentTextOpen, setRecentTextOpen] = useState(false);
  const [recentTextItems, setRecentTextItems] = useState<RecentTextItem[]>([]);
  const [recentTextIndex, setRecentTextIndex] = useState(0);
  const [readAlongNav, setReadAlongNav] = useState<WordNavDocument | null>(
    null,
  );
  const [readAlongState, setReadAlongState] = useState<WordNavState | null>(
    null,
  );
  const [readAlongFocusZone, setReadAlongFocusZone] =
    useState<FullScreenFocusZone>("text");
  const [readAlongCheatSheetOpen, setReadAlongCheatSheetOpen] = useState(false);
  const [readAlongMatchedLength, setReadAlongMatchedLength] = useState<
    number | null
  >(null);
  const [detectedGamepadFamily, setDetectedGamepadFamily] =
    useState<GamepadFamily>("xbox");
  const [dismissedPauseNotice, setDismissedPauseNotice] = useState<
    string | null
  >(null);

  const overlayRef = useRef<OverlayStateSnapshot | null>(null);
  overlayRef.current = overlay;
  const popupStackRef = useRef<OverlayPopupEntry[]>([]);
  popupStackRef.current = popupStack;
  const servicesRef = useRef<AppServices>(services);
  servicesRef.current = services;
  const lookupKeyHeldRef = useRef<boolean>(false);
  lookupKeyHeldRef.current = inputSnap.lookupKeyHeld;
  const lookupPauseHeldRef = useRef<boolean>(false);
  const radialPauseHeldRef = useRef<boolean>(false);
  const showFullScreenLookupRef = useRef<boolean>(false);

  const radialMenuRef = useRef<RadialMenuHandle | null>(null);
  const popupRef = useRef<DictionaryPopupHandle | null>(null);
  const radialMenuOpenRef = useRef(false);
  radialMenuOpenRef.current = radialMenuOpen;
  const recentTextOpenRef = useRef(false);
  recentTextOpenRef.current = recentTextOpen;
  const recentTextItemsRef = useRef<RecentTextItem[]>([]);
  recentTextItemsRef.current = recentTextItems;
  const recentTextIndexRef = useRef(0);
  recentTextIndexRef.current = recentTextIndex;
  const readAlongNavRef = useRef<WordNavDocument | null>(null);
  readAlongNavRef.current = readAlongNav;
  const readAlongStateRef = useRef<WordNavState | null>(null);
  readAlongStateRef.current = readAlongState;
  const readAlongFocusZoneRef = useRef<FullScreenFocusZone>("text");
  readAlongFocusZoneRef.current = readAlongFocusZone;
  const readAlongCheatSheetOpenRef = useRef(false);
  readAlongCheatSheetOpenRef.current = readAlongCheatSheetOpen;
  const autoOcrEnabledRef = useRef(false);
  autoOcrEnabledRef.current = autoOcrEnabled;
  const hookLineBaseOffsetsRef = useRef<Record<string, number>>({});
  const activeCaptureSourceIdRef = useRef<string | null>(null);

  const rootRef = useRef<HTMLElement | null>(null);
  const ocrStageRef = useRef<HTMLDivElement | null>(null);
  const hookCardStageRef = useRef<HTMLDivElement | null>(null);
  const vocabMarksStageRef = useRef<HTMLDivElement | null>(null);

  const ocrLayerRef = useRef<OcrTextLayer | null>(null);
  const hookCardLayerRef = useRef<HookCardLayer | null>(null);
  const vocabMarksLayerRef = useRef<VocabMarksLayer | null>(null);
  const lookupSeqRef = useRef(0);

  const syncHitRegionsRef = useRef<() => void>(() => {});
  const refreshVocabMarksRef = useRef<() => void>(() => {});
  const syncOcrLayerRef = useRef<() => void>(() => {});
  const releaseLookupPauseIfHeldRef = useRef<() => void>(() => {});
  const handleOcrHitLookupRef = useRef<
    (hit: OcrHitTestResult, byHover?: boolean) => Promise<void>
  >(async () => {});
  const handleHookHitLookupRef = useRef<
    (hit: HookCardHitTestResult, byHover?: boolean) => Promise<void>
  >(async () => {});

  const controllerRef = useRef<OverlayInputController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new OverlayInputController({
      onOpenHoverLookup: (targetId) => {
        if (targetId.startsWith("hook-card-")) {
          const hit = hookCardLayerRef.current?.getLastHitForTarget(targetId);
          if (hit) {
            void handleHookHitLookupRef.current(hit, true);
          }
          return;
        }
        if (targetId.startsWith("ocr-box-")) {
          const hit = ocrLayerRef.current?.getLastHitForTarget(targetId);
          if (hit) {
            void handleOcrHitLookupRef.current(hit, true);
          }
        }
      },
      onCloseHoverLookup: () => {
        if (popupStackRef.current.length > 1) return;
        if (
          popupStackRef.current.length === 1 &&
          popupStackRef.current[0].openedByHover === false
        ) {
          return;
        }
        lookupSeqRef.current += 1;
        ocrLayerRef.current?.clearMatch();
        ocrLayerRef.current?.setPopupOpen(false);
        hookCardLayerRef.current?.clearMatch();
        popupStackRef.current = [];
        setPopupStack([]);
        releaseLookupPauseIfHeldRef.current();
      },
      onChange: (snap) => {
        setInputSnap(snap);
      },
    });
  }

  const refreshVocabMarks = useCallback(() => {
    const vocabLayer = vocabMarksLayerRef.current;
    const snap = overlayRef.current;
    if (!vocabLayer) return;
    if (!snap || !snap.visible) {
      vocabLayer.clear();
      return;
    }
    vocabLayer.setEnabled(snap.config.showVocabMarks ?? true);
    const roots: HTMLElement[] = [];
    if (ocrStageRef.current) roots.push(ocrStageRef.current);
    if (hookCardStageRef.current) roots.push(hookCardStageRef.current);
    vocabLayer.refresh(roots);
  }, []);

  refreshVocabMarksRef.current = refreshVocabMarks;

  const syncHitRegions = useCallback(() => {
    const root = rootRef.current;
    const snap = overlayRef.current;
    if (!snap || !snap.visible || !root) {
      void servicesRef.current.setPlayOverlayHitRegions([], true).catch(() => {});
      return;
    }

    const cardOutside =
      hookCardLayerRef.current?.isOutsideGameBounds() ?? false;
    const popupOpen = popupStackRef.current.length > 0;
    const interactiveModeOpen =
      radialMenuOpenRef.current ||
      readAlongNavRef.current !== null ||
      recentTextOpenRef.current;
    const effectiveClickThrough = resolveEffectiveClickThrough(snap.config);
    const allowClickThrough = interactiveModeOpen
      ? false
      : resolveOverlayAllowClickThrough(snap.config, {
          popupOpen,
          cardOutsideGameBounds: cardOutside,
        });
    const restrictToOutsideCard =
      !interactiveModeOpen &&
      cardOutside &&
      effectiveClickThrough &&
      !popupOpen &&
      !lookupKeyHeldRef.current;

    const hookStage = hookCardStageRef.current;
    const nodes = root.querySelectorAll("[data-overlay-hit]");
    const rects: OverlayPixelRect[] = [];
    for (const node of nodes) {
      if (node.getAttribute("data-swallowed") === "true") continue;
      if (restrictToOutsideCard) {
        const hitName = node.getAttribute("data-overlay-hit");
        const isOutsideTarget =
          (hookStage !== null && hookStage.contains(node)) ||
          hitName === "pause-pill" ||
          hitName === "popup" ||
          hitName === "radial-menu" ||
          hitName === "read-along-bar" ||
          hitName === "read-along-cheatsheet" ||
          hitName === "fullscreen-lookup" ||
          hitName === "recent-text";
        if (!isOutsideTarget) continue;
      }
      const rect = collectElementPixelRect(node);
      if (rect) rects.push(rect);
    }

    void servicesRef.current
      .setPlayOverlayHitRegions(rects, allowClickThrough)
      .catch(() => {});
  }, []);

  syncHitRegionsRef.current = syncHitRegions;

  const syncOcrLayer = useCallback(() => {
    const snap = overlayRef.current;
    const ocrLayer = ocrLayerRef.current;
    const hookLayer = hookCardLayerRef.current;
    if (!snap || !ocrLayer) return;

    const { width: vpW, height: vpH } = resolveOverlayViewportSize(
      rootRef.current,
    );
    const layout = buildHookCardLayout(
      snap,
      lookupKeyHeldRef.current,
      vpW,
      vpH,
    );
    ocrLayer.update({
      snapshot: snap,
      viewportWidth: vpW,
      viewportHeight: vpH,
      hookSessionActive: layout.hookSessionActive,
      ocrOtherText: snap.ocrOtherText ?? true,
      hookText: layout.dialogueText,
      hookCardVisible: hookLayer?.isVisible() ?? false,
      hookCardRect: hookLayer?.getCardPixelRect() ?? null,
    });
  }, []);

  syncOcrLayerRef.current = syncOcrLayer;

  // Mount all 3 imperative plain-DOM overlay layers once onto stable refs.
  useEffect(() => {
    const ocrStage = ocrStageRef.current;
    const hookStage = hookCardStageRef.current;
    const vocabStage = vocabMarksStageRef.current;
    if (!ocrStage || !hookStage || !vocabStage) return;

    const vocabLayer = new VocabMarksLayer(vocabStage);
    vocabMarksLayerRef.current = vocabLayer;

    const ocrLayer = new OcrTextLayer(ocrStage, {
      onAutoOcrPauseChange: (paused) => {
        void servicesRef.current
          .setPlayAutoOcrHoverPaused?.(paused)
          .catch(() => {});
      },
      onPointerTargetChange: (targetId) => {
        controllerRef.current?.handlePointerTarget(targetId);
      },
      onBoxLookup: (hit) => {
        void handleOcrHitLookupRef.current(hit, false);
      },
      onDomMutated: () => {
        refreshVocabMarksRef.current();
        syncHitRegionsRef.current();
      },
    });
    ocrLayerRef.current = ocrLayer;

    const hookLayer = new HookCardLayer(hookStage, {
      onConfigPatch: (patch) => {
        void servicesRef.current
          .updatePlayOverlayConfig(patch)
          .then((next) => {
            setOverlay(next);
          })
          .catch(() => {});
      },
      onCardRectCommit: () => {
        controllerRef.current?.setCardOutsideGameBounds(
          hookLayer.isOutsideGameBounds(),
        );
        syncOcrLayerRef.current();
        refreshVocabMarksRef.current();
        syncHitRegionsRef.current();
      },
      onOpenSettings: () => {
        void servicesRef.current
          .openPlayTexthookerSettings?.(overlayRef.current?.activeAppKey ?? null)
          ?.catch(() => {});
      },
      onTextLookup: (hit) => {
        void handleHookHitLookupRef.current(hit, false);
      },
      onPointerTargetChange: (targetId) => {
        controllerRef.current?.handlePointerTarget(targetId);
      },
      onDomMutated: () => {
        controllerRef.current?.setCardOutsideGameBounds(
          hookLayer.isOutsideGameBounds(),
        );
        refreshVocabMarksRef.current();
        syncHitRegionsRef.current();
      },
      onMineLine: () => {
        void servicesRef.current.minePlayLine({}).catch(() => {});
      },
    });
    hookCardLayerRef.current = hookLayer;

    if (overlayRef.current) {
      const { width: vpW, height: vpH } = resolveOverlayViewportSize(
        rootRef.current,
      );
      const layout = buildHookCardLayout(
        overlayRef.current,
        lookupKeyHeldRef.current,
        vpW,
        vpH,
      );
      hookLayer.update(layout.updateInput);
      controllerRef.current?.setCardOutsideGameBounds(
        hookLayer.isOutsideGameBounds(),
      );
      ocrLayer.update({
        snapshot: overlayRef.current,
        viewportWidth: vpW,
        viewportHeight: vpH,
        hookSessionActive: layout.hookSessionActive,
        ocrOtherText: overlayRef.current.ocrOtherText ?? true,
        hookText: layout.dialogueText,
        hookCardVisible: hookLayer.isVisible(),
        hookCardRect: hookLayer.getCardPixelRect(),
      });
      refreshVocabMarksRef.current();
    }

    return () => {
      hookLayer.dispose();
      ocrLayer.dispose();
      vocabLayer.dispose();
      hookCardLayerRef.current = null;
      ocrLayerRef.current = null;
      vocabMarksLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
      if (lookupPauseHeldRef.current) {
        lookupPauseHeldRef.current = false;
        void servicesRef.current.setPlayLookupPause(false).catch(() => {});
      }
      if (radialPauseHeldRef.current) {
        radialPauseHeldRef.current = false;
        void servicesRef.current
          .setPlayPauseReason("radial_menu", false)
          .catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    void services
      .getPlayOverlayState()
      .then((snap) => {
        if (active) setOverlay(snap);
      })
      .catch(() => {});

    const unsub = services.subscribePlayOverlay?.((snap) => {
      if (active) setOverlay(snap);
    });

    return () => {
      active = false;
      unsub?.();
    };
  }, [services]);

  // Fetch Kyaru vocab marks whenever the active work changes.
  const effectiveWorkUid = workUid ?? overlay?.activeWorkUid ?? null;
  useEffect(() => {
    let active = true;
    if (typeof services.getPlayOverlayVocabMarks !== "function") {
      return;
    }
    void services
      .getPlayOverlayVocabMarks(effectiveWorkUid)
      .then((marks) => {
        if (!active) return;
        const terms: VocabMarkTerm[] = marks.map((m) => ({
          term: m.term,
          reading: m.reading,
          kind: m.kind,
        }));
        vocabMarksLayerRef.current?.setTerms(terms);
        refreshVocabMarksRef.current();
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [services, effectiveWorkUid]);

  // Synchronize HookCardLayer -> OcrTextLayer -> VocabMarksLayer on overlay state updates.
  useEffect(() => {
    if (!overlay) return;
    const effectiveOverlay: OverlayStateSnapshot = previewCardRectNorm
      ? {
          ...overlay,
          config: {
            ...overlay.config,
            cardRectNorm: previewCardRectNorm,
          },
        }
      : overlay;
    controllerRef.current?.configure(
      effectiveOverlay.config,
      effectiveOverlay.platform,
    );

    const { width: vpW, height: vpH } = resolveOverlayViewportSize(
      rootRef.current,
    );
    const layout = buildHookCardLayout(
      effectiveOverlay,
      lookupKeyHeldRef.current,
      vpW,
      vpH,
    );

    hookCardLayerRef.current?.update(layout.updateInput);
    const outsideGame =
      hookCardLayerRef.current?.isOutsideGameBounds() ?? false;
    controllerRef.current?.setCardOutsideGameBounds(outsideGame);

    ocrLayerRef.current?.update({
      snapshot: effectiveOverlay,
      viewportWidth: vpW,
      viewportHeight: vpH,
      hookSessionActive: layout.hookSessionActive,
      ocrOtherText: effectiveOverlay.ocrOtherText ?? true,
      hookText: layout.dialogueText,
      hookCardVisible: hookCardLayerRef.current?.isVisible() ?? false,
      hookCardRect: hookCardLayerRef.current?.getCardPixelRect() ?? null,
    });

    refreshVocabMarks();
  }, [overlay, previewCardRectNorm, refreshVocabMarks]);

  useEffect(() => {
    hookCardLayerRef.current?.setLookupKeyHeld(inputSnap.lookupKeyHeld);
    if (overlayRef.current) {
      controllerRef.current?.setCardOutsideGameBounds(
        hookCardLayerRef.current?.isOutsideGameBounds() ?? false,
      );
      if (overlayRef.current.config.showCard === "while_holding_lookup") {
        syncOcrLayer();
        refreshVocabMarks();
      }
    }
  }, [inputSnap.lookupKeyHeld, syncOcrLayer, refreshVocabMarks]);

  useEffect(() => {
    ocrLayerRef.current?.setHoveredTargetId(inputSnap.hoveredTargetId);
    hookCardLayerRef.current?.setHoveredTargetId(inputSnap.hoveredTargetId);
  }, [inputSnap.hoveredTargetId]);

  useEffect(() => {
    ocrLayerRef.current?.setPopupOpen(popupStack.length > 0);
  }, [popupStack.length]);

  useEffect(() => {
    const onResize = () => {
      setViewportResizeTick((n) => n + 1);
      syncHitRegionsRef.current();
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const lookupKey: LookupKey = overlay?.config.lookupKey ?? "shift";
  const gameModeStyle: GameModeStyle =
    overlay?.config.gameModeStyle ?? "popup";
  const effectiveGamepadFamily: GamepadFamily =
    overlay?.config.gamepad?.familyOverride ?? detectedGamepadFamily;
  const radialConfig = useMemo(
    () => normalizeRadialMenuConfig(overlay?.config.radialMenu),
    [overlay?.config.radialMenu],
  );

  // Load initial gamepad family status and Auto OCR status on mount.
  useEffect(() => {
    let active = true;
    if (typeof services.getPlayGamepadStatus === "function") {
      void services
        .getPlayGamepadStatus()
        .then((status) => {
          if (active && status?.activeFamily) {
            setDetectedGamepadFamily(status.activeFamily);
          }
        })
        .catch(() => {});
    }
    if (typeof services.getPlayOcrOverview === "function") {
      void services
        .getPlayOcrOverview()
        .then((overview) => {
          if (active && overview?.autoStatus) {
            setAutoOcrEnabled(overview.autoStatus.enabled);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [services]);

  const resolveCaptureSourceId = useCallback(async (): Promise<
    string | null
  > => {
    if (activeCaptureSourceIdRef.current) {
      return activeCaptureSourceIdRef.current;
    }
    try {
      if (typeof servicesRef.current.getPlaySessionSnapshot === "function") {
        const snap = await servicesRef.current.getPlaySessionSnapshot();
        if (snap?.captureSourceId) {
          activeCaptureSourceIdRef.current = snap.captureSourceId;
          return snap.captureSourceId;
        }
      }
    } catch {
      // Fall through to capture sources list
    }
    try {
      if (typeof servicesRef.current.listPlayCaptureSources === "function") {
        const sources = await servicesRef.current.listPlayCaptureSources();
        if (sources.length > 0) {
          activeCaptureSourceIdRef.current = sources[0].id;
          return sources[0].id;
        }
      }
    } catch {
      // Ignore
    }
    return null;
  }, []);

  const triggerOcrScan = useCallback(async () => {
    const sourceId = await resolveCaptureSourceId();
    if (!sourceId || typeof servicesRef.current.scanPlayOcr !== "function") {
      return;
    }
    try {
      await servicesRef.current.scanPlayOcr(sourceId, true);
    } catch {
      // Ignore transient OCR scan failures
    }
  }, [resolveCaptureSourceId]);

  const refreshHookThreads = useCallback(async () => {
    if (typeof servicesRef.current.getPlaySessionSnapshot !== "function") {
      return;
    }
    try {
      const snap = await servicesRef.current.getPlaySessionSnapshot();
      if (snap.captureSourceId) {
        activeCaptureSourceIdRef.current = snap.captureSourceId;
      }
      const mapped: HookThreadOption[] = snap.threads.map((t) => ({
        id: t.key,
        label: t.name || t.key,
        sample: t.latestText || undefined,
        active: t.key === snap.selectedThreadKey,
      }));
      setHookThreads(mapped);
    } catch {
      // Ignore
    }
  }, []);

  const releaseLookupPauseIfHeld = useCallback(() => {
    if (showFullScreenLookupRef.current) return;
    if (
      lookupPauseHeldRef.current ||
      overlayRef.current?.pauseStatus?.activeReasons.includes("lookup")
    ) {
      lookupPauseHeldRef.current = false;
      void servicesRef.current
        .setPlayLookupPause(false)
        .then(setOverlay)
        .catch(() => {});
    }
  }, []);
  releaseLookupPauseIfHeldRef.current = releaseLookupPauseIfHeld;

  const clearPopupSideEffects = useCallback(() => {
    lookupSeqRef.current += 1;
    ocrLayerRef.current?.clearMatch();
    ocrLayerRef.current?.setPopupOpen(false);
    hookCardLayerRef.current?.clearMatch();
    controllerRef.current?.setPopupState(false, false);
    releaseLookupPauseIfHeld();
  }, [releaseLookupPauseIfHeld]);

  const handleCloseAllPopups = useCallback(() => {
    popupStackRef.current = [];
    setPopupStack([]);
    clearPopupSideEffects();
  }, [clearPopupSideEffects]);

  const handlePopTopPopup = useCallback(() => {
    const next = popTopOverlayPopup(popupStackRef.current);
    popupStackRef.current = next;
    setPopupStack(next);
    if (next.length === 0) {
      clearPopupSideEffects();
    }
  }, [clearPopupSideEffects]);

  const handleFocusPopupLevel = useCallback(
    (index: number) => {
      const next = focusOverlayPopupLevel(popupStackRef.current, index);
      popupStackRef.current = next;
      setPopupStack(next);
      if (next.length === 0) {
        clearPopupSideEffects();
      } else {
        // Clicking inside an earlier popup pins the stack so hover-leave won't dismiss it.
        controllerRef.current?.setPopupState(true, false);
      }
    },
    [clearPopupSideEffects],
  );

  const handlePushChildPopup = useCallback(
    (parentIndex: number, child: Omit<OverlayPopupEntry, "id">) => {
      const next = pushOverlayPopup(popupStackRef.current, parentIndex, child);
      popupStackRef.current = next;
      setPopupStack(next);
      // Nested child popups (or click-opened children) must not prematurely hover-close.
      if (next.length > 1 || !child.openedByHover) {
        controllerRef.current?.setPopupState(true, false);
      }
    },
    [],
  );

  const handlePointerOverPopupChange = useCallback((over: boolean) => {
    controllerRef.current?.setPointerOverPopup(over);
  }, []);

  const updateRootAnchorRect = useCallback(
    (rootId: string, anchorRect: OverlayPixelRect) => {
      const cur = popupStackRef.current;
      if (cur.length === 0 || cur[0].id !== rootId) return;
      const prev = cur[0].anchorRect;
      if (
        prev.x === anchorRect.x &&
        prev.y === anchorRect.y &&
        prev.width === anchorRect.width &&
        prev.height === anchorRect.height
      ) {
        return;
      }
      const next = [{ ...cur[0], anchorRect }, ...cur.slice(1)];
      popupStackRef.current = next;
      setPopupStack(next);
    },
    [],
  );

  const handleRootLookup = useCallback(
    async (
      query: string,
      sentence: string,
      anchorRect: OverlayPixelRect,
      byHover = false,
    ): Promise<string | null> => {
      const cleaned = query.trim();
      if (!cleaned) return null;
      const rootId = createOverlayPopupId();
      const next = pushOverlayPopup(popupStackRef.current, -1, {
        id: rootId,
        query: cleaned,
        sentence,
        anchorRect,
        lineId: overlayRef.current?.currentLineId ?? null,
        openedByHover: byHover,
      });
      ocrLayerRef.current?.setPopupOpen(true);
      popupStackRef.current = next;
      setPopupStack(next);
      controllerRef.current?.setPopupState(true, byHover);
      if (overlayRef.current?.config.autoPauseOnLookup) {
        lookupPauseHeldRef.current = true;
        try {
          const updated = await services.setPlayLookupPause(true);
          setOverlay(updated);
        } catch {
          // Ignore pause failures over non-desktop edges
        }
      }
      return rootId;
    },
    [services],
  );

  const applyReadAlongHighlight = useCallback(
    (
      nav: WordNavDocument,
      state: WordNavState,
      matchedLengthOverride?: number | null,
    ) => {
      const target = buildLookupQueryFromCursor(nav, state);
      if (!target) {
        ocrLayerRef.current?.clearMatch();
        hookCardLayerRef.current?.clearMatch();
        return;
      }
      const len = Math.max(1, matchedLengthOverride ?? target.matchedLength);
      if (target.source === "ocr" && target.boxIndex !== undefined) {
        hookCardLayerRef.current?.clearMatch();
        ocrLayerRef.current?.applyMatch(target.boxIndex, target.charOffset, len);
      } else if (target.source === "hook") {
        ocrLayerRef.current?.clearMatch();
        const lineId = nav.lines[target.lineIndex]?.id ?? "";
        const baseOffset = hookLineBaseOffsetsRef.current[lineId] ?? 0;
        hookCardLayerRef.current?.applyMatch(
          baseOffset + target.charOffset,
          len,
        );
      }
    },
    [],
  );

  const openReadAlongLookup = useCallback(
    (nav: WordNavDocument, state: WordNavState, focusPopup: boolean) => {
      const target = buildLookupQueryFromCursor(nav, state);
      if (!target) return;
      setReadAlongMatchedLength(null);
      applyReadAlongHighlight(nav, state);
      if (focusPopup) {
        setReadAlongFocusZone("popup");
      }
      const activeUnit = getActiveUnit(nav, state);
      const activeLine = nav.lines[state.lineIndex];
      const { width: vpW, height: vpH } = resolveOverlayViewportSize(
        rootRef.current,
      );
      const anchorRect: OverlayPixelRect = activeUnit?.rect ??
        activeLine?.rect ?? {
          x: Math.round(vpW * 0.25),
          y: Math.round(vpH * 0.5),
          width: 32,
          height: 28,
        };
      void handleRootLookup(target.query, target.sentence, anchorRect, false);
    },
    [applyReadAlongHighlight, handleRootLookup],
  );

  const enterReadAlong = useCallback(
    (customText?: string | null) => {
      const snap = overlayRef.current;
      if (!snap) return;
      const { width: vpW, height: vpH } = resolveOverlayViewportSize(
        rootRef.current,
      );
      const { lines, hookLineBaseOffsets } = buildReadAlongLines(
        snap,
        lookupKeyHeldRef.current,
        vpW,
        vpH,
        customText,
      );
      if (lines.length === 0) return;

      hookLineBaseOffsetsRef.current = hookLineBaseOffsets;
      const nav = createWordNav(lines);
      const initial = createInitialWordNavState(nav, "word");
      setRadialMenuOpen(false);
      setRecentTextOpen(false);
      setReadAlongCheatSheetOpen(false);
      setReadAlongMatchedLength(null);
      setReadAlongFocusZone("text");
      setReadAlongNav(nav);
      setReadAlongState(initial);
      applyReadAlongHighlight(nav, initial);
    },
    [applyReadAlongHighlight],
  );

  const exitReadAlong = useCallback(() => {
    setReadAlongNav(null);
    setReadAlongState(null);
    setReadAlongFocusZone("text");
    setReadAlongCheatSheetOpen(false);
    setReadAlongMatchedLength(null);
    handleCloseAllPopups();
  }, [handleCloseAllPopups]);

  const openRecentTextPanel = useCallback(async () => {
    setRadialMenuOpen(false);
    const collected: RecentTextItem[] = [];
    const seen = new Set<string>();
    const pushItem = (id: string, text: string, timestampMs: number) => {
      const cleaned = text.trim();
      if (!cleaned || seen.has(cleaned)) return;
      seen.add(cleaned);
      collected.push({ id, text: cleaned, timestampMs });
    };

    try {
      if (typeof servicesRef.current.listPlayLineSnapshots === "function") {
        const snapshots = await servicesRef.current.listPlayLineSnapshots(20);
        for (const s of snapshots) {
          pushItem(s.lineId, s.text, s.timestampMs);
        }
      }
    } catch {
      // Ignore
    }

    try {
      if (typeof servicesRef.current.getPlaySessionSnapshot === "function") {
        const snap = await servicesRef.current.getPlaySessionSnapshot();
        for (let i = snap.recentLines.length - 1; i >= 0; i -= 1) {
          const line = snap.recentLines[i];
          pushItem(line.lineId, line.text, line.timestampMs);
        }
      }
    } catch {
      // Ignore
    }

    if (overlayRef.current?.currentText) {
      pushItem(
        overlayRef.current.currentLineId ?? "current-line",
        overlayRef.current.currentText,
        Date.now(),
      );
    }

    setRecentTextItems(collected.slice(0, 20));
    setRecentTextIndex(0);
    setRecentTextOpen(true);
  }, []);

  const executeRadialAction = useCallback(
    (slotId: RadialSlotId) => {
      switch (slotId) {
        case "scan":
          setRadialMenuOpen(false);
          void triggerOcrScan();
          break;
        case "read_along":
          setRadialMenuOpen(false);
          enterReadAlong();
          break;
        case "auto_ocr": {
          setRadialMenuOpen(false);
          const nextEnabled = !autoOcrEnabledRef.current;
          void resolveCaptureSourceId().then((sourceId) => {
            if (typeof servicesRef.current.setPlayAutoOcr !== "function") {
              return;
            }
            void servicesRef.current
              .setPlayAutoOcr(nextEnabled, sourceId)
              .then((status) => {
                setAutoOcrEnabled(status.enabled);
              })
              .catch(() => {});
          });
          break;
        }
        case "text_hooker":
          void refreshHookThreads();
          if (!radialMenuOpenRef.current) {
            setRadialInitialView("text_hooker");
            setRadialMenuOpen(true);
          } else {
            radialMenuRef.current?.openTextHookerSubmenu();
          }
          break;
        case "recent_text":
          void openRecentTextPanel();
          break;
        case "mine_latest":
          setRadialMenuOpen(false);
          void servicesRef.current.minePlayLine({}).catch(() => {});
          break;
        case "pause_game": {
          setRadialMenuOpen(false);
          void servicesRef.current
            .togglePlayPause("manual")
            .then(setOverlay)
            .catch(() => {});
          break;
        }
        case "pause_and_scan": {
          setRadialMenuOpen(false);
          void (async () => {
            try {
              const updated = await servicesRef.current.setPlayPauseReason(
                "manual",
                true,
              );
              setOverlay(updated);
            } catch {
              // Non-fatal: still run OCR scan even if process pause is refused/unsupported
            }
            await triggerOcrScan();
          })();
          break;
        }
        case "pause_and_read_along": {
          setRadialMenuOpen(false);
          void servicesRef.current
            .setPlayPauseReason("manual", true)
            .then(setOverlay)
            .catch(() => {});
          enterReadAlong();
          break;
        }
        case "show_kyaru":
          setRadialMenuOpen(false);
          void servicesRef.current.showKyaruMainWindow?.().catch(() => {});
          break;
        case "settings":
          setRadialMenuOpen(false);
          void servicesRef.current.showKyaruMainWindow?.().catch(() => {});
          void servicesRef.current
            .openPlayTexthookerSettings?.(
              overlayRef.current?.activeAppKey ?? null,
            )
            ?.catch(() => {});
          break;
      }
    },
    [
      enterReadAlong,
      openRecentTextPanel,
      refreshHookThreads,
      resolveCaptureSourceId,
      triggerOcrScan,
    ],
  );

  const executeRadialActionRef = useRef(executeRadialAction);
  executeRadialActionRef.current = executeRadialAction;

  // Hold "radial_menu" pause reason while Radial Menu is open (when auto-pause applies).
  useEffect(() => {
    if (!radialMenuOpen) return;
    if (!overlayRef.current?.config.autoPauseOnLookup) return;
    radialPauseHeldRef.current = true;
    void servicesRef.current
      .setPlayPauseReason("radial_menu", true)
      .then(setOverlay)
      .catch(() => {});
    return () => {
      if (!radialPauseHeldRef.current) return;
      radialPauseHeldRef.current = false;
      void servicesRef.current
        .setPlayPauseReason("radial_menu", false)
        .then(setOverlay)
        .catch(() => {});
    };
  }, [radialMenuOpen]);

  const toggleRadialMenu = useCallback(() => {
    if (!overlayRef.current?.visible) return;
    if (radialMenuOpenRef.current) {
      setRadialMenuOpen(false);
      setPreviewCardRectNorm(null);
      return;
    }
    setRecentTextOpen(false);
    setRadialInitialView("wheel");
    setRadialMenuOpen(true);
    void refreshHookThreads();
  }, [refreshHookThreads]);

  const toggleRadialMenuRef = useRef(toggleRadialMenu);
  toggleRadialMenuRef.current = toggleRadialMenu;

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (matchesLookupModifierKey(event.key, lookupKey)) {
        controller.setLookupKeyHeld(true);
      }
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(document.activeElement)
      ) {
        return;
      }

      const fallbackCombo = normalizeShortcutCombo(
        overlayRef.current?.config.gamepad?.keyboardFallback ?? "Shift+F9",
      );
      const pressedCombo = formatKeyboardEventCombo({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
      });

      if (fallbackCombo && pressedCombo === fallbackCombo) {
        event.preventDefault();
        toggleRadialMenuRef.current();
        return;
      }

      // Check shared radial keyboard shortcuts (custom overrides + defaults) when radial menu is closed
      if (!radialMenuOpenRef.current && overlayRef.current?.visible) {
        const currentRadial = normalizeRadialMenuConfig(
          overlayRef.current.config.radialMenu ?? DEFAULT_RADIAL_MENU_CONFIG,
        );
        const matchedSlot = matchRadialShortcut(
          {
            key: event.key,
            code: event.code,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
          },
          currentRadial,
          { useDefaults: true },
        );
        if (matchedSlot) {
          event.preventDefault();
          executeRadialActionRef.current(matchedSlot);
        }
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (matchesLookupModifierKey(event.key, lookupKey)) {
        controller.setLookupKeyHeld(false);
      }
    };
    const onBlur = () => controller.setLookupKeyHeld(false);

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [lookupKey, services]);

  // Native background gamepad event feed (Phase O6)
  useEffect(() => {
    if (!services.subscribePlayGamepad) return;
    return services.subscribePlayGamepad((ev: PlayGamepadEvent) => {
      if (ev.family) {
        setDetectedGamepadFamily(ev.family);
      }

      if (ev.kind === "lookup_hold_change") {
        controllerRef.current?.setLookupKeyHeld(Boolean(ev.lookupHeld));
        return;
      }

      if (ev.kind === "chord_triggered") {
        toggleRadialMenuRef.current();
        return;
      }

      if (ev.kind === "scan_after_press") {
        const snap = overlayRef.current;
        if (
          snap?.visible &&
          !isHookSessionActive(snap) &&
          !radialMenuOpenRef.current &&
          readAlongNavRef.current === null &&
          !recentTextOpenRef.current
        ) {
          void triggerOcrScan();
        }
        return;
      }

      // Route to Radial Menu (including Text Hooker & Move/Resize submenu)
      if (radialMenuOpenRef.current) {
        radialMenuRef.current?.handleGamepadEvent({
          kind: ev.kind,
          button: ev.button ?? undefined,
          pressedButtons: ev.pressedButtons,
          leftStick: ev.leftStick,
          rightStick: ev.rightStick,
        });
        return;
      }

      // Route to Recent Text history selector
      if (recentTextOpenRef.current) {
        if (ev.kind !== "button_down" || !ev.button) return;
        const items = recentTextItemsRef.current;
        switch (ev.button) {
          case "dpad_up":
            if (items.length > 0) {
              setRecentTextIndex(
                (prev) => (prev - 1 + items.length) % items.length,
              );
            }
            break;
          case "dpad_down":
            if (items.length > 0) {
              setRecentTextIndex((prev) => (prev + 1) % items.length);
            }
            break;
          case "a": {
            const chosen = items[recentTextIndexRef.current];
            setRecentTextOpen(false);
            if (chosen) {
              enterReadAlong(chosen.text);
            }
            break;
          }
          case "b":
            setRecentTextOpen(false);
            break;
        }
        return;
      }

      // Route to Read-Along state machine (Popup & Full-Screen Game Mode)
      const nav = readAlongNavRef.current;
      const navState = readAlongStateRef.current;
      if (nav && navState) {
        const deadzone = overlayRef.current?.config.gamepad?.deadzone ?? 0.22;
        const style: GameModeStyle =
          overlayRef.current?.config.gameModeStyle ?? "popup";

        if (ev.kind === "stick_move") {
          if (Math.abs(ev.rightStick.y) >= deadzone) {
            popupRef.current?.scrollBody(ev.rightStick.y * 28);
          }
          if (
            readAlongFocusZoneRef.current === "text" &&
            Math.hypot(ev.leftStick.x, ev.leftStick.y) >= deadzone
          ) {
            const vp = resolveOverlayViewportSize(rootRef.current);
            const next = moveFreeCursor(
              nav,
              navState,
              ev.leftStick.x * 24,
              ev.leftStick.y * 24,
              vp,
            );
            setReadAlongState(next);
            setReadAlongMatchedLength(null);
            applyReadAlongHighlight(nav, next);
            if (style === "popup" && popupStackRef.current.length > 0) {
              openReadAlongLookup(nav, next, false);
            }
          }
          return;
        }

        if (ev.kind !== "button_down" || !ev.button) return;

        switch (ev.button) {
          case "view":
            setReadAlongCheatSheetOpen((prev) => !prev);
            return;
          case "x":
            void popupRef.current?.playActiveAudio();
            return;
          case "lb":
            popupRef.current?.switchEntry(-1);
            return;
          case "rb":
            popupRef.current?.switchEntry(1);
            return;
        }

        if (readAlongFocusZoneRef.current === "popup") {
          switch (ev.button) {
            case "dpad_left":
            case "dpad_up":
              popupRef.current?.stepAction(-1);
              return;
            case "dpad_right":
            case "dpad_down":
              popupRef.current?.stepAction(1);
              return;
            case "a":
              void popupRef.current?.activateFocusedAction();
              return;
            case "b":
              if (readAlongCheatSheetOpenRef.current) {
                setReadAlongCheatSheetOpen(false);
                return;
              }
              if (style === "popup" && popupStackRef.current.length > 1) {
                handlePopTopPopup();
                return;
              }
              setReadAlongFocusZone("text");
              if (style === "popup") {
                handleCloseAllPopups();
                applyReadAlongHighlight(nav, navState);
              }
              return;
          }
          return;
        }

        // Focus is in "text" stepping zone
        const dirMap: Partial<Record<string, NavDirection>> = {
          dpad_left: "left",
          dpad_right: "right",
          dpad_up: "up",
          dpad_down: "down",
        };
        const dir = dirMap[ev.button];
        if (dir) {
          const next = stepDirection(nav, navState, dir);
          setReadAlongState(next);
          setReadAlongMatchedLength(null);
          applyReadAlongHighlight(nav, next);
          if (style === "popup" && popupStackRef.current.length > 0) {
            openReadAlongLookup(nav, next, false);
          }
          return;
        }

        if (ev.button === "y") {
          const next = toggleStepMode(nav, navState);
          setReadAlongState(next);
          setReadAlongMatchedLength(null);
          applyReadAlongHighlight(nav, next);
          if (style === "popup" && popupStackRef.current.length > 0) {
            openReadAlongLookup(nav, next, false);
          }
          return;
        }

        if (ev.button === "a") {
          if (style === "fullscreen") {
            setReadAlongFocusZone("popup");
          } else {
            openReadAlongLookup(nav, navState, true);
          }
          return;
        }

        if (ev.button === "b") {
          if (readAlongCheatSheetOpenRef.current) {
            setReadAlongCheatSheetOpen(false);
          } else {
            exitReadAlong();
          }
        }
        return;
      }

      // Idle: allow custom shared gamepad shortcuts configured in radialMenu.shortcuts
      if (
        ev.kind === "button_down" &&
        overlayRef.current?.visible &&
        ev.pressedButtons.length > 0
      ) {
        const currentRadial = normalizeRadialMenuConfig(
          overlayRef.current.config.radialMenu ?? DEFAULT_RADIAL_MENU_CONFIG,
        );
        const matchedSlot = matchRadialShortcut(
          { buttons: ev.pressedButtons },
          currentRadial,
        );
        if (matchedSlot) {
          executeRadialActionRef.current(matchedSlot);
        }
      }
    });
  }, [
    applyReadAlongHighlight,
    enterReadAlong,
    exitReadAlong,
    handleCloseAllPopups,
    handlePopTopPopup,
    openReadAlongLookup,
    services,
    triggerOcrScan,
  ]);

  // Native OS pointer feed: hit-test HookCardLayer first (z-index: 25) before OcrTextLayer (z-index: 10).
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || !services.subscribePlayOverlayPointer) return;
    return services.subscribePlayOverlayPointer((ev) => {
      const el =
        typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(ev.x, ev.y)
          : null;
      const overPopup = Boolean(el?.closest("[data-overlay-popup='true']"));

      if (!overPopup) {
        const hookHit =
          hookCardLayerRef.current?.hitTestPoint(ev.x, ev.y) ?? null;
        if (hookHit) {
          ocrLayerRef.current?.setSyntheticPointerHover(null);
          controller.handlePointerFeed(ev, hookHit.targetId, overPopup);
          return;
        }

        const ocrHit = ocrLayerRef.current?.hitTestPoint(ev.x, ev.y) ?? null;
        if (ocrHit) {
          ocrLayerRef.current?.setSyntheticPointerHover(
            ocrHit.boxIndex,
            ocrHit.charOffset,
          );
          controller.handlePointerFeed(ev, ocrHit.targetId, overPopup);
          return;
        }
      }

      ocrLayerRef.current?.setSyntheticPointerHover(null);
      const targetEl = el?.closest("[data-overlay-target-id]");
      const targetId = targetEl?.getAttribute("data-overlay-target-id") ?? null;
      controller.handlePointerFeed(ev, targetId, overPopup);
    });
  }, [services]);
  const handleHookHitLookup = useCallback(
    async (hit: HookCardHitTestResult, byHover = false) => {
      const cleaned = hit.query.trim();
      if (!cleaned) return;

      lookupSeqRef.current += 1;
      const seq = lookupSeqRef.current;

      const rangeRect = captureRangePixelRect(hit.range, rootRef.current);
      const preTargetEl = findOverlayTargetElement(rootRef.current, hit.targetId);
      const preTargetRect = preTargetEl
        ? toValidPixelRect(preTargetEl.getBoundingClientRect(), rootRef.current)
        : null;

      const firstToken = segmentJapaneseForOverlay(cleaned)[0]?.text ?? "";
      const initialLen = Math.max(
        1,
        Array.from(firstToken.trim() || Array.from(cleaned)[0] || "").length,
      );
      ocrLayerRef.current?.clearMatch();
      ocrLayerRef.current?.setPopupOpen(true);
      hookCardLayerRef.current?.applyMatch(hit.charOffset, initialLen);

      const anchorRect = resolveLookupAnchorRect({
        rangeRect,
        preTargetRect,
        stageEl: hookCardStageRef.current,
        matchSelector: ".hook-card-match",
        targetId: hit.targetId,
        rootEl: rootRef.current,
        fallbackRect: hookCardLayerRef.current?.getCardPixelRect() ?? null,
      });

      const rootId = await handleRootLookup(
        cleaned,
        hit.sentence,
        anchorRect,
        byHover,
      );

      if (typeof services.lookupDictionaryTerms === "function") {
        void services
          .lookupDictionaryTerms({ text: cleaned })
          .then((res) => {
            if (lookupSeqRef.current !== seq) return;
            if (res && res.matchedLength > 0) {
              hookCardLayerRef.current?.applyMatch(
                hit.charOffset,
                res.matchedLength,
              );
              if (rootId && hookCardStageRef.current) {
                const refinedRect = collectElementsUnionPixelRect(
                  hookCardStageRef.current.querySelectorAll(".hook-card-match"),
                  rootRef.current,
                );
                if (refinedRect) {
                  updateRootAnchorRect(rootId, refinedRect);
                }
              }
            }
          })
          .catch(() => {});
      }
    },
    [handleRootLookup, services, updateRootAnchorRect],
  );

  const handleOcrHitLookup = useCallback(
    async (hit: OcrHitTestResult, byHover = false) => {
      const cleaned = hit.query.trim();
      if (!cleaned) return;

      lookupSeqRef.current += 1;
      const seq = lookupSeqRef.current;

      const rangeRect = captureRangePixelRect(hit.range, rootRef.current);
      const preTargetEl = findOverlayTargetElement(rootRef.current, hit.targetId);
      const preTargetRect = preTargetEl
        ? toValidPixelRect(preTargetEl.getBoundingClientRect(), rootRef.current)
        : null;

      const firstToken = segmentJapaneseForOverlay(cleaned)[0]?.text ?? "";
      const initialLen = Math.max(
        1,
        Array.from(firstToken.trim() || Array.from(cleaned)[0] || "").length,
      );
      hookCardLayerRef.current?.clearMatch();
      ocrLayerRef.current?.setPopupOpen(true);
      ocrLayerRef.current?.applyMatch(hit.boxIndex, hit.charOffset, initialLen);

      const anchorRect = resolveLookupAnchorRect({
        rangeRect,
        preTargetRect,
        stageEl: ocrStageRef.current,
        matchSelector: ".kyaru-ocr-match",
        targetId: hit.targetId,
        rootEl: rootRef.current,
      });

      const contextSentence = overlayRef.current?.currentText || hit.sentence;
      const rootId = await handleRootLookup(
        cleaned,
        contextSentence,
        anchorRect,
        byHover,
      );

      if (typeof services.lookupDictionaryTerms === "function") {
        void services
          .lookupDictionaryTerms({ text: cleaned })
          .then((res) => {
            if (lookupSeqRef.current !== seq) return;
            if (res && res.matchedLength > 0) {
              ocrLayerRef.current?.applyMatch(
                hit.boxIndex,
                hit.charOffset,
                res.matchedLength,
              );
              if (rootId && ocrStageRef.current) {
                const refinedRect = collectElementsUnionPixelRect(
                  ocrStageRef.current.querySelectorAll(".kyaru-ocr-match"),
                  rootRef.current,
                );
                if (refinedRect) {
                  updateRootAnchorRect(rootId, refinedRect);
                }
              }
            }
          })
          .catch(() => {});
      }
    },
    [handleRootLookup, services, updateRootAnchorRect],
  );

  useEffect(() => {
    handleHookHitLookupRef.current = handleHookHitLookup;
  }, [handleHookHitLookup]);

  useEffect(() => {
    handleOcrHitLookupRef.current = handleOcrHitLookup;
  }, [handleOcrHitLookup]);

  const handleDismissHint = useCallback(async () => {
    try {
      const next = await services.updatePlayOverlayConfig({
        showHintBar: false,
      });
      setOverlay(next);
    } catch {
      // Ignore
    }
  }, [services]);

  const handleResumePause = useCallback(async () => {
    lookupPauseHeldRef.current = false;
    radialPauseHeldRef.current = false;
    try {
      const next = await services.resumePausedGame();
      setOverlay(next);
    } catch {
      // Ignore
    }
  }, [services]);

  const handlePopupLookupResolved = useCallback(
    (response: DictionaryLookupResponse) => {
      if (readAlongNavRef.current && readAlongStateRef.current) {
        const len =
          response.matchedLength > 0 ? response.matchedLength : null;
        setReadAlongMatchedLength(len);
        applyReadAlongHighlight(
          readAlongNavRef.current,
          readAlongStateRef.current,
          len,
        );
      }
    },
    [applyReadAlongHighlight],
  );

  const handleSelectHookThread = useCallback(
    (threadId: string) => {
      if (typeof services.selectPlayHookThread !== "function") return;
      void services
        .selectPlayHookThread(threadId)
        .then((snap) => {
          setHookThreads(
            snap.threads.map((t) => ({
              id: t.key,
              label: t.name || t.key,
              sample: t.latestText || undefined,
              active: t.key === snap.selectedThreadKey,
            })),
          );
        })
        .catch(() => {});
    },
    [services],
  );

  const handleChangeShowCard = useCallback(
    (showCard: ShowCardMode) => {
      void services
        .updatePlayOverlayConfig({ showCard })
        .then(setOverlay)
        .catch(() => {});
    },
    [services],
  );

  const handleChangeCardLook = useCallback(
    (cardLook: CardLook) => {
      void services
        .updatePlayOverlayConfig({ cardLook })
        .then(setOverlay)
        .catch(() => {});
    },
    [services],
  );

  const handleChangeAutoAlign = useCallback(
    (autoAlign: boolean) => {
      void services
        .updatePlayOverlayConfig({ autoAlign })
        .then(setOverlay)
        .catch(() => {});
    },
    [services],
  );

  const handleCommitCardRectNorm = useCallback(
    (cardRectNorm: NormalizedRect) => {
      setPreviewCardRectNorm(null);
      void services
        .updatePlayOverlayConfig({ cardRectNorm })
        .then(setOverlay)
        .catch(() => {});
    },
    [services],
  );

  const isVisible = Boolean(overlay && overlay.visible);
  const hasOpenPopups = popupStack.length > 0;
  const showCardMode = overlay?.config.showCard ?? "always";
  const shiftGateSupported = overlay?.platform.shiftGateSupported !== false;
  const currentText = overlay?.currentText.trim() ?? "";
  const hookSessionActive = overlay ? isHookSessionActive(overlay) : false;
  const isCardVisible =
    isVisible &&
    hookSessionActive &&
    currentText.length > 0 &&
    resolveShowCardVisible(
      showCardMode,
      inputSnap.lookupKeyHeld,
      shiftGateSupported,
    );
  const hasOcrContent = Boolean(
    (overlay?.ocrLines && overlay.ocrLines.length > 0) ||
      (overlay?.ocrBlocks && overlay.ocrBlocks.length > 0) ||
      (overlay?.alignedSpans && overlay.alignedSpans.length > 0),
  );
  const readAlongActive = Boolean(readAlongNav && readAlongState);
  const showFullScreenLookup =
    isVisible && readAlongActive && gameModeStyle === "fullscreen";
  showFullScreenLookupRef.current = showFullScreenLookup;
  const showPopupLookup = isVisible && hasOpenPopups && !showFullScreenLookup;
  const pauseStatus = overlay?.pauseStatus;
  const isGamePaused = Boolean(overlay?.lookupPaused || pauseStatus?.paused);
  const activePauseReasons = pauseStatus?.activeReasons ?? [];
  const rawPauseNotice = pauseStatus?.notice?.trim() || null;
  const visiblePauseNotice =
    rawPauseNotice && rawPauseNotice !== dismissedPauseNotice
      ? rawPauseNotice
      : null;

  useEffect(() => {
    if (!rawPauseNotice) {
      setDismissedPauseNotice(null);
    } else if (
      dismissedPauseNotice !== null &&
      dismissedPauseNotice !== rawPauseNotice
    ) {
      setDismissedPauseNotice(null);
    }
  }, [rawPauseNotice, dismissedPauseNotice]);

  useEffect(() => {
    if (!showFullScreenLookup) return;
    if (!overlayRef.current?.config.autoPauseOnLookup) return;
    lookupPauseHeldRef.current = true;
    void servicesRef.current
      .setPlayLookupPause(true)
      .then(setOverlay)
      .catch(() => {});
    return () => {
      if (popupStackRef.current.length > 0) return;
      if (lookupPauseHeldRef.current) {
        lookupPauseHeldRef.current = false;
        void servicesRef.current
          .setPlayLookupPause(false)
          .then(setOverlay)
          .catch(() => {});
      }
    };
  }, [showFullScreenLookup]);

  const hintVisible =
    isVisible && overlay && !radialMenuOpen && !readAlongActive && !recentTextOpen
      ? shouldShowHintBar(
          overlay.config,
          overlay.platform,
          Boolean(currentText || hasOcrContent),
        )
      : false;

  const readAlongActiveUnit = useMemo(
    () =>
      readAlongNav && readAlongState
        ? getActiveUnit(readAlongNav, readAlongState)
        : null,
    [readAlongNav, readAlongState],
  );
  const readAlongActiveLine =
    readAlongNav && readAlongState
      ? readAlongNav.lines[readAlongState.lineIndex] ?? null
      : null;
  const readAlongActiveLineUnits = useMemo(
    () =>
      readAlongNav && readAlongState
        ? getLineUnits(readAlongNav, readAlongState.lineIndex, readAlongState.mode)
        : [],
    [readAlongNav, readAlongState],
  );

  const glyphs = useMemo(
    () => getGamepadGlyphs(effectiveGamepadFamily),
    [effectiveGamepadFamily],
  );

  // Report active interactive hit regions to the native OS click-through mask
  // synchronously after DOM commit so every open popup rect is registered immediately.
  useLayoutEffect(() => {
    syncHitRegions();
  }, [
    overlay,
    popupStack,
    isCardVisible,
    hintVisible,
    radialMenuOpen,
    readAlongActive,
    readAlongCheatSheetOpen,
    recentTextOpen,
    visiblePauseNotice,
    inputSnap.lookupKeyHeld,
    inputSnap.cardOutsideGameBounds,
    syncHitRegions,
  ]);

  const dictionaryOpacity = clampOverlayDictionaryOpacity(
    overlay?.config.dictionaryOpacity,
  );
  const { width: viewportWidth, height: viewportHeight } =
    resolveOverlayViewportSize(rootRef.current);
  const mainPointerAuto =
    isVisible &&
    (hasOpenPopups || radialMenuOpen || recentTextOpen || showFullScreenLookup);

  return (
    <main
      ref={rootRef}
      aria-label="Play Overlay Window"
      data-overlay-visible={isVisible ? "true" : "false"}
      data-overlay-mode={isVisible && overlay ? overlay.config.mode : undefined}
      data-lookup-key-held={
        isVisible ? (inputSnap.lookupKeyHeld ? "true" : "false") : undefined
      }
      data-card-outside-game={
        isVisible
          ? inputSnap.cardOutsideGameBounds
            ? "true"
            : "false"
          : undefined
      }
      data-read-along-active={
        isVisible && readAlongActive ? "true" : undefined
      }
      onClick={(e) => {
        if (popupStackRef.current.length === 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("[data-overlay-popup='true']")) return;
        if (target?.closest("[data-overlay-hit='radial-menu']")) return;
        if (target?.closest("[data-overlay-hit='read-along-bar']")) return;
        if (target?.closest("[data-overlay-hit='recent-text']")) return;
        if (target?.closest("[data-overlay-target-id]")) {
          const outcome = controllerRef.current?.resolveClick("text");
          if (outcome !== "dismiss_popup") return;
        }
        e.stopPropagation();
        if (readAlongActive) {
          setReadAlongFocusZone("text");
        }
        handleCloseAllPopups();
      }}
      className={`relative h-screen w-screen overflow-hidden bg-transparent select-none ${
        mainPointerAuto ? "pointer-events-auto" : "pointer-events-none"
      }`}
    >
      {/* Imperative plain-DOM OCR stage (z-index: 10); kept stably mounted across all React re-renders */}
      <div
        id="kyaru-ocr-words"
        ref={ocrStageRef}
        className="kyaru-ocr-stage"
        style={{ display: "none" }}
      />

      {/* Imperative plain-DOM Interactive Hook Card stage (z-index: 25) mounted above OCR */}
      <div
        id="kyaru-hook-card"
        ref={hookCardStageRef}
        className="kyaru-hook-card-stage"
        style={{ display: "none" }}
      />

      {/* Non-interactive Kyaru Vocab Marks overlay (z-index: 26, pointer-events: none) */}
      <div
        id="kyaru-vocab-marks"
        ref={vocabMarksStageRef}
        className="kyaru-vocab-marks-layer"
      />

      {/* Phase O6 Read-Along active unit highlight & free-cursor dot in Pop-up Game Mode */}
      {isVisible &&
        readAlongActive &&
        !showFullScreenLookup &&
        readAlongActiveUnit && (
          <div
            data-testid="read-along-cursor-highlight"
            className="kyaru-read-along-cursor"
            style={
              {
                left: `${readAlongActiveUnit.rect.x}px`,
                top: `${readAlongActiveUnit.rect.y}px`,
                width: `${Math.max(12, readAlongActiveUnit.rect.width)}px`,
                height: `${Math.max(16, readAlongActiveUnit.rect.height)}px`,
                "--kyaru-highlight-color":
                  overlay?.config.highlightColor ?? "#facc15",
              } as CSSProperties
            }
          />
        )}

      {isVisible &&
        readAlongActive &&
        !showFullScreenLookup &&
        readAlongState?.freeCursor && (
          <div
            data-testid="read-along-free-cursor"
            className="kyaru-read-along-free-cursor"
            style={
              {
                left: `${readAlongState.freeCursor.x}px`,
                top: `${readAlongState.freeCursor.y}px`,
                "--kyaru-highlight-color":
                  overlay?.config.highlightColor ?? "#facc15",
              } as CSSProperties
            }
          />
        )}

      {isVisible && (isGamePaused || visiblePauseNotice) && (
        <div className="pointer-events-none absolute right-4 top-4 z-30 flex flex-col items-end gap-2">
          {isGamePaused && (
            <button
              type="button"
              data-overlay-hit="pause-pill"
              data-pause-reasons={activePauseReasons.join(",")}
              onClick={(e) => {
                e.stopPropagation();
                void handleResumePause();
              }}
              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-neutral-950 shadow-lg cursor-pointer"
            >
              <PauseCircle className="h-3.5 w-3.5" />
              <span>Paused · Resume</span>
              <PlayCircle className="h-3.5 w-3.5" />
            </button>
          )}
          {visiblePauseNotice && (
            <div
              role="status"
              data-testid="overlay-pause-notice"
              data-overlay-hit="pause-pill"
              onClick={(e) => e.stopPropagation()}
              className="pointer-events-auto flex max-w-sm items-start gap-2 rounded-xl border border-amber-400/50 bg-neutral-950/92 px-3 py-2 text-xs text-amber-100 shadow-lg backdrop-blur-md"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="min-w-0 flex-1 leading-snug">
                {visiblePauseNotice}
              </span>
              <button
                type="button"
                aria-label="Dismiss pause notice"
                onClick={(e) => {
                  e.stopPropagation();
                  setDismissedPauseNotice(visiblePauseNotice);
                }}
                className="rounded p-0.5 text-amber-200/80 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {isVisible && hintVisible && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
          <HintBar
            lookupKey={lookupKey}
            visible={hintVisible}
            onDismiss={() => void handleDismissHint()}
          />
        </div>
      )}

      {/* Phase O6 Read-Along Floating Pill Bar (Pop-up Game Mode) */}
      {isVisible &&
        readAlongActive &&
        !showFullScreenLookup &&
        readAlongNav &&
        readAlongState && (
          <ReadAlongBar
            visible
            showReadAlongBar={overlay?.config.showReadAlongBar !== false}
            gamepadFamily={effectiveGamepadFamily}
            mode={readAlongState.mode}
            lineIndex={Math.max(
              0,
              readAlongNav.readingOrder.indexOf(readAlongState.lineIndex),
            )}
            lineCount={readAlongNav.lines.length}
            unitIndex={readAlongActiveUnit?.unitIndex ?? 0}
            unitCount={readAlongActiveLineUnits.length}
            vertical={Boolean(readAlongActiveLine?.vertical)}
            popupFocused={readAlongFocusZone === "popup"}
            activeLineRect={readAlongActiveLine?.rect ?? null}
            viewportHeight={viewportHeight}
            cheatSheetOpen={readAlongCheatSheetOpen}
            onToggleCheatSheet={() =>
              setReadAlongCheatSheetOpen((prev) => !prev)
            }
            onToggleMode={() => {
              const next = toggleStepMode(readAlongNav, readAlongState);
              setReadAlongState(next);
              applyReadAlongHighlight(readAlongNav, next);
            }}
            onExit={exitReadAlong}
          />
        )}

      {/* Phase O6 Full-Screen Lookup View (Full-Screen Game Mode) */}
      {showFullScreenLookup && readAlongNav && readAlongState && (
        <FullScreenLookupView
          services={services}
          nav={readAlongNav}
          navState={readAlongState}
          gamepadFamily={effectiveGamepadFamily}
          focusZone={readAlongFocusZone}
          popupRef={popupRef}
          workUid={effectiveWorkUid}
          matchedLength={readAlongMatchedLength}
          cheatSheetOpen={readAlongCheatSheetOpen}
          onToggleCheatSheet={() => setReadAlongCheatSheetOpen((prev) => !prev)}
          onSelectCursor={(lineIndex, charOffset) => {
            const next: WordNavState = {
              ...readAlongState,
              lineIndex,
              charOffset,
              freeCursor: null,
            };
            setReadAlongState(next);
            setReadAlongMatchedLength(null);
            applyReadAlongHighlight(readAlongNav, next);
          }}
          onToggleMode={() => {
            const next = toggleStepMode(readAlongNav, readAlongState);
            setReadAlongState(next);
            setReadAlongMatchedLength(null);
            applyReadAlongHighlight(readAlongNav, next);
          }}
          onFocusZoneChange={setReadAlongFocusZone}
          onLookupResolved={handlePopupLookupResolved}
          onClose={exitReadAlong}
        />
      )}

      {/* Phase O5 + O6 Anchored Hachidori Dictionary Popup Stack */}
      {showPopupLookup && (
        <OverlayDictionaryStack
          services={services}
          entries={popupStack}
          workUid={effectiveWorkUid}
          currentLineId={overlay?.currentLineId ?? null}
          dictionaryOpacity={dictionaryOpacity}
          lookupKey={lookupKey}
          lookupKeyHeld={inputSnap.lookupKeyHeld}
          hoverLookup={inputSnap.hoverLookupEnabled}
          hoverDelayMs={overlay?.config.hoverDelayMs}
          viewportWidth={viewportWidth}
          viewportHeight={viewportHeight}
          topPopupRef={popupRef}
          controller={
            readAlongActive
              ? {
                  active: readAlongFocusZone === "popup",
                  gamepadFamily: effectiveGamepadFamily,
                }
              : undefined
          }
          onPushChild={handlePushChildPopup}
          onFocusLevel={handleFocusPopupLevel}
          onPopTop={() => {
            if (readAlongActive && popupStackRef.current.length <= 1) {
              setReadAlongFocusZone("text");
            }
            handlePopTopPopup();
          }}
          onCloseAll={() => {
            if (readAlongActive) {
              setReadAlongFocusZone("text");
            }
            handleCloseAllPopups();
          }}
          onPointerOverPopupChange={handlePointerOverPopupChange}
          onLayoutChange={syncHitRegions}
        />
      )}

      {/* Phase O6 Recent Text History Selector */}
      {isVisible && recentTextOpen && (
        <div
          role="dialog"
          aria-label="Recent Text History"
          data-overlay-hit="recent-text"
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto fixed left-1/2 top-1/2 z-45 w-[min(92vw,540px)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-white/15 bg-neutral-950/94 p-4 text-neutral-100 shadow-2xl backdrop-blur-md"
        >
          <div className="mb-3 flex items-center justify-between gap-2 border-b border-white/10 pb-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
              <History className="h-4 w-4 text-[var(--m3-primary,#facc15)]" />
              <span>Recent Text</span>
            </span>
            <span className="text-[10px] text-neutral-300">
              {glyphs.confirm} Read-Along · {glyphs.cancel} Close
            </span>
          </div>

          {recentTextItems.length === 0 ? (
            <p className="py-6 text-center text-xs text-neutral-400">
              No recent hooked or OCR text lines yet.
            </p>
          ) : (
            <ul className="max-h-72 space-y-1.5 overflow-y-auto">
              {recentTextItems.map((item, idx) => {
                const selected = idx === recentTextIndex;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-recent-selected={selected ? "true" : undefined}
                      onClick={() => {
                        setRecentTextOpen(false);
                        enterReadAlong(item.text);
                      }}
                      className={`w-full rounded-xl border px-3 py-2 text-left text-sm transition cursor-pointer ${
                        selected
                          ? "border-[var(--m3-primary,#facc15)] bg-white/12 text-white"
                          : "border-white/10 bg-white/5 text-neutral-200 hover:bg-white/10"
                      }`}
                      lang="ja"
                    >
                      {item.text}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Phase O6 Customizable 8-Slot Radial Menu & Steam Deck Text Hooker Submenu */}
      {isVisible && (
        <RadialMenu
          ref={radialMenuRef}
          open={radialMenuOpen}
          config={radialConfig}
          sourceMode={overlay?.textSourceMode ?? "ocr"}
          family={effectiveGamepadFamily}
          deadzone={overlay?.config.gamepad?.deadzone}
          initialView={radialInitialView}
          autoOcrEnabled={autoOcrEnabled}
          lookupPaused={isGamePaused}
          readAlongActive={readAlongActive}
          openTextHookerInline
          onSelectAction={({ slotId }) => executeRadialAction(slotId)}
          onClose={() => {
            setRadialMenuOpen(false);
            setPreviewCardRectNorm(null);
          }}
          hookThreads={hookThreads}
          onSelectHookThread={handleSelectHookThread}
          showCard={overlay?.config.showCard ?? "always"}
          onChangeShowCard={handleChangeShowCard}
          cardLook={overlay?.config.cardLook ?? "theme"}
          onChangeCardLook={handleChangeCardLook}
          autoAlign={overlay?.config.autoAlign ?? true}
          onChangeAutoAlign={handleChangeAutoAlign}
          cardRectNorm={previewCardRectNorm ?? overlay?.config.cardRectNorm}
          onPreviewCardRectNorm={setPreviewCardRectNorm}
          onCommitCardRectNorm={handleCommitCardRectNorm}
          onCancelCardRectNorm={() => setPreviewCardRectNorm(null)}
          onOpenTextHookerSubmenu={() => void refreshHookThreads()}
        />
      )}
    </main>
  );
}
