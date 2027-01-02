import { useEffect, useMemo, useState, type Ref } from "react";
import { BookOpen, HelpCircle, X } from "lucide-react";
import {
  DictionaryPopup,
  type DictionaryPopupActionEvent,
  type DictionaryPopupHandle,
} from "../dictionary/DictionaryPopup";
import type {
  AppServices,
  DictionaryEntry,
  DictionaryLookupResponse,
} from "../services/types";
import { getGamepadGlyphs, type GamepadFamily } from "./gamepadGlyphs";
import {
  buildLookupQueryFromCursor,
  getActiveUnit,
  getLineUnits,
  type NavUnit,
  type WordNavDocument,
  type WordNavState,
} from "./wordNav";

export type FullScreenFocusZone = "text" | "popup";

export interface FullScreenLookupViewProps {
  services: AppServices;
  nav: WordNavDocument;
  navState: WordNavState;
  gamepadFamily: GamepadFamily;
  /** Whether controller focus is currently stepping text along the top or inside popup actions below. */
  focusZone: FullScreenFocusZone;
  /** Imperative handle forwarded to the unified Hachidori DictionaryPopup. */
  popupRef?: Ref<DictionaryPopupHandle>;
  workUid?: string | null;
  unitUid?: string | null;
  sourceTitle?: string | null;
  /** Optional matched length override from parent lookup state. */
  matchedLength?: number | null;
  /** Controlled cheat sheet visibility (`View` button). */
  cheatSheetOpen?: boolean;
  onToggleCheatSheet?: () => void;
  /** Called when the user clicks a word/char in the top text area. */
  onSelectCursor?: (lineIndex: number, charOffset: number) => void;
  /** Called when the user toggles Word / Char stepping mode. */
  onToggleMode?: () => void;
  /** Called when focus zone changes via pointer interaction. */
  onFocusZoneChange?: (zone: FullScreenFocusZone) => void;
  /** Called when Hachidori lookup resolves. */
  onLookupResolved?: (response: DictionaryLookupResponse) => void;
  /** Optional custom pronunciation audio handler. */
  onPlayAudio?: (entry: DictionaryEntry, index: number) => void | Promise<void>;
  /** Called when a dictionary action (mine / anki / audio / copy) executes. */
  onActionExecuted?: (event: DictionaryPopupActionEvent) => void;
  /** Called when exiting Full-Screen Lookup back to the game. */
  onClose: () => void;
}

type LinePiece =
  | { kind: "gap"; text: string; key: string }
  | { kind: "unit"; unit: NavUnit; key: string };

function buildLinePieces(text: string, units: NavUnit[], lineIndex: number): LinePiece[] {
  const chars = Array.from(text);
  const pieces: LinePiece[] = [];
  let cursor = 0;

  for (const unit of units) {
    if (unit.charStart > cursor) {
      pieces.push({
        kind: "gap",
        text: chars.slice(cursor, unit.charStart).join(""),
        key: `gap-${lineIndex}-${cursor}`,
      });
    }
    pieces.push({
      kind: "unit",
      unit,
      key: `unit-${lineIndex}-${unit.charStart}-${unit.charLength}`,
    });
    cursor = Math.max(cursor, unit.charStart + unit.charLength);
  }

  if (cursor < chars.length) {
    pieces.push({
      kind: "gap",
      text: chars.slice(cursor).join(""),
      key: `gap-${lineIndex}-${cursor}`,
    });
  }

  return pieces;
}

export function FullScreenLookupView({
  services,
  nav,
  navState,
  gamepadFamily,
  focusZone,
  popupRef,
  workUid = null,
  unitUid = null,
  sourceTitle = null,
  matchedLength = null,
  cheatSheetOpen,
  onToggleCheatSheet,
  onSelectCursor,
  onToggleMode,
  onFocusZoneChange,
  onLookupResolved,
  onPlayAudio,
  onActionExecuted,
  onClose,
}: FullScreenLookupViewProps) {
  const [internalCheatSheetOpen, setInternalCheatSheetOpen] = useState(false);
  const [resolvedMatchLen, setResolvedMatchLen] = useState<number | null>(null);

  const lookupTarget = useMemo(
    () => buildLookupQueryFromCursor(nav, navState),
    [nav, navState],
  );

  // Reset cached match length when cursor moves to a different query.
  useEffect(() => {
    setResolvedMatchLen(null);
  }, [lookupTarget?.query, lookupTarget?.lineIndex, lookupTarget?.charOffset]);

  const glyphs = getGamepadGlyphs(gamepadFamily);
  const isCheatSheetOpen = cheatSheetOpen ?? internalCheatSheetOpen;
  const toggleCheatSheet = () => {
    if (onToggleCheatSheet) {
      onToggleCheatSheet();
    } else {
      setInternalCheatSheetOpen((prev) => !prev);
    }
  };

  const activeUnit = getActiveUnit(nav, navState);
  const activeLineUnits = getLineUnits(nav, navState.lineIndex, navState.mode);
  const effectiveMatchLen =
    matchedLength ?? resolvedMatchLen ?? activeUnit?.charLength ?? 1;
  const activeLineOrderIdx = Math.max(
    0,
    nav.readingOrder.indexOf(navState.lineIndex),
  );
  const modeLabel = navState.mode === "word" ? "Word" : "Char";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Full-Screen Dictionary Lookup"
      data-overlay-hit="fullscreen-lookup"
      data-overlay-popup="true"
      data-fullscreen-focus-zone={focusZone}
      data-step-mode={navState.mode}
      className="pointer-events-auto fixed inset-0 z-50 flex flex-col bg-neutral-950/84 p-4 text-neutral-100 backdrop-blur-md sm:p-6"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-3">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/12 bg-neutral-900/90 px-4 py-2.5 shadow-lg">
          <div className="flex items-center gap-2 text-xs font-semibold text-white">
            <BookOpen className="h-4 w-4 text-[var(--m3-primary,#a78bfa)]" />
            <span>Full-Screen Lookup</span>
            <button
              type="button"
              onClick={onToggleMode}
              data-fullscreen-mode-badge="true"
              className="rounded-full bg-[var(--m3-primary-container,#3b2d66)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container,#ede9fe)] cursor-pointer hover:opacity-90"
            >
              {modeLabel}
            </button>
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-neutral-300">
              {focusZone === "popup" ? "Popup Actions" : "Stepping Text"}
            </span>
            <span className="font-mono text-[10px] text-neutral-400">
              Line {activeLineOrderIdx + 1}/{Math.max(1, nav.lines.length)} ·{" "}
              {modeLabel} {(activeUnit?.unitIndex ?? 0) + 1}/
              {Math.max(1, activeLineUnits.length)}
            </span>
          </div>

          <div className="flex items-center gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={toggleCheatSheet}
              aria-label="Toggle controls cheat sheet"
              aria-expanded={isCheatSheetOpen}
              className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-neutral-200 transition hover:bg-white/15 cursor-pointer"
            >
              <HelpCircle className="h-3.5 w-3.5" />
              <kbd className="rounded bg-white/15 px-1 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.cheatSheet}
              </kbd>
              <span>Controls</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close full-screen lookup"
              className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-neutral-200 transition hover:bg-white/15 cursor-pointer"
            >
              <kbd className="rounded bg-white/15 px-1 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.cancel}
              </kbd>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </header>

        {/* Top scanned/hooked text panel */}
        <section
          aria-label="Scanned Text"
          data-fullscreen-text-panel="true"
          onClick={() => onFocusZoneChange?.("text")}
          className={`max-h-[34vh] overflow-y-auto rounded-2xl border bg-neutral-900/92 p-4 shadow-xl transition ${
            focusZone === "text"
              ? "border-[var(--m3-primary,#a78bfa)] ring-1 ring-[var(--m3-primary,#a78bfa)]/40"
              : "border-white/12"
          }`}
        >
          {nav.lines.length === 0 ? (
            <p className="py-4 text-center text-sm text-neutral-400">
              No text available to step through.
            </p>
          ) : (
            <div className="space-y-2.5" lang="ja">
              {nav.readingOrder.map((lineIndex) => {
                const line = nav.lines[lineIndex];
                if (!line) return null;
                const units = getLineUnits(nav, lineIndex, navState.mode);
                const pieces = buildLinePieces(line.text, units, lineIndex);
                const isActiveLine = lineIndex === navState.lineIndex;
                const matchStart = lookupTarget?.charOffset ?? navState.charOffset;
                const matchEnd = matchStart + Math.max(1, effectiveMatchLen);

                return (
                  <div
                    key={line.id}
                    data-fullscreen-line-index={lineIndex}
                    data-active-line={isActiveLine ? "true" : undefined}
                    className={`rounded-xl px-3 py-2 text-lg leading-relaxed transition ${
                      isActiveLine
                        ? "bg-white/8 text-white"
                        : "text-neutral-300 hover:bg-white/5"
                    }`}
                  >
                    {pieces.map((piece) => {
                      if (piece.kind === "gap") {
                        return (
                          <span key={piece.key} className="text-neutral-400">
                            {piece.text}
                          </span>
                        );
                      }
                      const { unit } = piece;
                      const isActiveUnit =
                        isActiveLine &&
                        activeUnit !== null &&
                        unit.unitIndex === activeUnit.unitIndex;
                      const isInMatchedSpan =
                        isActiveLine &&
                        unit.charStart >= matchStart &&
                        unit.charStart < matchEnd;

                      return (
                        <button
                          key={piece.key}
                          type="button"
                          data-fullscreen-unit="true"
                          data-line-index={lineIndex}
                          data-char-start={unit.charStart}
                          data-active-unit={isActiveUnit ? "true" : undefined}
                          data-matched-span={
                            isInMatchedSpan ? "true" : undefined
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectCursor?.(lineIndex, unit.charStart);
                          }}
                          className={`inline rounded-md px-0.5 transition cursor-pointer ${
                            isActiveUnit
                              ? "bg-[var(--m3-primary,#a78bfa)] text-[var(--m3-on-primary,#111827)] font-bold ring-2 ring-[var(--m3-primary,#a78bfa)]/70"
                              : isInMatchedSpan
                                ? "bg-[var(--m3-primary,#a78bfa)]/28 text-white underline decoration-[var(--m3-primary,#a78bfa)] decoration-2 underline-offset-4"
                                : "hover:bg-white/12"
                          }`}
                        >
                          {unit.text}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Bottom unified Hachidori DictionaryPopup */}
        <section
          aria-label="Dictionary Entry"
          className="flex min-h-0 flex-1 flex-col"
          onClick={() => onFocusZoneChange?.("popup")}
        >
          {lookupTarget ? (
            <DictionaryPopup
              ref={popupRef}
              services={services}
              inline
              inlineMaxHeightClass="h-full max-h-none"
              recordTelemetry
              context={{
                query: lookupTarget.query,
                sentence: lookupTarget.sentence,
                workUid: workUid ?? undefined,
                unitUid: unitUid ?? undefined,
                sourceTitle: sourceTitle ?? undefined,
              }}
              controller={{
                active: focusZone === "popup",
                gamepadFamily,
                onPlayAudio,
                onActionExecuted,
              }}
              onLookupResolved={(res) => {
                if (res.matchedLength > 0) {
                  setResolvedMatchLen(res.matchedLength);
                }
                onLookupResolved?.(res);
              }}
              onClose={onClose}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center rounded-xl border border-white/12 bg-neutral-900/80 text-sm text-neutral-400">
              Select a word or character to look it up in Hachidori.
            </div>
          )}
        </section>

        {/* Compact footer control bar */}
        <footer className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-full border border-white/12 bg-neutral-900/90 px-4 py-1.5 text-[11px] text-neutral-300">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.dpadHorizontal}
            </kbd>
            <span>{focusZone === "popup" ? "Action" : "Step"}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.toggleUnit}
            </kbd>
            <span>Word/Char</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.confirm}
            </kbd>
            <span>{focusZone === "popup" ? "Confirm / Mine" : "Focus Popup"}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.audio}
            </kbd>
            <span>Audio</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.prevDef}/{glyphs.nextDef}
            </kbd>
            <span>Entry</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.rightStick}
            </kbd>
            <span>Scroll</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
              {glyphs.cancel}
            </kbd>
            <span>{focusZone === "popup" ? "Back to Text" : "Exit"}</span>
          </span>
        </footer>
      </div>

      {/* In-view Controls Cheat Sheet (`View`) */}
      {isCheatSheetOpen && (
        <div
          role="dialog"
          aria-label="Full-Screen Lookup Controls Cheat Sheet"
          data-fullscreen-cheatsheet="true"
          className="fixed left-1/2 top-1/2 z-60 w-[min(92vw,540px)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-white/20 bg-neutral-950/96 p-4 text-xs text-neutral-100 shadow-2xl"
        >
          <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2">
            <span className="font-semibold text-white">
              Full-Screen Lookup Controls ({glyphs.familyLabel})
            </span>
            <button
              type="button"
              onClick={toggleCheatSheet}
              aria-label="Close controls cheat sheet"
              className="rounded-full p-1 text-neutral-300 hover:bg-white/15 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <dl className="grid gap-1.5 sm:grid-cols-2">
            {[
              [glyphs.dpadHorizontal, "Step words/chars or popup actions"],
              [glyphs.dpadVertical, "Switch lines"],
              [glyphs.toggleUnit, "Toggle Word / Char stepping"],
              [`${glyphs.confirm}, ${glyphs.confirm}`, "Focus popup & quick mine"],
              [glyphs.audio, "Play pronunciation audio"],
              [`${glyphs.prevDef} / ${glyphs.nextDef}`, "Switch dictionary entry"],
              [glyphs.rightStick, "Scroll definitions"],
              [glyphs.cancel, "Back to text / exit to game"],
            ].map(([glyph, label]) => (
              <div
                key={label}
                className="flex items-center justify-between gap-2 rounded-lg bg-white/5 px-2.5 py-1.5"
              >
                <dt className="text-neutral-200">{label}</dt>
                <dd className="shrink-0">
                  <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                    {glyph}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}
