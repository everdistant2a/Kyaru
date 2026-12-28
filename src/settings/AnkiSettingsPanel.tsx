import { useEffect, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  Database,
  Film,
  Layers,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import type {
  AnkiSyncConfig,
  AppServices,
  CueAudioFormat,
  DictionaryConfig,
  ScreenshotMode,
  WatchMiningSettings,
} from "../services/types";

export interface AnkiSettingsPanelProps {
  services: AppServices;
  onChanged?: () => void;
  onDictionaryConfigUpdated?: (cfg: DictionaryConfig) => void;
}

const DEFAULT_WATCH_MINING: WatchMiningSettings = {
  audioPadStartMs: 150,
  audioPadEndMs: 250,
  audioFormat: "mp3",
  screenshotMode: "webp",
  animatedAvifFps: 10,
  animatedAvifMaxWidth: 640,
  animatedAvifMaxDurationSec: 6,
  pictureField: null,
  sentenceAudioField: null,
  sentenceField: null,
  updateLastCardOverwrite: false,
};

export function AnkiSettingsPanel({
  services,
  onChanged,
  onDictionaryConfigUpdated,
}: AnkiSettingsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [ankiCfg, setAnkiCfg] = useState<AnkiSyncConfig | null>(null);
  const [wordFieldsDraft, setWordFieldsDraft] = useState("");
  const [sentenceFieldsDraft, setSentenceFieldsDraft] = useState("");

  const [dictCfg, setDictCfg] = useState<DictionaryConfig | null>(null);
  const [ankiDeckDraft, setAnkiDeckDraft] = useState("");
  const [ankiModelDraft, setAnkiModelDraft] = useState("");

  const [miningCfg, setMiningCfg] =
    useState<WatchMiningSettings>(DEFAULT_WATCH_MINING);

  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void Promise.all([
      services.getAnkiConfig(),
      services.getDictionaryConfig().catch(() => null),
      services.getWatchMiningSettings().catch(() => null),
    ])
      .then(([loadedAnki, loadedDict, loadedMining]) => {
        if (!active) return;
        setAnkiCfg(loadedAnki);
        setWordFieldsDraft(loadedAnki.wordFields.join(", "));
        setSentenceFieldsDraft(loadedAnki.sentenceFields.join(", "));
        if (loadedDict) {
          setDictCfg(loadedDict);
          setAnkiDeckDraft(loadedDict.ankiDeck ?? "");
          setAnkiModelDraft(loadedDict.ankiModel ?? "");
        }
        if (loadedMining) {
          setMiningCfg(loadedMining);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [services]);

  const handleSyncNow = async () => {
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await services.syncAnkiMirror();
      setAnkiCfg((prev) =>
        prev ? { ...prev, lastSyncedAtMs: res.syncedAtMs } : prev,
      );
      setNotice(
        `Synced ${res.notesSynced} notes, ${res.cardsSynced} cards, ${res.reviewsSynced} reviews (${res.wordsLinked} word links).`,
      );
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!ankiCfg) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const nextAnki: AnkiSyncConfig = {
        ...ankiCfg,
        endpoint: ankiCfg.endpoint.trim() || "http://127.0.0.1:8765",
        deckFilter: ankiCfg.deckFilter.trim(),
        wordFields: wordFieldsDraft
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        sentenceFields: sentenceFieldsDraft
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      };
      const savedAnki = await services.updateAnkiConfig(nextAnki);
      setAnkiCfg(savedAnki);
      setWordFieldsDraft(savedAnki.wordFields.join(", "));
      setSentenceFieldsDraft(savedAnki.sentenceFields.join(", "));

      const latestDict =
        (await services.getDictionaryConfig().catch(() => null)) ?? dictCfg;
      if (latestDict) {
        const savedDict = await services.updateDictionaryConfig({
          ...latestDict,
          ankiDeck: ankiDeckDraft.trim(),
          ankiModel: ankiModelDraft.trim(),
        });
        setDictCfg(savedDict);
        setAnkiDeckDraft(savedDict.ankiDeck);
        setAnkiModelDraft(savedDict.ankiModel);
        onDictionaryConfigUpdated?.(savedDict);
      }

      if (typeof services.updateWatchMiningSettings === "function") {
        const savedMining = await services.updateWatchMiningSettings({
          ...miningCfg,
          pictureField: miningCfg.pictureField?.trim()
            ? miningCfg.pictureField.trim()
            : null,
          sentenceAudioField: miningCfg.sentenceAudioField?.trim()
            ? miningCfg.sentenceAudioField.trim()
            : null,
          sentenceField: miningCfg.sentenceField?.trim()
            ? miningCfg.sentenceField.trim()
            : null,
        });
        setMiningCfg(savedMining);
      }

      setNotice("Anki & mining settings saved.");
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading || !ankiCfg) {
    return (
      <div className="flex items-center gap-2 py-8 text-xs text-[var(--m3-on-surface-variant)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading Anki settings…
      </div>
    );
  }

  const inputCls =
    "w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none";

  return (
    <form onSubmit={(e) => void handleSave(e)} className="space-y-4 text-xs">
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* 1. AnkiConnect Mirror */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
              <Database className="h-4 w-4 text-[var(--m3-primary)]" />
              AnkiConnect Mirror
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
              Mirrors Anki cards and review history into Kyaru&apos;s local database for retention,
              known-word comprehension, and relookup leech analytics.
            </p>
          </div>
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSyncNow()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
          >
            {syncing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Sync Mirror Now
          </button>
        </div>

        <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
          <input
            type="checkbox"
            checked={ankiCfg.enabled}
            onChange={(e) =>
              setAnkiCfg({ ...ankiCfg, enabled: e.target.checked })
            }
            className="accent-[var(--m3-primary)]"
          />
          <span className="font-medium text-[var(--m3-on-surface)]">
            Auto-sync daily (when Anki is running)
          </span>
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              AnkiConnect Endpoint
            </span>
            <input
              type="text"
              value={ankiCfg.endpoint}
              onChange={(e) =>
                setAnkiCfg({ ...ankiCfg, endpoint: e.target.value })
              }
              placeholder="http://127.0.0.1:8765"
              className={`${inputCls} font-mono`}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Deck Filter (optional)
            </span>
            <input
              type="text"
              value={ankiCfg.deckFilter}
              onChange={(e) =>
                setAnkiCfg({ ...ankiCfg, deckFilter: e.target.value })
              }
              placeholder="e.g. Japanese::Mining"
              className={inputCls}
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Word Fields (comma-separated)
            </span>
            <input
              type="text"
              value={wordFieldsDraft}
              onChange={(e) => setWordFieldsDraft(e.target.value)}
              placeholder="Expression, Word, Vocab"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Sentence Fields (comma-separated)
            </span>
            <input
              type="text"
              value={sentenceFieldsDraft}
              onChange={(e) => setSentenceFieldsDraft(e.target.value)}
              placeholder="Sentence, Context"
              className={inputCls}
            />
          </label>
        </div>
      </section>

      {/* 2. Dictionary Mining Defaults */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
            <Layers className="h-4 w-4 text-[var(--m3-primary)]" />
            Dictionary Card Defaults
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
            Target deck and note type when clicking &ldquo;Mine to Anki&rdquo; in the Hachidori
            popup. Leave blank to use Hachidori&apos;s default profile.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Default Deck
            </span>
            <input
              type="text"
              value={ankiDeckDraft}
              onChange={(e) => setAnkiDeckDraft(e.target.value)}
              placeholder="Auto"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Default Note Type
            </span>
            <input
              type="text"
              value={ankiModelDraft}
              onChange={(e) => setAnkiModelDraft(e.target.value)}
              placeholder="Auto"
              className={inputCls}
            />
          </label>
        </div>
      </section>

      {/* 3. Watch Mining & Media Capture */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
            <Film className="h-4 w-4 text-[var(--m3-primary)]" />
            Watch Mining &amp; Media Capture
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
            Note field overrides and cue media capture settings for Watch mining and Update Last
            Card (<span className="font-mono">Shift+M</span>).
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Picture Field
            </span>
            <input
              type="text"
              value={miningCfg.pictureField ?? ""}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  pictureField: e.target.value || null,
                })
              }
              placeholder="Auto"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Sentence Audio Field
            </span>
            <input
              type="text"
              value={miningCfg.sentenceAudioField ?? ""}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  sentenceAudioField: e.target.value || null,
                })
              }
              placeholder="Auto"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Sentence Field
            </span>
            <input
              type="text"
              value={miningCfg.sentenceField ?? ""}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  sentenceField: e.target.value || null,
                })
              }
              placeholder="Auto"
              className={inputCls}
            />
          </label>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Audio Pad Start (ms)
            </span>
            <input
              type="number"
              min={0}
              max={5000}
              step={50}
              value={miningCfg.audioPadStartMs}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  audioPadStartMs: Math.max(0, Number(e.target.value) || 0),
                })
              }
              className={`${inputCls} font-mono tabular-nums`}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Audio Pad End (ms)
            </span>
            <input
              type="number"
              min={0}
              max={5000}
              step={50}
              value={miningCfg.audioPadEndMs}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  audioPadEndMs: Math.max(0, Number(e.target.value) || 0),
                })
              }
              className={`${inputCls} font-mono tabular-nums`}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Cue Audio Format
            </span>
            <select
              value={miningCfg.audioFormat}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  audioFormat: e.target.value as CueAudioFormat,
                })
              }
              className={inputCls}
            >
              <option value="mp3">MP3</option>
              <option value="opus">Opus</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Screenshot Format
            </span>
            <select
              value={miningCfg.screenshotMode}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  screenshotMode: e.target.value as ScreenshotMode,
                })
              }
              className={inputCls}
            >
              <option value="webp">Static WebP</option>
              <option value="animated_avif">Animated AVIF</option>
            </select>
          </label>
        </div>

        {miningCfg.screenshotMode === "animated_avif" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="font-medium text-[var(--m3-on-surface-variant)]">
                Animated AVIF FPS
              </span>
              <input
                type="number"
                min={4}
                max={24}
                value={miningCfg.animatedAvifFps}
                onChange={(e) =>
                  setMiningCfg({
                    ...miningCfg,
                    animatedAvifFps: Math.max(
                      4,
                      Math.min(24, Number(e.target.value) || 10),
                    ),
                  })
                }
                className={`${inputCls} font-mono tabular-nums`}
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-[var(--m3-on-surface-variant)]">
                Animated AVIF Max Width (px)
              </span>
              <input
                type="number"
                min={240}
                max={1280}
                step={40}
                value={miningCfg.animatedAvifMaxWidth}
                onChange={(e) =>
                  setMiningCfg({
                    ...miningCfg,
                    animatedAvifMaxWidth: Math.max(
                      240,
                      Math.min(1280, Number(e.target.value) || 640),
                    ),
                  })
                }
                className={`${inputCls} font-mono tabular-nums`}
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-[var(--m3-on-surface-variant)]">
                Animated AVIF Max Duration (s)
              </span>
              <input
                type="number"
                min={1}
                max={15}
                value={miningCfg.animatedAvifMaxDurationSec}
                onChange={(e) =>
                  setMiningCfg({
                    ...miningCfg,
                    animatedAvifMaxDurationSec: Math.max(
                      1,
                      Math.min(15, Number(e.target.value) || 6),
                    ),
                  })
                }
                className={`${inputCls} font-mono tabular-nums`}
              />
            </label>
          </div>
        )}

        <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
          <input
            type="checkbox"
            checked={miningCfg.updateLastCardOverwrite}
            onChange={(e) =>
              setMiningCfg({
                ...miningCfg,
                updateLastCardOverwrite: e.target.checked,
              })
            }
            className="accent-[var(--m3-primary)]"
          />
          <span className="font-medium text-[var(--m3-on-surface)]">
            Overwrite existing fields on Update Last Card
          </span>
        </label>
      </section>

      <div className="flex items-center justify-end">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-5 py-2 text-xs font-semibold text-[var(--m3-on-primary)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save Anki Settings
        </button>
      </div>
    </form>
  );
}
