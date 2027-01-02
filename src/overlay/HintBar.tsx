import { X } from "lucide-react";
import type { LookupKey } from "../services/types";
import { formatLookupKeyLabel } from "./inputController";

export interface HintBarProps {
  lookupKey?: LookupKey;
  visible: boolean;
  onDismiss: () => void;
}

/**
 * Click-through Shift/lookup-key hint bar rendered below active overlay text
 * with a small interactive `×` button to persist `showHintBar = false`.
 */
export function HintBar({
  lookupKey = "shift",
  visible,
  onDismiss,
}: HintBarProps) {
  if (!visible) return null;

  const keyLabel = formatLookupKeyLabel(lookupKey);

  return (
    <div
      role="status"
      aria-label="Overlay lookup hint"
      data-overlay-hint-bar="true"
      className="pointer-events-none mt-2 flex justify-center"
    >
      <div className="pointer-events-none inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-neutral-950/75 px-2.5 py-1 text-[11px] font-medium text-neutral-100 shadow-lg backdrop-blur-sm">
        <span>Hold</span>
        <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
          {keyLabel}
        </kbd>
        <span>to look up words</span>
        <button
          type="button"
          data-overlay-hit="hint-close"
          aria-label="Dismiss lookup hint"
          onClick={(e) => {
            e.stopPropagation();
            onDismiss();
          }}
          className="pointer-events-auto ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full text-neutral-300 transition hover:bg-white/20 hover:text-white cursor-pointer"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
