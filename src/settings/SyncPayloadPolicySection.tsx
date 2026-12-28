import type { SyncMediaPolicy } from "../services/types";

export interface SyncPayloadPolicySectionProps {
  radioGroupName: string;
  targetDescription?: string;
  mediaPolicy: SyncMediaPolicy;
  onChangeMediaPolicy: (policy: SyncMediaPolicy) => void;
  syncPreferences: boolean;
  onChangeSyncPreferences: (checked: boolean) => void;
  syncCovers?: boolean;
  onChangeSyncCovers?: (checked: boolean) => void;
  syncMediaServers: boolean;
  onChangeSyncMediaServers: (checked: boolean) => void;
  syncJimaku: boolean;
  onChangeSyncJimaku: (checked: boolean) => void;
}

const MEDIA_POLICY_OPTIONS: Array<{
  id: SyncMediaPolicy;
  label: string;
  description: (target: string) => string;
}> = [
  {
    id: "auto_novels_ondemand_manga",
    label: "Auto-Download Novels · On-Demand Manga",
    description: (target) =>
      `Sync EPUB novels automatically and download manga volumes from ${target} when tapped.`,
  },
  {
    id: "auto_all",
    label: "Auto-Download All Books & Manga",
    description: (target) =>
      `Download both EPUB novels and manga archives from ${target} automatically on sync.`,
  },
  {
    id: "progress_only",
    label: "Progress, Covers & Stats Only",
    description: () =>
      "Keep reading files local to each device and sync bookmarks and statistics only.",
  },
];

export function SyncPayloadPolicySection({
  radioGroupName,
  targetDescription = "your sync target",
  mediaPolicy,
  onChangeMediaPolicy,
  syncPreferences,
  onChangeSyncPreferences,
  syncCovers,
  onChangeSyncCovers,
  syncMediaServers,
  onChangeSyncMediaServers,
  syncJimaku,
  onChangeSyncJimaku,
}: SyncPayloadPolicySectionProps) {
  return (
    <div className="space-y-4">
      {/* Books & Manga Files Policy */}
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-[var(--m3-on-surface)]">
          Books &amp; Manga Files
        </legend>
        <div className="space-y-2 pt-1">
          {MEDIA_POLICY_OPTIONS.map((opt) => (
            <label
              key={opt.id}
              className="flex cursor-pointer items-start gap-2.5 text-xs"
            >
              <input
                type="radio"
                name={radioGroupName}
                value={opt.id}
                checked={mediaPolicy === opt.id}
                onChange={() => onChangeMediaPolicy(opt.id)}
                className="mt-0.5 accent-[var(--m3-primary)]"
              />
              <span>
                <span className="font-medium text-[var(--m3-on-surface)]">
                  {opt.label}
                </span>
                <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
                  {opt.description(targetDescription)}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {/* Core Sync Toggles */}
      <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
        <label className="flex cursor-pointer items-start gap-2.5 text-xs">
          <input
            type="checkbox"
            checked={syncPreferences}
            onChange={(e) => onChangeSyncPreferences(e.target.checked)}
            className="mt-0.5 accent-[var(--m3-primary)]"
          />
          <span>
            <span className="font-medium text-[var(--m3-on-surface)]">
              Preferences &amp; Settings
            </span>
            <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
              Syncs portable reader, theme, Bookshelf view/sort, goal, EPUB title, and Watch
              preferences.
            </span>
          </span>
        </label>

        {typeof syncCovers === "boolean" && onChangeSyncCovers && (
          <label className="flex cursor-pointer items-start gap-2.5 text-xs">
            <input
              type="checkbox"
              checked={syncCovers}
              onChange={(e) => onChangeSyncCovers(e.target.checked)}
              className="mt-0.5 accent-[var(--m3-primary)]"
            />
            <span>
              <span className="font-medium text-[var(--m3-on-surface)]">
                Cover Images
              </span>
              <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
                Syncs work and volume cover artwork alongside your library.
              </span>
            </span>
          </label>
        )}
      </div>

      {/* Opt-In Sensitive Items */}
      <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
        <label className="flex cursor-pointer items-start gap-2.5 text-xs">
          <input
            type="checkbox"
            checked={syncMediaServers}
            onChange={(e) => onChangeSyncMediaServers(e.target.checked)}
            className="mt-0.5 accent-[var(--m3-primary)]"
          />
          <span>
            <span className="font-medium text-[var(--m3-on-surface)]">
              Media Servers (Jellyfin / Plex)
            </span>
            <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
              Opt-in: includes server URLs and access tokens in {targetDescription}.
            </span>
          </span>
        </label>

        <label className="flex cursor-pointer items-start gap-2.5 text-xs">
          <input
            type="checkbox"
            checked={syncJimaku}
            onChange={(e) => onChangeSyncJimaku(e.target.checked)}
            className="mt-0.5 accent-[var(--m3-primary)]"
          />
          <span>
            <span className="font-medium text-[var(--m3-on-surface)]">
              Jimaku API Key
            </span>
            <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
              Opt-in: includes your personal Jimaku subtitle API key in {targetDescription}.
            </span>
          </span>
        </label>
      </div>
    </div>
  );
}
