import { useState } from "react";
import { BookOpen, HelpCircle, X } from "lucide-react";
import { getGamepadGlyphs, type GamepadFamily } from "./gamepadGlyphs";
import type { NavRect, StepMode } from "./wordNav";

export type ReadAlongBarPosition = "top" | "bottom";

export interface ReadAlongBarProps {
  /** Whether Read-Along mode itself is currently active. */
  visible: boolean;
  /** User setting to hide the floating pill bar while keeping Read-Along active. Defaults to true. */
  showReadAlongBar?: boolean;
  gamepadFamily: GamepadFamily;
  mode: StepMode;
  /** 0-based active line/column index. */
  lineIndex: number;
  lineCount: number;
  /** 0-based active unit (word or char) index within the active line. */
  unitIndex: number;
  unitCount: number;
  /** Whether the active line uses vertical Japanese orientation (`vertical-rl`). */
  vertical?: boolean;
  /** Whether controller focus is currently inside the dictionary popup actions. */
  popupFocused?: boolean;
  /** Viewport-pixel rectangle of the active line, used to auto-shift away from text. */
  activeLineRect?: NavRect | null;
  /** Viewport height in pixels (defaults to `window.innerHeight` or 720). */
  viewportHeight?: number;
  /** Controlled open state for the in-overlay Controls Cheat Sheet (`View`). */
  cheatSheetOpen?: boolean;
  onToggleCheatSheet?: () => void;
  onToggleMode?: () => void;
  onExit?: () => void;
}

/**
 * Resolves whether the Read-Along bar should anchor at `"bottom"` (default)
 * or shift to `"top"` when the active line lies in the bottom half of the viewport.
 */
export function resolveReadAlongBarPosition(
  activeLineRect: NavRect | null | undefined,
  viewportHeight: number,
): ReadAlongBarPosition {
  if (!activeLineRect || viewportHeight <= 0) {
    return "bottom";
  }
  const lineCenterY = activeLineRect.y + activeLineRect.height / 2;
  return lineCenterY >= viewportHeight * 0.5 ? "top" : "bottom";
}

interface CheatSheetEntry {
  glyph: string;
  label: string;
}

export function ReadAlongBar({
  visible,
  showReadAlongBar = true,
  gamepadFamily,
  mode,
  lineIndex,
  lineCount,
  unitIndex,
  unitCount,
  vertical = false,
  popupFocused = false,
  activeLineRect = null,
  viewportHeight,
  cheatSheetOpen,
  onToggleCheatSheet,
  onToggleMode,
  onExit,
}: ReadAlongBarProps) {
  const [internalCheatSheetOpen, setInternalCheatSheetOpen] = useState(false);

  if (!visible) return null;

  const isCheatSheetOpen = cheatSheetOpen ?? internalCheatSheetOpen;
  if (!showReadAlongBar && !isCheatSheetOpen) return null;

  const toggleCheatSheet = () => {
    if (onToggleCheatSheet) {
      onToggleCheatSheet();
    } else {
      setInternalCheatSheetOpen((prev) => !prev);
    }
  };

  const vpHeight =
    viewportHeight && viewportHeight > 0
      ? viewportHeight
      : typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerHeight
        : 720;
  const position = resolveReadAlongBarPosition(activeLineRect, vpHeight);
  const glyphs = getGamepadGlyphs(gamepadFamily);

  const safeLineTotal = Math.max(1, lineCount);
  const safeLineNum = Math.min(safeLineTotal, Math.max(1, lineIndex + 1));
  const safeUnitTotal = Math.max(1, unitCount);
  const safeUnitNum = Math.min(safeUnitTotal, Math.max(1, unitIndex + 1));

  const modeLabel = mode === "word" ? "Word" : "Char";
  const lineNoun = vertical ? "Col" : "Line";
  const stepGlyph = vertical ? glyphs.dpadVertical : glyphs.dpadHorizontal;

  const readAlongControls: CheatSheetEntry[] = [
    {
      glyph: vertical ? glyphs.dpadVertical : glyphs.dpadHorizontal,
      label: vertical ? "Step word / char down-up" : "Previous / next word or char",
    },
    {
      glyph: vertical ? glyphs.dpadHorizontal : glyphs.dpadVertical,
      label: vertical ? "Next / previous column" : "Previous / next line",
    },
    { glyph: glyphs.leftStick, label: "Free cursor aim & snap" },
    { glyph: glyphs.toggleUnit, label: "Toggle Word / Char stepping" },
    { glyph: glyphs.confirm, label: "Open / enter Hachidori popup" },
    { glyph: glyphs.audio, label: "Play pronunciation audio" },
    { glyph: glyphs.cheatSheet, label: "Toggle controls cheat sheet" },
    { glyph: glyphs.cancel, label: "Exit Read-Along to game" },
  ];

  const popupControls: CheatSheetEntry[] = [
    { glyph: glyphs.dpadHorizontal, label: "Select Mine / Anki / Audio / Copy" },
    {
      glyph: `${glyphs.confirm}, ${glyphs.confirm}`,
      label: "Quick mine active entry",
    },
    { glyph: glyphs.audio, label: "Play active entry audio" },
    {
      glyph: `${glyphs.prevDef} / ${glyphs.nextDef}`,
      label: "Previous / next definition entry",
    },
    { glyph: glyphs.rightStick, label: "Scroll definitions body" },
    { glyph: glyphs.cancel, label: "Return to text stepping" },
  ];

  return (
    <>
      {showReadAlongBar && (
        <div
          role="region"
          aria-label="Read-Along Bar"
          data-read-along-bar="true"
          data-bar-position={position}
          data-step-mode={mode}
          data-overlay-hit="read-along-bar"
          className={`pointer-events-auto fixed inset-x-0 z-35 flex justify-center px-4 transition-all duration-200 ${
            position === "top" ? "top-4" : "bottom-4"
          }`}
        >
          <div className="inline-flex max-w-[min(96vw,880px)] flex-wrap items-center justify-center gap-x-2.5 gap-y-1 rounded-full border border-white/15 bg-neutral-950/88 px-3.5 py-1.5 text-[11px] font-medium text-neutral-100 shadow-2xl backdrop-blur-md">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <BookOpen className="h-3.5 w-3.5 text-[var(--m3-primary,#a78bfa)]" />
              <span>Read-Along</span>
            </span>

            <button
              type="button"
              onClick={onToggleMode}
              data-read-along-mode-badge="true"
              className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary-container,#3b2d66)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container,#ede9fe)] cursor-pointer hover:opacity-90"
            >
              <span>{modeLabel}</span>
            </button>

            <span
              data-read-along-progress="true"
              className="font-mono text-[10px] text-neutral-300"
            >
              {lineNoun} {safeLineNum}/{safeLineTotal} · {modeLabel}{" "}
              {safeUnitNum}/{safeUnitTotal}
            </span>

            <span className="h-3 w-px bg-white/15" aria-hidden="true" />

            <span className="inline-flex items-center gap-1 text-neutral-200">
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {stepGlyph}
              </kbd>
              <span>Step</span>
            </span>

            <span className="inline-flex items-center gap-1 text-neutral-200">
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.toggleUnit}
              </kbd>
              <span>Word/Char</span>
            </span>

            <span className="inline-flex items-center gap-1 text-neutral-200">
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.confirm}
              </kbd>
              <span>{popupFocused ? "Mine" : "Lookup"}</span>
            </span>

            <span className="inline-flex items-center gap-1 text-neutral-200">
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.audio}
              </kbd>
              <span>Audio</span>
            </span>

            <button
              type="button"
              onClick={toggleCheatSheet}
              aria-expanded={isCheatSheetOpen}
              aria-label="Toggle controls cheat sheet"
              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-neutral-200 transition hover:bg-white/15 hover:text-white cursor-pointer"
            >
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.cheatSheet}
              </kbd>
              <span>Controls</span>
            </button>

            <button
              type="button"
              onClick={onExit}
              aria-label="Exit Read-Along"
              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-neutral-200 transition hover:bg-white/15 hover:text-white cursor-pointer"
            >
              <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {glyphs.cancel}
              </kbd>
              <span>Exit</span>
            </button>
          </div>
        </div>
      )}

      {isCheatSheetOpen && (
        <div
          role="dialog"
          aria-label="Read-Along Controls Cheat Sheet"
          data-read-along-cheatsheet="true"
          data-overlay-hit="read-along-cheatsheet"
          className={`pointer-events-auto fixed left-1/2 z-45 w-[min(92vw,580px)] -translate-x-1/2 rounded-2xl border border-white/15 bg-neutral-950/94 p-4 text-xs text-neutral-100 shadow-2xl backdrop-blur-md ${
            position === "top" ? "top-16" : "bottom-16"
          }`}
        >
          <div className="mb-3 flex items-center justify-between gap-2 border-b border-white/10 pb-2">
            <div className="flex items-center gap-1.5 font-semibold text-white">
              <HelpCircle className="h-4 w-4 text-[var(--m3-primary,#a78bfa)]" />
              <span>Controller Controls</span>
              <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-neutral-300">
                {glyphs.familyLabel}
              </span>
            </div>
            <button
              type="button"
              onClick={toggleCheatSheet}
              aria-label="Close controls cheat sheet"
              className="rounded-full p-1 text-neutral-300 transition hover:bg-white/15 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <section className="space-y-1.5">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                Read-Along Stepping
              </h3>
              <dl className="space-y-1">
                {readAlongControls.map((item) => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between gap-2 rounded-lg bg-white/5 px-2 py-1"
                  >
                    <dt className="text-neutral-200">{item.label}</dt>
                    <dd className="shrink-0">
                      <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                        {item.glyph}
                      </kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="space-y-1.5">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                Hachidori Popup
              </h3>
              <dl className="space-y-1">
                {popupControls.map((item) => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between gap-2 rounded-lg bg-white/5 px-2 py-1"
                  >
                    <dt className="text-neutral-200">{item.label}</dt>
                    <dd className="shrink-0">
                      <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                        {item.glyph}
                      </kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          </div>
        </div>
      )}
    </>
  );
}
