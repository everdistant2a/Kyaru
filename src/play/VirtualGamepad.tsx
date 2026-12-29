import { useCallback, useRef } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FastForward,
  Gamepad2,
  Search,
  Sparkles,
} from "lucide-react";
import type { RemotePlayInputEvent } from "../services/types";

export interface VirtualGamepadProps {
  mode: "game" | "lookup";
  onToggleMode: () => void;
  onInput: (ev: RemotePlayInputEvent) => void;
  onMine: () => void;
}

interface GamepadButtonSpec {
  id: string;
  label: string;
  ariaLabel?: string;
}

const FACE_BUTTONS: Record<"x" | "y" | "a" | "b", GamepadButtonSpec> = {
  y: { id: "y", label: "Y" },
  x: { id: "x", label: "X" },
  b: { id: "b", label: "B" },
  a: { id: "a", label: "A" },
};

export function VirtualGamepad({
  mode,
  onToggleMode,
  onInput,
  onMine,
}: VirtualGamepadProps) {
  const pressedButtonsRef = useRef<Set<string>>(new Set());
  const skipNextClickRef = useRef<Set<string>>(new Set());

  const handleButtonPointerDown = useCallback(
    (button: string) => {
      if (pressedButtonsRef.current.has(button)) return;
      pressedButtonsRef.current.add(button);
      onInput({ kind: "gamepad_button", button, down: true });
    },
    [onInput],
  );

  const handleButtonPointerUp = useCallback(
    (button: string, fromClickGuard: boolean) => {
      if (!pressedButtonsRef.current.has(button)) return;
      pressedButtonsRef.current.delete(button);
      if (fromClickGuard) {
        skipNextClickRef.current.add(button);
      }
      onInput({ kind: "gamepad_button", button, down: false });
    },
    [onInput],
  );

  const handleButtonClickFallback = useCallback(
    (button: string) => {
      if (skipNextClickRef.current.has(button)) {
        skipNextClickRef.current.delete(button);
        return;
      }
      onInput({ kind: "gamepad_button", button, down: true });
      onInput({ kind: "gamepad_button", button, down: false });
    },
    [onInput],
  );

  const makeButtonHandlers = (button: string) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      handleButtonPointerDown(button);
    },
    onPointerUp: () => handleButtonPointerUp(button, true),
    onPointerCancel: () => handleButtonPointerUp(button, true),
    onPointerLeave: () => handleButtonPointerUp(button, false),
    onClick: () => handleButtonClickFallback(button),
  });

  const isLookup = mode === "lookup";

  return (
    <section
      aria-label="Virtual Gamepad"
      className="select-none rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 shadow-sm"
    >
      <div className="flex flex-col items-center justify-between gap-4 sm:flex-row">
        {/* Left Cluster: Touch D-Pad */}
        <div
          role="group"
          aria-label="D-Pad"
          className="grid touch-none grid-cols-3 grid-rows-3 gap-1.5"
        >
          <div />
          <button
            type="button"
            aria-label="D-Pad Up"
            title="Up"
            {...makeButtonHandlers("dpad_up")}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ChevronUp className="h-5 w-5" />
          </button>
          <div />

          <button
            type="button"
            aria-label="D-Pad Left"
            title="Left"
            {...makeButtonHandlers("dpad_left")}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--m3-surface-high)]/40 text-[10px] font-medium text-[var(--m3-on-surface-variant)]"
          >
            +
          </div>
          <button
            type="button"
            aria-label="D-Pad Right"
            title="Right"
            {...makeButtonHandlers("dpad_right")}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ChevronRight className="h-5 w-5" />
          </button>

          <div />
          <button
            type="button"
            aria-label="D-Pad Down"
            title="Down"
            {...makeButtonHandlers("dpad_down")}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <ChevronDown className="h-5 w-5" />
          </button>
          <div />
        </div>

        {/* Center Strip: Mode Chip, Advance, Mine */}
        <div className="flex flex-wrap items-center justify-center gap-2.5 sm:flex-col">
          <button
            type="button"
            aria-pressed={isLookup}
            onClick={onToggleMode}
            className={`inline-flex h-10 items-center gap-2 rounded-full border px-4 text-xs font-semibold transition cursor-pointer ${
              isLookup
                ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                : "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
            }`}
          >
            {isLookup ? (
              <Search className="h-3.5 w-3.5" />
            ) : (
              <Gamepad2 className="h-3.5 w-3.5" />
            )}
            <span>{isLookup ? "Lookup Mode" : "Game Mode"}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onInput({ kind: "advance_line" })}
              className="inline-flex h-10 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-semibold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              <FastForward className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <span>Advance</span>
            </button>

            <button
              type="button"
              onClick={onMine}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] shadow-xs transition active:scale-95 hover:opacity-90 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Mine</span>
            </button>
          </div>
        </div>

        {/* Right Cluster: L / R + Face Buttons (A / B / X / Y) */}
        <div className="flex touch-none flex-col items-center gap-2">
          <div className="flex items-center gap-3">
            <button
              type="button"
              title="Shoulder L"
              {...makeButtonHandlers("l")}
              className="flex h-8 w-14 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              L
            </button>
            <button
              type="button"
              title="Shoulder R"
              {...makeButtonHandlers("r")}
              className="flex h-8 w-14 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              R
            </button>
          </div>

          <div
            role="group"
            aria-label="Face Buttons"
            className="grid grid-cols-3 grid-rows-3 gap-1.5"
          >
            <div />
            <button
              type="button"
              title="Button X"
              {...makeButtonHandlers(FACE_BUTTONS.x.id)}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              {FACE_BUTTONS.x.label}
            </button>
            <div />

            <button
              type="button"
              title="Button Y"
              {...makeButtonHandlers(FACE_BUTTONS.y.id)}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              {FACE_BUTTONS.y.label}
            </button>
            <div />
            <button
              type="button"
              title="Button A"
              {...makeButtonHandlers(FACE_BUTTONS.a.id)}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              {FACE_BUTTONS.a.label}
            </button>

            <div />
            <button
              type="button"
              title="Button B"
              {...makeButtonHandlers(FACE_BUTTONS.b.id)}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-xs font-bold text-[var(--m3-on-surface)] shadow-xs transition active:scale-95 active:bg-[var(--m3-primary-container)] active:text-[var(--m3-on-primary-container)] hover:bg-[var(--m3-surface-high)] cursor-pointer"
            >
              {FACE_BUTTONS.b.label}
            </button>
            <div />
          </div>
        </div>
      </div>
    </section>
  );
}
