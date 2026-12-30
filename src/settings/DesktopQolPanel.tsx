import { useEffect, useState } from "react";
import { EyeOff, MessageSquare, Minimize2 } from "lucide-react";
import type {
  AppServices,
  DesktopQolSettings,
  DiscordPresenceMode,
} from "../services/types";

export interface DesktopQolPanelProps {
  services: AppServices;
  onSaved?: () => void;
}

const DEFAULT_QOL: DesktopQolSettings = {
  discord: {
    mode: "none",
    disableOnNsfw: true,
    showChars: true,
  },
  blurNsfwCovers: false,
  minimizeToTrayOnClose: false,
};

export function DesktopQolPanel({ services, onSaved }: DesktopQolPanelProps) {
  const [settings, setSettings] = useState<DesktopQolSettings>(DEFAULT_QOL);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void (services.getDesktopQolSettings?.() ?? Promise.resolve(DEFAULT_QOL))
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [services]);

  const updateAndSave = async (next: DesktopQolSettings) => {
    setSettings(next);
    setSaving(true);
    try {
      await services.saveDesktopQolSettings?.(next);
      onSaved?.();
    } finally {
      setSaving(false);
    }
  };

  if (loading) return null;

  return (
    <div className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
          Desktop, Privacy &amp; Presence
        </h3>
        {saving && (
          <span className="text-[11px] text-[var(--m3-on-surface-variant)]">
            Saving…
          </span>
        )}
      </div>

      {/* NSFW Cover Blur */}
      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 py-3 text-xs">
        <div className="flex items-center gap-2.5">
          <EyeOff className="h-4 w-4 text-[var(--m3-primary)]" />
          <div>
            <div className="font-medium text-[var(--m3-on-surface)]">
              Blur NSFW Covers
            </div>
            <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
              Blur covers for works tagged NSFW / 18+ / Eroge until clicked.
            </div>
          </div>
        </div>
        <input
          type="checkbox"
          checked={settings.blurNsfwCovers}
          onChange={(e) =>
            void updateAndSave({
              ...settings,
              blurNsfwCovers: e.target.checked,
            })
          }
          className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
        />
      </label>

      {/* System Tray Minimize (Desktop only) */}
      {services.kind !== "web" && (
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5">
            <Minimize2 className="h-4 w-4 text-[var(--m3-primary)]" />
            <div>
              <div className="font-medium text-[var(--m3-on-surface)]">
                Minimize to System Tray on Close
              </div>
              <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                Keep Kyaru running in the system tray when closing the window.
              </div>
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.minimizeToTrayOnClose}
            onChange={(e) =>
              void updateAndSave({
                ...settings,
                minimizeToTrayOnClose: e.target.checked,
              })
            }
            className="h-4 w-4 accent-[var(--m3-primary)] cursor-pointer"
          />
        </label>
      )}

      {/* Discord Rich Presence (Desktop only) */}
      {services.kind !== "web" && (
        <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4 text-xs">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <MessageSquare className="h-4 w-4 text-[var(--m3-primary)]" />
              <div>
                <div className="font-medium text-[var(--m3-on-surface)]">
                  Discord Rich Presence
                </div>
                <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
                  Share your current game/immersion activity on Discord.
                </div>
              </div>
            </div>
            <select
              aria-label="Discord Rich Presence mode"
              value={settings.discord.mode}
              onChange={(e) =>
                void updateAndSave({
                  ...settings,
                  discord: {
                    ...settings.discord,
                    mode: e.target.value as DiscordPresenceMode,
                  },
                })
              }
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 text-xs"
            >
              <option value="none">Off</option>
              <option value="in_game">In-Game Only</option>
              <option value="all">Always</option>
            </select>
          </div>

          {settings.discord.mode !== "none" && (
            <div className="flex flex-wrap gap-4 border-t border-[var(--border-subtle)] pt-2.5 text-[11px]">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={settings.discord.disableOnNsfw}
                  onChange={(e) =>
                    void updateAndSave({
                      ...settings,
                      discord: {
                        ...settings.discord,
                        disableOnNsfw: e.target.checked,
                      },
                    })
                  }
                />
                Hide presence on NSFW titles
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={settings.discord.showChars}
                  onChange={(e) =>
                    void updateAndSave({
                      ...settings,
                      discord: {
                        ...settings.discord,
                        showChars: e.target.checked,
                      },
                    })
                  }
                />
                Show characters read
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
