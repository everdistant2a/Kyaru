import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PauseCircle, PlayCircle } from "lucide-react";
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
  LookupKey,
  OverlayPixelRect,
  OverlayStateSnapshot,
} from "../services/types";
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
import { VocabMarksLayer, type VocabMarkTerm } from "./VocabMarksLayer";
import "./overlay-text.css";
import "./hook-card.css";

export interface OverlayWindowAppProps {
  services: AppServices;
  workUid?: string | null;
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

  const overlayRef = useRef<OverlayStateSnapshot | null>(null);
  overlayRef.current = overlay;
  const popupStackRef = useRef<OverlayPopupEntry[]>([]);
  popupStackRef.current = popupStack;
  const servicesRef = useRef<AppServices>(services);
  servicesRef.current = services;
  const lookupKeyHeldRef = useRef<boolean>(false);
  lookupKeyHeldRef.current = inputSnap.lookupKeyHeld;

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
    const effectiveClickThrough = resolveEffectiveClickThrough(snap.config);
    const allowClickThrough = resolveOverlayAllowClickThrough(snap.config, {
      popupOpen,
      cardOutsideGameBounds: cardOutside,
    });
    const restrictToOutsideCard =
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
          hitName === "popup";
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
    controllerRef.current?.configure(overlay.config, overlay.platform);

    const { width: vpW, height: vpH } = resolveOverlayViewportSize(
      rootRef.current,
    );
    const layout = buildHookCardLayout(
      overlay,
      lookupKeyHeldRef.current,
      vpW,
      vpH,
    );

    hookCardLayerRef.current?.update(layout.updateInput);
    const outsideGame =
      hookCardLayerRef.current?.isOutsideGameBounds() ?? false;
    controllerRef.current?.setCardOutsideGameBounds(outsideGame);

    ocrLayerRef.current?.update({
      snapshot: overlay,
      viewportWidth: vpW,
      viewportHeight: vpH,
      hookSessionActive: layout.hookSessionActive,
      ocrOtherText: overlay.ocrOtherText ?? true,
      hookText: layout.dialogueText,
      hookCardVisible: hookCardLayerRef.current?.isVisible() ?? false,
      hookCardRect: hookCardLayerRef.current?.getCardPixelRect() ?? null,
    });

    refreshVocabMarks();
  }, [overlay, refreshVocabMarks]);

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
      if (
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "m"
      ) {
        event.preventDefault();
        void services.minePlayLine({}).catch(() => {});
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

  const clearPopupSideEffects = useCallback(() => {
    lookupSeqRef.current += 1;
    ocrLayerRef.current?.clearMatch();
    ocrLayerRef.current?.setPopupOpen(false);
    hookCardLayerRef.current?.clearMatch();
    controllerRef.current?.setPopupState(false, false);
  }, []);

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
    try {
      const next = await services.setPlayLookupPause(false);
      setOverlay(next);
    } catch {
      // Ignore
    }
  }, [services]);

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
  const hintVisible =
    isVisible && overlay
      ? shouldShowHintBar(
          overlay.config,
          overlay.platform,
          Boolean(currentText || hasOcrContent),
        )
      : false;

  // Report active interactive hit regions to the native OS click-through mask
  // synchronously after DOM commit so every open popup rect is registered immediately.
  useLayoutEffect(() => {
    syncHitRegions();
  }, [
    overlay,
    popupStack,
    isCardVisible,
    hintVisible,
    inputSnap.lookupKeyHeld,
    inputSnap.cardOutsideGameBounds,
    syncHitRegions,
  ]);

  const dictionaryOpacity = clampOverlayDictionaryOpacity(
    overlay?.config.dictionaryOpacity,
  );
  const { width: viewportWidth, height: viewportHeight } =
    resolveOverlayViewportSize(rootRef.current);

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
      onClick={(e) => {
        if (popupStackRef.current.length === 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("[data-overlay-popup='true']")) return;
        if (target?.closest("[data-overlay-target-id]")) {
          const outcome = controllerRef.current?.resolveClick("text");
          if (outcome !== "dismiss_popup") return;
        }
        e.stopPropagation();
        handleCloseAllPopups();
      }}
      className={`relative h-screen w-screen overflow-hidden bg-transparent select-none ${
        isVisible && hasOpenPopups ? "pointer-events-auto" : "pointer-events-none"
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

      {isVisible && overlay?.lookupPaused && (
        <div className="pointer-events-auto absolute right-4 top-4 z-30 flex items-center gap-2">
          <button
            type="button"
            data-overlay-hit="pause-pill"
            onClick={(e) => {
              e.stopPropagation();
              void handleResumePause();
            }}
            className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-neutral-950 shadow-lg cursor-pointer"
          >
            <PauseCircle className="h-3.5 w-3.5" />
            <span>Paused · Resume</span>
            <PlayCircle className="h-3.5 w-3.5" />
          </button>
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

      {isVisible && hasOpenPopups && (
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
          onPushChild={handlePushChildPopup}
          onFocusLevel={handleFocusPopupLevel}
          onPopTop={handlePopTopPopup}
          onCloseAll={handleCloseAllPopups}
          onPointerOverPopupChange={handlePointerOverPopupChange}
          onLayoutChange={syncHitRegions}
        />
      )}
    </main>
  );
}
