import { useEffect } from "react";
import { Monitor, X } from "lucide-react";
import type {
  AppServices,
  CaptureSourceInfo,
  HookTargetInfo,
} from "../services/types";
import { CaptureSourcePicker } from "./CaptureSourcePicker";

export interface SourcePickerModalProps {
  open: boolean;
  services: AppServices;
  selectedSourceId: string;
  probeNonce?: number;
  onSelectSource: (
    source: CaptureSourceInfo,
    target: HookTargetInfo | null,
  ) => void;
  onSourcesLoaded?: (
    sources: CaptureSourceInfo[],
    targets: Record<string, HookTargetInfo>,
  ) => void;
  onClose: () => void;
}

export function SourcePickerModal({
  open,
  services,
  selectedSourceId,
  probeNonce = 0,
  onSelectSource,
  onSourcesLoaded,
  onClose,
}: SourcePickerModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="source-picker-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Monitor className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="source-picker-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                Choose a source
              </h2>
              <p className="truncate text-xs text-[var(--m3-on-surface-variant)]">
                Pick a game window or display to read dialogue from.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close source picker"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Picker Body */}
        <div className="flex-1 overflow-y-auto p-5">
          <CaptureSourcePicker
            services={services}
            selectedSourceId={selectedSourceId}
            probeNonce={probeNonce}
            embedded
            onSourcesLoaded={onSourcesLoaded}
            onSelectSource={(source, target) => {
              onSelectSource(source, target);
              onClose();
            }}
          />
        </div>
      </div>
    </div>
  );
}
