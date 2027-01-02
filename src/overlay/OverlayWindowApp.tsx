import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, PauseCircle, PlayCircle, Sparkles, X } from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import {
  segmentJapaneseForOverlay,
  sliceOverlayLookupText,
} from "../play/hookAlign";
import type {
  AppServices,
  CardLook,
  GlyphAlignmentSpan,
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

function isNormalizedSpan(span: GlyphAlignmentSpan): boolean {
  return (
    span.x >= 0 &&
    span.y >= 0 &&
    span.width > 0 &&
    span.height > 0 &&
    span.width <= 1 &&
    span.height <= 1 &&
    span.x + span.width <= 1.0001 &&
    span.y + span.height <= 1.0001
  );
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

  const targetLookupMapRef = useRef<Map<string, PendingLookupSelection>>(
    new Map(),
  );
  const rootRef = useRef<HTMLElement | null>(null);
  const handleLookupRef = useRef<
    (query: string, sentence: string, byHover?: boolean) => Promise<void>
  >(async () => {});

  const controllerRef = useRef<OverlayInputController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new OverlayInputController({
      onOpenHoverLookup: (targetId) => {
        const entry = targetLookupMapRef.current.get(targetId);
        if (entry) {
          void handleLookupRef.current(entry.query, entry.sentence, true);
        }
      },
      onCloseHoverLookup: () => {
        setLookup(null);
      },
      onChange: (snap) => {
        setInputSnap(snap);
      },
    });
  }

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
    if (!overlay || !controllerRef.current) return;
    controllerRef.current.configure(overlay.config, overlay.platform);
  }, [overlay]);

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
      const targetEl = el?.closest("[data-overlay-target-id]");
      const targetId = targetEl?.getAttribute("data-overlay-target-id") ?? null;
      const overPopup = Boolean(el?.closest("[data-overlay-popup='true']"));
      controller.handlePointerFeed(ev, targetId, overPopup);
    });
  }, [services]);

  const segments = useMemo(
    () => segmentJapaneseForOverlay(overlay?.currentText ?? ""),
    [overlay?.currentText],
  );

  const spanStageBounds = useMemo(() => {
    let maxRight = 1280;
    let maxBottom = 720;
    for (const span of overlay?.alignedSpans ?? []) {
      if (!isNormalizedSpan(span)) {
        maxRight = Math.max(maxRight, span.x + span.width);
        maxBottom = Math.max(maxBottom, span.y + span.height);
      }
    }
    return { width: maxRight, height: maxBottom };
  }, [overlay?.alignedSpans]);

  useEffect(() => {
    const map = new Map<string, PendingLookupSelection>();
    if (overlay) {
      const sentence = overlay.currentText;
      for (const seg of segments) {
        if (seg.text.trim().length === 0) continue;
        const query = sliceOverlayLookupText(sentence, seg.charOffset) || seg.text;
        map.set(`seg-${seg.charOffset}`, { query, sentence });
      }
      overlay.alignedSpans.forEach((span, idx) => {
        map.set(`span-${span.sourceLineIndex}-${idx}`, {
          query: span.text,
          sentence: sentence || span.text,
        });
      });
    }
    targetLookupMapRef.current = map;
  }, [overlay, segments]);

  const handleLookup = useCallback(
    async (query: string, sentence: string, byHover = false) => {
      const cleaned = query.trim();
      if (!cleaned) return;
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

  useEffect(() => {
    handleLookupRef.current = handleLookup;
  }, [handleLookup]);

  const closeLookup = useCallback(() => {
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

  const showCardMode = overlay?.config.showCard ?? "always";
  const isCardVisible =
    showCardMode === "always" ||
    (showCardMode === "while_holding_lookup" && inputSnap.lookupKeyHeld);
  const currentText = overlay?.currentText.trim() ?? "";
  const hintVisible = overlay
    ? shouldShowHintBar(
        overlay.config,
        overlay.platform,
        Boolean(currentText || overlay.alignedSpans.length > 0),
      )
    : false;

  // Report active interactive hit regions to the native OS click-through mask.
  useEffect(() => {
    const root = rootRef.current;
    if (!overlay || !overlay.visible || !root) {
      void services.setPlayOverlayHitRegions([], true).catch(() => {});
      return;
    }
    const nodes = root.querySelectorAll("[data-overlay-hit]");
    const rects: OverlayPixelRect[] = [];
    for (const node of nodes) {
      const rect = collectElementPixelRect(node);
      if (rect) rects.push(rect);
    }
    const allowClickThrough =
      !lookup && resolveEffectiveClickThrough(overlay.config);
    void services
      .setPlayOverlayHitRegions(rects, allowClickThrough)
      .catch(() => {});
  }, [
    overlay,
    lookup,
    isCardVisible,
    hintVisible,
    inputSnap.lookupKeyHeld,
    services,
  ]);

  if (!overlay || !overlay.visible) {
    return (
      <main
        ref={rootRef}
        aria-label="Play Overlay Window"
        data-overlay-visible="false"
        className="h-screen w-screen bg-transparent"
      />
    );
  }

  const cardLook: CardLook = overlay.config.cardLook ?? "theme";
  const isFloating = overlay.config.mode === "floating_card";

  return (
    <main
      ref={rootRef}
      aria-label="Play Overlay Window"
      data-overlay-visible="true"
      data-overlay-mode={overlay.config.mode}
      data-lookup-key-held={inputSnap.lookupKeyHeld ? "true" : "false"}
      onClick={(e) => {
        if (!lookup) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("[data-overlay-popup='true']")) return;
        if (target?.closest("[data-overlay-target-id]")) return;
        e.stopPropagation();
        closeLookup();
      }}
      className={`relative h-screen w-screen overflow-hidden bg-transparent select-none ${
        lookup ? "pointer-events-auto" : "pointer-events-none"
      }`}
    >
      {overlay.lookupPaused && (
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

      {isCardVisible && isFloating && currentText && (
        <div className="pointer-events-none flex h-full w-full flex-col items-center justify-end p-6">
          <div
            data-overlay-card="floating"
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

      {!isFloating && overlay.alignedSpans.length > 0 && (
        <div
          data-overlay-card="aligned"
          className="pointer-events-none absolute inset-0"
        >
          {overlay.alignedSpans.map((span, idx) => {
            const normalized = isNormalizedSpan(span);
            const leftPct = normalized
              ? span.x * 100
              : (span.x / spanStageBounds.width) * 100;
            const topPct = normalized
              ? span.y * 100
              : (span.y / spanStageBounds.height) * 100;
            const widthPct = normalized
              ? span.width * 100
              : (span.width / spanStageBounds.width) * 100;
            const heightPct = normalized
              ? span.height * 100
              : (span.height / spanStageBounds.height) * 100;
            const targetId = `span-${span.sourceLineIndex}-${idx}`;
            const isSyntheticHover = inputSnap.hoveredTargetId === targetId;
            return (
              <button
                key={targetId}
                type="button"
                data-overlay-hit={targetId}
                data-overlay-target-id={targetId}
                data-hover={isSyntheticHover ? "true" : undefined}
                onMouseEnter={() =>
                  controllerRef.current?.handlePointerTarget(targetId)
                }
                onMouseLeave={() =>
                  controllerRef.current?.handlePointerTarget(null)
                }
                onClick={(e) => {
                  e.stopPropagation();
                  void handleLookup(span.text, overlay.currentText || span.text);
                }}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  width: `${widthPct}%`,
                  height: `${heightPct}%`,
                }}
                className={`pointer-events-auto absolute flex items-center overflow-hidden rounded border bg-transparent text-left transition hover:border-[var(--m3-primary)]/70 hover:bg-[var(--m3-primary-container)]/25 hover:text-[var(--m3-on-surface)] cursor-pointer ${
                  isSyntheticHover
                    ? "border-[var(--m3-primary)]/70 bg-[var(--m3-primary-container)]/25 text-[var(--m3-on-surface)]"
                    : "border-transparent text-transparent"
                }`}
              >
                <span lang="ja" className="truncate">
                  {span.text}
                </span>
              </button>
            );
          })}
          {hintVisible && (
            <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
              <HintBar
                lookupKey={lookupKey}
                visible={hintVisible}
                onDismiss={() => void handleDismissHint()}
              />
            </div>
          )}
        </div>
      )}

      {lookup && (
        <div
          role="region"
          aria-label="Overlay Dictionary Lookup"
          data-overlay-popup="true"
          data-overlay-hit="popup"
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
