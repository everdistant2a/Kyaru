import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Crosshair,
  EyeOff,
  Gamepad2,
  Layers,
  PauseCircle,
  PlayCircle,
  Sparkles,
  X,
} from "lucide-react";
import { DictionaryPopup } from "../dictionary/DictionaryPopup";
import type {
  AppServices,
  GamepadMode,
  GlyphAlignmentSpan,
  OcrLine,
  OverlayMode,
  OverlayStateSnapshot,
} from "../services/types";
import {
  computeInteractiveRects,
  segmentJapaneseForOverlay,
  sliceOverlayLookupText,
} from "./hookAlign";
import { alignHookToOcrBoxes } from "./ocr/incremental";

export interface PlayOverlayViewProps {
  services: AppServices;
  overlay: OverlayStateSnapshot;
  workUid?: string | null;
  standalone?: boolean;
  onOverlayChange: (next: OverlayStateSnapshot) => void;
  onMineLatest: () => void;
  onClose: () => void;
}

interface PendingLookupSelection {
  query: string;
  sentence: string;
  openPopup: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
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

export function PlayOverlayView({
  services,
  overlay,
  workUid = null,
  standalone = false,
  onOverlayChange,
  onMineLatest,
  onClose,
}: PlayOverlayViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lookupSelection, setLookupSelection] =
    useState<PendingLookupSelection | null>(null);

  useEffect(() => {
    if (!standalone) return;
    void services.setWindowTitle("Overlay");
  }, [services, standalone]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) {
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
        onMineLatest();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onMineLatest]);

  const segments = useMemo(
    () => segmentJapaneseForOverlay(overlay.currentText),
    [overlay.currentText],
  );

  const interactiveRects = useMemo(
    () => computeInteractiveRects(overlay, 1280, 720),
    [overlay],
  );

  const spanStageBounds = useMemo(() => {
    let maxRight = 1280;
    let maxBottom = 720;
    for (const span of overlay.alignedSpans) {
      if (!isNormalizedSpan(span)) {
        maxRight = Math.max(maxRight, span.x + span.width);
        maxBottom = Math.max(maxBottom, span.y + span.height);
      }
    }
    return { width: maxRight, height: maxBottom };
  }, [overlay.alignedSpans]);

  const applyConfigPatch = useCallback(
    async (patch: Parameters<AppServices["updatePlayOverlayConfig"]>[0]) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const next = await services.updatePlayOverlayConfig(patch);
        onOverlayChange(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, onOverlayChange, services],
  );

  const handleModeChange = (mode: OverlayMode) => {
    if (overlay.config.mode === mode) return;
    void applyConfigPatch({ mode });
  };

  const handleToggleGamepadMode = () => {
    const nextMode: GamepadMode =
      overlay.config.gamepadMode === "game" ? "lookup" : "game";
    void applyConfigPatch({ gamepadMode: nextMode });
  };

  const handleToggleAutoPause = () => {
    void applyConfigPatch({
      autoPauseOnLookup: !overlay.config.autoPauseOnLookup,
    });
  };

  const handleTriggerLookupTarget = useCallback(
    async (query: string, sentence: string) => {
      const cleanedQuery = query.trim();
      if (!cleanedQuery) return;
      setError(null);
      setLookupSelection({
        query: cleanedQuery,
        sentence,
        openPopup: true,
      });
      if (overlay.config.autoPauseOnLookup) {
        try {
          const next = await services.setPlayLookupPause(true);
          onOverlayChange(next);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [onOverlayChange, overlay.config.autoPauseOnLookup, services],
  );

  const handleResumeLookupPause = async () => {
    setError(null);
    try {
      const next = await services.setPlayLookupPause(false);
      onOverlayChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAlignWithOcr = async () => {
    const text = overlay.currentText.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const rawLines = text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const linesToAlign: OcrLine[] = (rawLines.length > 0 ? rawLines : [text]).map(
        (lineText, idx) => ({
          text: lineText,
          x: 96,
          y: 500 + idx * 46,
          width: 1088,
          height: 40,
          confidence: 0.95,
        }),
      );
      const next = await services.alignPlayOverlayOcr(linesToAlign);
      if (next.alignedSpans.length === 0) {
        const fallbackSpans = alignHookToOcrBoxes(text, linesToAlign);
        onOverlayChange({ ...next, alignedSpans: fallbackSpans });
      } else {
        onOverlayChange(next);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const isFloating = overlay.config.mode === "floating_card";
  const isGamepadLookup = overlay.config.gamepadMode === "lookup";

  return (
    <section
      aria-label="Play Overlay"
      className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4 shadow-sm"
    >
      {/* Top Compact Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-surface-high)] px-2.5 py-1 text-[11px] font-medium text-[var(--m3-on-surface)]">
            <Layers className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
            <span>{overlay.platform.windowTitle}</span>
            <span className="text-[var(--m3-on-surface-variant)]">·</span>
            <span className="font-mono text-[10px] uppercase text-[var(--m3-on-surface-variant)]">
              {overlay.platform.compositor}
            </span>
          </span>

          {overlay.lookupPaused && (
            <button
              type="button"
              onClick={() => void handleResumeLookupPause()}
              className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-300 transition hover:bg-amber-500/25 cursor-pointer"
            >
              <PauseCircle className="h-3.5 w-3.5" />
              <span>Paused · Resume</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Mode Toggle */}
          <div
            role="group"
            aria-label="Overlay Presentation Mode"
            className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={isFloating}
              disabled={busy}
              onClick={() => handleModeChange("floating_card")}
              className={`h-7 rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer ${
                isFloating
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
              }`}
            >
              Floating Card
            </button>
            <button
              type="button"
              aria-pressed={!isFloating}
              disabled={busy}
              onClick={() => handleModeChange("in_place_aligned")}
              className={`h-7 rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer ${
                !isFloating
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]"
              }`}
            >
              In-Place Aligned
            </button>
          </div>

          {/* Gamepad Mode Chip */}
          <button
            type="button"
            aria-pressed={isGamepadLookup}
            disabled={busy}
            onClick={handleToggleGamepadMode}
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-semibold transition cursor-pointer ${
              isGamepadLookup
                ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
            }`}
          >
            <Gamepad2 className="h-3.5 w-3.5" />
            <span>{isGamepadLookup ? "Lookup Mode" : "Game Mode"}</span>
          </button>

          {/* Auto-pause on lookup toggle */}
          <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
            <input
              type="checkbox"
              checked={overlay.config.autoPauseOnLookup}
              disabled={busy}
              onChange={handleToggleAutoPause}
              className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span>Auto-pause on lookup</span>
          </label>

          {/* Mine (Shift+M) */}
          <button
            type="button"
            onClick={onMineLatest}
            className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 cursor-pointer"
          >
            <Sparkles className="h-3 w-3" />
            <span>Mine (Shift+M)</span>
          </button>

          {/* Hide Overlay */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Hide Overlay"
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span>Hide</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {error}
        </div>
      )}

      {/* Live Overlay Stage */}
      <div className="relative min-h-[200px] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        {isFloating ? (
          <div className="flex min-h-[168px] items-end justify-center">
            <div
              data-overlay-mode="floating_card"
              style={{
                fontSize: `${overlay.config.fontSizePx}px`,
                maxWidth: `${overlay.config.maxWidthPx}px`,
              }}
              className="relative w-full rounded-2xl border border-[var(--border-subtle)] px-5 py-4 shadow-md"
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-2xl bg-[var(--m3-surface)]"
                style={{ opacity: overlay.config.opacity }}
              />
              <div className="relative z-10">
                {overlay.currentText.trim() ? (
                  <p
                    lang="ja"
                    className="flex flex-wrap items-baseline leading-relaxed text-[var(--m3-on-surface)]"
                  >
                    {segments.map((seg) => {
                      const lookupSlice = sliceOverlayLookupText(
                        overlay.currentText,
                        seg.charOffset,
                      );
                      const isTrimmedSpace = seg.text.trim().length === 0;
                      if (isTrimmedSpace) {
                        return (
                          <span key={`sp-${seg.charOffset}`}>{seg.text}</span>
                        );
                      }
                      return (
                        <button
                          key={`seg-${seg.charOffset}`}
                          type="button"
                          onClick={() =>
                            void handleTriggerLookupTarget(
                              lookupSlice || seg.text,
                              overlay.currentText,
                            )
                          }
                          className="rounded px-0.5 text-left transition hover:bg-[var(--m3-primary-container)] hover:text-[var(--m3-on-primary-container)] focus:bg-[var(--m3-primary-container)] focus:outline-none cursor-pointer"
                        >
                          {seg.text}
                        </button>
                      );
                    })}
                  </p>
                ) : (
                  <p className="text-sm text-[var(--m3-on-surface-variant)]">
                    Waiting for hooked or OCR dialogue line…
                  </p>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            data-overlay-mode="in_place_aligned"
            className="relative min-h-[220px] w-full rounded-xl border border-dashed border-[var(--border-subtle)] bg-black/20"
          >
            {overlay.alignedSpans.length > 0 ? (
              overlay.alignedSpans.map((span, idx) => {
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
                return (
                  <button
                    key={`${span.sourceLineIndex}-${idx}`}
                    type="button"
                    onClick={() =>
                      void handleTriggerLookupTarget(
                        span.text,
                        overlay.currentText || span.text,
                      )
                    }
                    style={{
                      left: `${leftPct}%`,
                      top: `${topPct}%`,
                      width: `${widthPct}%`,
                      height: `${heightPct}%`,
                    }}
                    title={`Confidence ${Math.round(span.confidence * 100)}%`}
                    className="absolute flex items-center overflow-hidden rounded border border-[var(--m3-primary)]/45 bg-transparent px-1.5 text-left text-xs font-medium text-[var(--m3-on-surface)] transition hover:border-[var(--m3-primary)] hover:bg-[var(--m3-primary-container)]/35 cursor-pointer"
                  >
                    <span lang="ja" className="truncate">
                      {span.text}
                    </span>
                  </button>
                );
              })
            ) : (
              <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 px-4 text-center">
                <Crosshair className="h-6 w-6 text-[var(--m3-on-surface-variant)]/60" />
                {overlay.currentText.trim() ? (
                  <>
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-[var(--m3-on-surface)]">
                        No OCR glyph boxes aligned for the active line yet
                      </p>
                      <p
                        lang="ja"
                        className="max-w-lg text-xs text-[var(--m3-on-surface-variant)]"
                      >
                        {overlay.currentText}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAlignWithOcr()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      <Crosshair className="h-3.5 w-3.5" />
                      <span>Align with OCR</span>
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-[var(--m3-on-surface-variant)]">
                    No aligned glyph spans yet. Ingest dialogue or OCR lines to align in place.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Inline Lookup Trigger & Optional Dictionary Popup */}
      {lookupSelection && (
        <div
          role="region"
          aria-label="Overlay Lookup Trigger"
          className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
              <span className="font-medium text-[var(--m3-on-surface-variant)]">
                Lookup target:
              </span>
              <span
                lang="ja"
                className="truncate font-semibold text-[var(--m3-on-surface)]"
              >
                {lookupSelection.query}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  setLookupSelection((prev) =>
                    prev ? { ...prev, openPopup: !prev.openPopup } : prev,
                  )
                }
                className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 cursor-pointer"
              >
                <BookOpen className="h-3 w-3" />
                <span>
                  {lookupSelection.openPopup ? "Hide Dictionary" : "Lookup"}
                </span>
              </button>
              {overlay.lookupPaused && (
                <button
                  type="button"
                  onClick={() => void handleResumeLookupPause()}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <PlayCircle className="h-3 w-3" />
                  <span>Resume</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setLookupSelection(null)}
                aria-label="Clear lookup selection"
                className="rounded-full p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {lookupSelection.openPopup && (
            <DictionaryPopup
              services={services}
              inline
              recordTelemetry
              context={{
                query: lookupSelection.query,
                sentence: lookupSelection.sentence,
                workUid: workUid ?? undefined,
              }}
              onClose={() =>
                setLookupSelection((prev) =>
                  prev ? { ...prev, openPopup: false } : prev,
                )
              }
            />
          )}
        </div>
      )}

      {/* Subtle status footer (click-through mask regions + config summary, zero stats) */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--m3-on-surface-variant)]">
        <span>
          Click-through mask: {interactiveRects.length} interactive{" "}
          {interactiveRects.length === 1 ? "region" : "regions"}
        </span>
        <span>
          Opacity {Math.round(overlay.config.opacity * 100)}% ·{" "}
          {overlay.config.fontSizePx}px
        </span>
      </div>
    </section>
  );
}
