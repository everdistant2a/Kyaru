import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { BookOpen, PauseCircle, PlayCircle, X } from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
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
import { VocabMarksLayer, type VocabMarkTerm } from "./VocabMarksLayer";
import "./overlay-text.css";
import "./hook-card.css";

export interface OverlayWindowAppProps {
  services: AppServices;
  workUid?: string | null;
}

interface PendingLookupSelection {
  query: string;
  sentence: string;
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

function clampDictOpacity(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0.96;
  return Math.min(1, Math.max(0.1, value));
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
  const [lookup, setLookup] = useState<PendingLookupSelection | null>(null);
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
  const lookupRef = useRef<PendingLookupSelection | null>(null);
  lookupRef.current = lookup;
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
        lookupSeqRef.current += 1;
        ocrLayerRef.current?.clearMatch();
        ocrLayerRef.current?.setPopupOpen(false);
        hookCardLayerRef.current?.clearMatch();
        setLookup(null);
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
    const popupOpen = lookupRef.current !== null;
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
    ocrLayerRef.current?.setPopupOpen(lookup !== null);
  }, [lookup]);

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

  const handleLookup = useCallback(
    async (query: string, sentence: string, byHover = false) => {
      const cleaned = query.trim();
      if (!cleaned) return;
      ocrLayerRef.current?.setPopupOpen(true);
      setLookup({ query: cleaned, sentence });
      controllerRef.current?.setPopupState(true, byHover);
      if (overlayRef.current?.config.autoPauseOnLookup) {
        try {
          const next = await services.setPlayLookupPause(true);
          setOverlay(next);
        } catch {
          // Ignore pause failures over non-desktop edges
        }
      }
    },
    [services],
  );

  const handleHookHitLookup = useCallback(
    async (hit: HookCardHitTestResult, byHover = false) => {
      const cleaned = hit.query.trim();
      if (!cleaned) return;

      lookupSeqRef.current += 1;
      const seq = lookupSeqRef.current;

      const firstToken = segmentJapaneseForOverlay(cleaned)[0]?.text ?? "";
      const initialLen = Math.max(
        1,
        Array.from(firstToken.trim() || Array.from(cleaned)[0] || "").length,
      );
      ocrLayerRef.current?.clearMatch();
      ocrLayerRef.current?.setPopupOpen(true);
      hookCardLayerRef.current?.applyMatch(hit.charOffset, initialLen);

      await handleLookup(cleaned, hit.sentence, byHover);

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
            }
          })
          .catch(() => {});
      }
    },
    [handleLookup, services],
  );

  const handleOcrHitLookup = useCallback(
    async (hit: OcrHitTestResult, byHover = false) => {
      const cleaned = hit.query.trim();
      if (!cleaned) return;

      lookupSeqRef.current += 1;
      const seq = lookupSeqRef.current;

      const firstToken = segmentJapaneseForOverlay(cleaned)[0]?.text ?? "";
      const initialLen = Math.max(
        1,
        Array.from(firstToken.trim() || Array.from(cleaned)[0] || "").length,
      );
      hookCardLayerRef.current?.clearMatch();
      ocrLayerRef.current?.setPopupOpen(true);
      ocrLayerRef.current?.applyMatch(hit.boxIndex, hit.charOffset, initialLen);

      const contextSentence = overlayRef.current?.currentText || hit.sentence;
      await handleLookup(cleaned, contextSentence, byHover);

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
            }
          })
          .catch(() => {});
      }
    },
    [handleLookup, services],
  );

  useEffect(() => {
    handleHookHitLookupRef.current = handleHookHitLookup;
  }, [handleHookHitLookup]);

  useEffect(() => {
    handleOcrHitLookupRef.current = handleOcrHitLookup;
  }, [handleOcrHitLookup]);

  const closeLookup = useCallback(() => {
    lookupSeqRef.current += 1;
    ocrLayerRef.current?.clearMatch();
    ocrLayerRef.current?.setPopupOpen(false);
    hookCardLayerRef.current?.clearMatch();
    setLookup(null);
    controllerRef.current?.setPopupState(false, false);
  }, []);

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

  // Report active interactive hit regions to the native OS click-through mask.
  useEffect(() => {
    syncHitRegions();
  }, [
    overlay,
    lookup,
    isCardVisible,
    hintVisible,
    inputSnap.lookupKeyHeld,
    inputSnap.cardOutsideGameBounds,
    syncHitRegions,
  ]);

  const dictionaryOpacity = clampDictOpacity(overlay?.config.dictionaryOpacity);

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
        if (!lookup) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("[data-overlay-popup='true']")) return;
        if (target?.closest("[data-overlay-target-id]")) return;
        e.stopPropagation();
        closeLookup();
      }}
      className={`relative h-screen w-screen overflow-hidden bg-transparent select-none ${
        isVisible && lookup ? "pointer-events-auto" : "pointer-events-none"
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
            onClick={() => void handleResumePause()}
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

      {isVisible && lookup && (
        <div
          role="region"
          aria-label="Overlay Dictionary Lookup"
          data-overlay-popup="true"
          data-overlay-hit="popup"
          style={
            {
              "--kyaru-dict-opacity": String(dictionaryOpacity),
              opacity: dictionaryOpacity,
            } as CSSProperties
          }
          onMouseEnter={() => controllerRef.current?.setPointerOverPopup(true)}
          onMouseLeave={() => controllerRef.current?.setPointerOverPopup(false)}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto fixed bottom-6 right-6 z-40 w-[min(420px,calc(100vw-2rem))] rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3 shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-[var(--m3-on-surface)]">
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
              <span lang="ja" className="truncate">
                {lookup.query}
              </span>
            </span>
            <button
              type="button"
              aria-label="Close dictionary lookup"
              onClick={closeLookup}
              className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <DictionaryPopup
            services={services}
            inline
            recordTelemetry
            context={{
              query: lookup.query,
              sentence: lookup.sentence,
              workUid: effectiveWorkUid ?? undefined,
            }}
            onClose={closeLookup}
          />
        </div>
      )}
    </main>
  );
}
