import { useEffect, useState } from "react";
import { CloudOff, HardDrive, Info, Loader2, Trash2, X } from "lucide-react";
import type { AppServices } from "../services/types";

export type DeleteScope = "local_only" | "local_and_drive";

export interface DeleteItemsModalProps {
  open: boolean;
  services: AppServices;
  title: string;
  itemSummary: string;
  itemNames?: string[];
  /** Optional informational note shown above the scope picker (e.g. statistics are kept). */
  notice?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (scope: DeleteScope, driveConnected: boolean) => Promise<void> | void;
}

export function DeleteItemsModal({
  open,
  services,
  title,
  itemSummary,
  itemNames,
  notice,
  busy = false,
  onCancel,
  onConfirm,
}: DeleteItemsModalProps) {
  const [scope, setScope] = useState<DeleteScope>("local_only");
  const [driveConnected, setDriveConnected] = useState(false);
  const [driveAccount, setDriveAccount] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setScope("local_only");
    void services
      .getSyncStatus()
      .then((status) => {
        if (!active) return;
        const connected = Boolean(
          status.googleDrive?.connected &&
            status.config?.transportKind === "google_drive",
        );
        setDriveConnected(connected);
        setDriveAccount(status.googleDrive?.accountEmail ?? null);
      })
      .catch(() => {
        if (!active) return;
        setDriveConnected(false);
        setDriveAccount(null);
      });
    return () => {
      active = false;
    };
  }, [open, services]);

  useEffect(() => {
    if (!open || busy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel, open]);

  if (!open) return null;

  const previewNames = (itemNames ?? []).slice(0, 5);
  const overflowCount = Math.max(0, (itemNames?.length ?? 0) - previewNames.length);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-items-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-error-container)] text-[var(--m3-on-error-container)]">
              <Trash2 className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="delete-items-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                {title}
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                {itemSummary}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label="Close delete dialog"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {previewNames.length > 0 && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs text-[var(--m3-on-surface)]">
              <ul className="space-y-1">
                {previewNames.map((name, idx) => (
                  <li key={`${name}-${idx}`} className="truncate font-medium">
                    • {name}
                  </li>
                ))}
              </ul>
              {overflowCount > 0 && (
                <p className="mt-1 text-[11px] text-[var(--m3-on-surface-variant)]">
                  and {overflowCount} more…
                </p>
              )}
            </div>
          )}

          {notice && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3.5 py-2.5 text-xs text-[var(--m3-on-surface)]"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
              <span>{notice}</span>
            </div>
          )}

          <fieldset className="space-y-2.5" disabled={busy}>
            <legend className="text-xs font-semibold text-[var(--m3-on-surface)]">
              Where should this be deleted?
            </legend>

            <label
              className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3 transition ${
                scope === "local_only"
                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/35"
                  : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <input
                type="radio"
                name="delete-scope"
                value="local_only"
                checked={scope === "local_only"}
                onChange={() => setScope("local_only")}
                className="mt-0.5 accent-[var(--m3-primary)]"
              />
              <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-[var(--m3-on-surface-variant)]" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[var(--m3-on-surface)]">
                  Local Kyaru only
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--m3-on-surface-variant)]">
                  Removes from this device without deleting from Google Drive or
                  syncing a deletion to other devices.
                </p>
              </div>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3 transition ${
                scope === "local_and_drive"
                  ? "border-[var(--m3-error)] bg-[var(--m3-error-container)]/35"
                  : "border-[var(--border-subtle)] bg-[var(--m3-surface-low)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <input
                type="radio"
                name="delete-scope"
                value="local_and_drive"
                checked={scope === "local_and_drive"}
                onChange={() => setScope("local_and_drive")}
                className="mt-0.5 accent-[var(--m3-error)]"
              />
              <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-[var(--m3-error)]" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[var(--m3-on-surface)]">
                  Kyaru &amp; Google Drive
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--m3-on-surface-variant)]">
                  {driveConnected
                    ? `Removes locally and immediately syncs the deletion to Google Drive${driveAccount ? ` (${driveAccount})` : ""}.`
                    : "Removes locally and records a sync deletion so it will be removed from Google Drive on the next sync."}
                </p>
              </div>
            </label>
          </fieldset>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-3.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="h-9 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-40 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirm(scope, driveConnected)}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-error)] px-4 text-xs font-semibold text-[var(--m3-on-error)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Deleting…</span>
              </>
            ) : (
              <>
                <Trash2 className="h-3.5 w-3.5" />
                <span>
                  {scope === "local_and_drive"
                    ? "Delete from Kyaru & Drive"
                    : "Delete Locally"}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
