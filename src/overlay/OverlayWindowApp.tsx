import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { BookOpen, PauseCircle, PlayCircle, Sparkles, X } from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import {
  segmentJapaneseForOverlay,
  sliceOverlayLookupText,
} from "../play/hookAlign";
import type {
  AppServices,
  CardLook,
  LookupKey,
  OverlayPixelRect,
  OverlayStateSnapshot,
} from "../services/types";
import { HintBar } from "./HintBar";
import {
  collectElementPixelRect,
  OverlayInputController,
  resolveEffectiveClickThrough,
  shouldShowHintBar,
  type OverlayInputSnapshot,
} from "./inputController";
import { OcrTextLayer, type OcrHitTestResult } from "./OcrTextLayer";
import "./overlay-text.css";

export interface OverlayWindowAppProps {
  services: AppServices;
  workUid?: string | null;
}

interface PendingLookupSelection {
  query: string;
  sentence: string;
}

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

function cardSurfaceClass(look: CardLook): string {
  switch (look) {
    case "light":
      return "bg-white text-neutral-900 border-black/15";
    case "dark":
      return "bg-neutral-950 text-neutral-100 border-white/15";
    case "blend":
      return "bg-black/70 text-white border-white/15 backdrop-blur-md";
    case "transparent":
      return "bg-transparent text-transparent border-transparent";
    case "theme":
    default:
      return "bg-[var(--m3-surface)] text-[var(--m3-on-surface)] border-[var(--border-subtle)]";
  }
}

function clampDictOpacity(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0.96;
  return Math.min(1, Math.max(0.1, value));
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
  });

  const overlayRef = useRef<OverlayStateSnapshot | null>(null);
  overlayRef.current = overlay;
  const lookupRef = useRef<PendingLookupSelection | null>(null);
  lookupRef.current = lookup;
  const servicesRef = useRef<AppServices>(services);
  servicesRef.current = services;

  const targetLookupMapRef = useRef<Map<string, PendingLookupSelection>>(
    new Map(),
  );
  const rootRef = useRef<HTMLElement | null>(null);
  const ocrStageRef = useRef<HTMLDivElement | null>(null);
  const ocrLayerRef = useRef<OcrTextLayer | null>(null);
  const lookupSeqRef = useRef(0);

  const syncHitRegionsRef = useRef<() => void>(() => {});
  const handleLookupRef = useRef<
    (query: string, sentence: string, byHover?: boolean) => Promise<void>
  >(async () => {});
  const handleOcrHitLookupRef = useRef<
    (hit: OcrHitTestResult, byHover?: boolean) => Promise<void>
  >(async () => {});

  const controllerRef = useRef<OverlayInputController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new OverlayInputController({
      onOpenHoverLookup: (targetId) => {
        if (targetId.startsWith("ocr-box-")) {
          const hit = ocrLayerRef.current?.getLastHitForTarget(targetId);
          if (hit) {
            void handleOcrHitLookupRef.current(hit, true);
          }
          return;
        }
        const entry = targetLookupMapRef.current.get(targetId);
        if (entry) {
          void handleLookupRef.current(entry.query, entry.sentence, true);
        }
      },
      onCloseHoverLookup: () => {
        lookupSeqRef.current += 1;
        ocrLayerRef.current?.clearMatch();
        ocrLayerRef.current?.setPopupOpen(false);
        setLookup(null);
      },
      onChange: (snap) => {
        setInputSnap(snap);
      },
    });
  }

  // Mount imperative plain-DOM OCR renderer once onto the stable `#kyaru-ocr-words` ref.
  useEffect(() => {
    const stageEl = ocrStageRef.current;
    if (!stageEl) return;

    const layer = new OcrTextLayer(stageEl, {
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
        syncHitRegionsRef.current();
      },
    });
    ocrLayerRef.current = layer;

    if (overlayRef.current) {
      layer.update({ snapshot: overlayRef.current });
    }

    return () => {
      layer.dispose();
      ocrLayerRef.current = null;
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

  useEffect(() => {
    if (!overlay) return;
    controllerRef.current?.configure(overlay.config, overlay.platform);
    ocrLayerRef.current?.update({ snapshot: overlay });
  }, [overlay]);

  useEffect(() => {
    ocrLayerRef.current?.setHoveredTargetId(inputSnap.hoveredTargetId);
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

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || !services.subscribePlayOverlayPointer) return;
    return services.subscribePlayOverlayPointer((ev) => {
      const el =
        typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(ev.x, ev.y)
          : null;
      const overPopup = Boolean(el?.closest("[data-overlay-popup='true']"));

      const ocrHit = !overPopup
        ? (ocrLayerRef.current?.hitTestPoint(ev.x, ev.y) ?? null)
        : null;

      if (ocrHit) {
        ocrLayerRef.current?.setSyntheticPointerHover(
          ocrHit.boxIndex,
          ocrHit.charOffset,
        );
        controller.handlePointerFeed(ev, ocrHit.targetId, overPopup);
        return;
      }

      ocrLayerRef.current?.setSyntheticPointerHover(null);
      const targetEl = el?.closest("[data-overlay-target-id]");
      const targetId = targetEl?.getAttribute("data-overlay-target-id") ?? null;
      controller.handlePointerFeed(ev, targetId, overPopup);
    });
  }, [services]);

  const segments = useMemo(
    () => segmentJapaneseForOverlay(overlay?.currentText ?? ""),
    [overlay?.currentText],
  );

  useEffect(() => {
    const map = new Map<string, PendingLookupSelection>();
    if (overlay) {
      const sentence = overlay.currentText;
      for (const seg of segments) {
        if (seg.text.trim().length === 0) continue;
        const query =
          sliceOverlayLookupText(sentence, seg.charOffset) || seg.text;
        map.set(`seg-${seg.charOffset}`, { query, sentence });
      }
    }
    targetLookupMapRef.current = map;
  }, [overlay, segments]);

  const handleLookup = useCallback(
    async (query: string, sentence: string, byHover = false) => {
      const cleaned = query.trim();
      if (!cleaned) return;
      ocrLayerRef.current?.setPopupOpen(true);
      setLookup({ query: cleaned, sentence });
      controllerRef.current?.setPopupState(true, byHover);
      if (overlay?.config.autoPauseOnLookup) {
        try {
          const next = await services.setPlayLookupPause(true);
          setOverlay(next);
        } catch {
          // Ignore pause failures over non-desktop edges
        }
      }
    },
    [overlay?.config.autoPauseOnLookup, services],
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
    handleLookupRef.current = handleLookup;
  }, [handleLookup]);

  useEffect(() => {
    handleOcrHitLookupRef.current = handleOcrHitLookup;
  }, [handleOcrHitLookup]);

  const closeLookup = useCallback(() => {
    lookupSeqRef.current += 1;
    ocrLayerRef.current?.clearMatch();
    ocrLayerRef.current?.setPopupOpen(false);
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
  const isCardVisible =
    showCardMode === "always" ||
    (showCardMode === "while_holding_lookup" && inputSnap.lookupKeyHeld);
  const currentText = overlay?.currentText.trim() ?? "";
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

  const syncHitRegions = useCallback(() => {
    const root = rootRef.current;
    const snap = overlayRef.current;
    if (!snap || !snap.visible || !root) {
      void servicesRef.current.setPlayOverlayHitRegions([], true).catch(() => {});
      return;
    }
    const nodes = root.querySelectorAll("[data-overlay-hit]");
    const rects: OverlayPixelRect[] = [];
    for (const node of nodes) {
      if (node.getAttribute("data-swallowed") === "true") continue;
      const rect = collectElementPixelRect(node);
      if (rect) rects.push(rect);
    }
    const allowClickThrough =
      !lookupRef.current && resolveEffectiveClickThrough(snap.config);
    void servicesRef.current
      .setPlayOverlayHitRegions(rects, allowClickThrough)
      .catch(() => {});
  }, []);

  syncHitRegionsRef.current = syncHitRegions;

  // Report active interactive hit regions to the native OS click-through mask.
  useEffect(() => {
    syncHitRegions();
  }, [
    overlay,
    lookup,
    isCardVisible,
    hintVisible,
    inputSnap.lookupKeyHeld,
    syncHitRegions,
  ]);

  const cardLook: CardLook = overlay?.config.cardLook ?? "theme";
  const isFloating = (overlay?.config.mode ?? "floating_card") === "floating_card";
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
      {/* Imperative plain-DOM OCR stage; kept stably mounted across all React re-renders */}
      <div
        id="kyaru-ocr-words"
        ref={ocrStageRef}
        className="kyaru-ocr-stage"
        style={{ display: "none" }}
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

      {isVisible && overlay && isCardVisible && isFloating && currentText && (
        <div className="pointer-events-none relative z-10 flex h-full w-full flex-col items-center justify-end p-6">
          <div
            data-overlay-card="floating"
            data-card-look={cardLook}
            data-overlay-hit="floating-card"
            style={{
              fontSize: `${overlay.config.fontSizePx}px`,
              maxWidth: `${overlay.config.maxWidthPx}px`,
            }}
            className="pointer-events-auto relative w-full rounded-2xl border px-5 py-4 shadow-xl"
            onMouseLeave={() => controllerRef.current?.handlePointerTarget(null)}
          >
            <div
              aria-hidden="true"
              style={{ opacity: overlay.config.opacity }}
              className={`pointer-events-none absolute inset-0 rounded-2xl border ${cardSurfaceClass(cardLook)}`}
            />
            <div className="relative z-10 flex items-start justify-between gap-3">
              <p lang="ja" className="flex flex-wrap items-baseline leading-relaxed">
                {segments.map((seg) => {
                  if (seg.text.trim().length === 0) {
                    return <span key={`sp-${seg.charOffset}`}>{seg.text}</span>;
                  }
                  const targetId = `seg-${seg.charOffset}`;
                  const isSyntheticHover =
                    inputSnap.hoveredTargetId === targetId;
                  const query = sliceOverlayLookupText(
                    overlay.currentText,
                    seg.charOffset,
                  );
                  return (
                    <button
                      key={targetId}
                      type="button"
                      data-overlay-target-id={targetId}
                      data-hover={isSyntheticHover ? "true" : undefined}
                      onMouseEnter={() =>
                        controllerRef.current?.handlePointerTarget(targetId)
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        ocrLayerRef.current?.clearMatch();
                        void handleLookup(
                          query || seg.text,
                          overlay.currentText,
                        );
                      }}
                      className={`rounded px-0.5 text-left transition hover:bg-[var(--m3-primary-container)] hover:text-[var(--m3-on-primary-container)] focus:bg-[var(--m3-primary-container)] focus:outline-none cursor-pointer ${
                        isSyntheticHover
                          ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                          : ""
                      }`}
                    >
                      {seg.text}
                    </button>
                  );
                })}
              </p>
              <button
                type="button"
                aria-label="Mine latest line"
                onClick={(e) => {
                  e.stopPropagation();
                  void services.minePlayLine({}).catch(() => {});
                }}
                className="shrink-0 rounded-full bg-[var(--m3-primary)] p-2 text-[var(--m3-on-primary)] shadow transition hover:opacity-90 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <HintBar
            lookupKey={lookupKey}
            visible={hintVisible}
            onDismiss={() => void handleDismissHint()}
          />
        </div>
      )}

      {isVisible && !isFloating && hintVisible && (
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
              workUid: workUid ?? undefined,
            }}
            onClose={closeLookup}
          />
        </div>
      )}
    </main>
  );
}
