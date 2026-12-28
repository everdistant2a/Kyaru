import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  BookOpen,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plug,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Tag as TagIcon,
  XCircle,
} from "lucide-react";
import type {
  AnkiConnectInspectResult,
  AnkiSyncConfig,
  AppServices,
  CueAudioFormat,
  DictionaryConfig,
  FieldWritePolicy,
  MediaMiningOverride,
  MediaScreenshotMode,
  MiningFieldPolicy,
  MiningMediaKind,
  ScreenshotMode,
  WatchMiningSettings,
} from "../services/types";
import { detectAnkiFieldMapping } from "./ankiPresets";

type MediaProfileTab = "all" | MiningMediaKind;

function isMediaOverrideActive(ov?: MediaMiningOverride | null): boolean {
  if (!ov) return false;
  return Boolean(
    ov.deckName ||
      ov.modelName ||
      ov.screenshotMode ||
      ov.audioEnabled !== undefined && ov.audioEnabled !== null ||
      ov.audioFormat ||
      ov.picturePolicy ||
      ov.sentenceAudioPolicy ||
      ov.sentencePolicy ||
      ov.sourcePolicy ||
      ov.previousSentencePolicy ||
      (ov.addWorkTag !== undefined && ov.addWorkTag !== null) ||
      (ov.extraTags && ov.extraTags.length > 0) ||
      (ov.openInAnkiBrowserAfterMine !== undefined &&
        ov.openInAnkiBrowserAfterMine !== null),
  );
}

export interface AnkiSettingsPanelProps {
  services: AppServices;
  onChanged?: () => void;
  onDictionaryConfigUpdated?: (cfg: DictionaryConfig) => void;
}

const DEFAULT_ENABLED_POLICY: MiningFieldPolicy = {
  enabled: true,
  mode: "skip_if_filled",
};

const DEFAULT_DISABLED_POLICY: MiningFieldPolicy = {
  enabled: false,
  mode: "skip_if_filled",
};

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
  sourceField: null,
  previousSentenceField: null,
  previousPictureField: null,
  picturePolicy: { ...DEFAULT_ENABLED_POLICY },
  sentenceAudioPolicy: { ...DEFAULT_ENABLED_POLICY },
  sentencePolicy: { ...DEFAULT_ENABLED_POLICY },
  sourcePolicy: { ...DEFAULT_ENABLED_POLICY },
  previousSentencePolicy: { ...DEFAULT_DISABLED_POLICY },
  previousPicturePolicy: { ...DEFAULT_DISABLED_POLICY },
  addWorkTag: false,
  parentTag: "",
  customTags: [],
  openInAnkiBrowserAfterMine: false,
  mediaProfiles: {},
  updateLastCardOverwrite: false,
};

function normalizeMiningSettings(
  loaded: WatchMiningSettings | null,
): WatchMiningSettings {
  if (!loaded) return { ...DEFAULT_WATCH_MINING };
  const legacyMode: FieldWritePolicy = loaded.updateLastCardOverwrite
    ? "overwrite"
    : "skip_if_filled";
  return {
    ...DEFAULT_WATCH_MINING,
    ...loaded,
    picturePolicy: loaded.picturePolicy ?? { enabled: true, mode: legacyMode },
    sentenceAudioPolicy: loaded.sentenceAudioPolicy ?? {
      enabled: true,
      mode: legacyMode,
    },
    sentencePolicy: loaded.sentencePolicy ?? { enabled: true, mode: legacyMode },
    sourcePolicy: loaded.sourcePolicy ?? { ...DEFAULT_ENABLED_POLICY },
    previousSentencePolicy: loaded.previousSentencePolicy ?? {
      ...DEFAULT_DISABLED_POLICY,
    },
    previousPicturePolicy: loaded.previousPicturePolicy ?? {
      ...DEFAULT_DISABLED_POLICY,
    },
    addWorkTag: loaded.addWorkTag ?? false,
    parentTag: loaded.parentTag ?? "",
    customTags: loaded.customTags ?? [],
    openInAnkiBrowserAfterMine: loaded.openInAnkiBrowserAfterMine ?? false,
    mediaProfiles: loaded.mediaProfiles ?? {},
  };
}

export function AnkiSettingsPanel({
  services,
  onChanged,
  onDictionaryConfigUpdated,
}: AnkiSettingsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [ankiCfg, setAnkiCfg] = useState<AnkiSyncConfig | null>(null);
  const [showApiKey, setShowApiKey] = useState(false);
  const [wordFieldsDraft, setWordFieldsDraft] = useState("");
  const [sentenceFieldsDraft, setSentenceFieldsDraft] = useState("");

  const [dictCfg, setDictCfg] = useState<DictionaryConfig | null>(null);
  const [ankiDeckDraft, setAnkiDeckDraft] = useState("");
  const [ankiModelDraft, setAnkiModelDraft] = useState("");

  const [miningCfg, setMiningCfg] =
    useState<WatchMiningSettings>(DEFAULT_WATCH_MINING);
  const [customTagsDraft, setCustomTagsDraft] = useState("");
  const [activeMediaTab, setActiveMediaTab] = useState<MediaProfileTab>("all");
  const [mediaExtraTagsDraft, setMediaExtraTagsDraft] = useState<
    Record<MiningMediaKind, string>
  >({ novel: "", manga: "", video: "" });

  const [inspectResult, setInspectResult] =
    useState<AnkiConnectInspectResult | null>(null);
  const [testingConnection, setTestingConnection] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runInspect = useCallback(
    async (
      endpoint?: string,
      apiKey?: string,
      opts?: { silent?: boolean },
    ) => {
      if (typeof services.inspectAnkiConnect !== "function") return;
      if (!opts?.silent) {
        setTestingConnection(true);
        setError(null);
        setNotice(null);
      }
      try {
        const res = await services.inspectAnkiConnect({
          endpoint: endpoint?.trim() || undefined,
          apiKey: apiKey?.trim() ?? undefined,
        });
        setInspectResult(res);
        if (!opts?.silent) {
          setNotice(
            `Connected to AnkiConnect v${res.version} (${res.decks.length} deck${res.decks.length === 1 ? "" : "s"}, ${res.models.length} note type${res.models.length === 1 ? "" : "s"}).`,
          );
        }
      } catch (err) {
        if (!opts?.silent) {
          setInspectResult(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!opts?.silent) setTestingConnection(false);
      }
    },
    [services],
  );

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
        const normalized = normalizeMiningSettings(loadedMining);
        setMiningCfg(normalized);
        setCustomTagsDraft((normalized.customTags ?? []).join(", "));
        setMediaExtraTagsDraft({
          novel: (normalized.mediaProfiles?.novel?.extraTags ?? []).join(", "),
          manga: (normalized.mediaProfiles?.manga?.extraTags ?? []).join(", "),
          video: (normalized.mediaProfiles?.video?.extraTags ?? []).join(", "),
        });
        void runInspect(loadedAnki.endpoint, loadedAnki.apiKey ?? "", {
          silent: true,
        });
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
  }, [services, runInspect]);

  const activeModelFields = useMemo(() => {
    if (!inspectResult) return [];
    const trimmedModel = ankiModelDraft.trim();
    if (trimmedModel && inspectResult.modelFields[trimmedModel]) {
      return inspectResult.modelFields[trimmedModel];
    }
    const all = new Set<string>();
    for (const fields of Object.values(inspectResult.modelFields)) {
      for (const f of fields) all.add(f);
    }
    return Array.from(all);
  }, [inspectResult, ankiModelDraft]);

  const detectedPreset = useMemo(() => {
    if (!inspectResult) return null;
    const trimmedModel = ankiModelDraft.trim();
    const fields = trimmedModel
      ? inspectResult.modelFields[trimmedModel]
      : undefined;
    if (!fields || fields.length === 0) return null;
    return detectAnkiFieldMapping(fields);
  }, [inspectResult, ankiModelDraft]);

  const presetNeedsApply = useMemo(() => {
    if (!detectedPreset) return false;
    return (
      (detectedPreset.pictureField &&
        miningCfg.pictureField !== detectedPreset.pictureField) ||
      (detectedPreset.sentenceAudioField &&
        miningCfg.sentenceAudioField !== detectedPreset.sentenceAudioField) ||
      (detectedPreset.sentenceField &&
        miningCfg.sentenceField !== detectedPreset.sentenceField) ||
      (detectedPreset.sourceField &&
        miningCfg.sourceField !== detectedPreset.sourceField) ||
      (detectedPreset.previousSentenceField &&
        miningCfg.previousSentenceField !== detectedPreset.previousSentenceField)
    );
  }, [detectedPreset, miningCfg]);

  const handleApplyDetectedPreset = () => {
    if (!detectedPreset) return;
    setMiningCfg((prev) => ({
      ...prev,
      pictureField: detectedPreset.pictureField ?? prev.pictureField,
      sentenceAudioField:
        detectedPreset.sentenceAudioField ?? prev.sentenceAudioField,
      sentenceField: detectedPreset.sentenceField ?? prev.sentenceField,
      sourceField: detectedPreset.sourceField ?? prev.sourceField,
      previousSentenceField:
        detectedPreset.previousSentenceField ?? prev.previousSentenceField,
    }));
    if (detectedPreset.wordField) {
      setWordFieldsDraft((prev) => {
        const list = prev
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          !list.some(
            (item) =>
              item.toLowerCase() === detectedPreset.wordField!.toLowerCase(),
          )
        ) {
          return [detectedPreset.wordField!, ...list].join(", ");
        }
        return prev;
      });
    }
    if (detectedPreset.sentenceField) {
      setSentenceFieldsDraft((prev) => {
        const list = prev
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          !list.some(
            (item) =>
              item.toLowerCase() ===
              detectedPreset.sentenceField!.toLowerCase(),
          )
        ) {
          return [detectedPreset.sentenceField!, ...list].join(", ");
        }
        return prev;
      });
    }
    setNotice(
      `Applied ${detectedPreset.presetLabel} field mappings. Click "Save Anki Settings" to persist.`,
    );
  };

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
        apiKey: (ankiCfg.apiKey ?? "").trim(),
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

      const parsedCustomTags = customTagsDraft
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const buildMediaProfiles = (): Partial<
        Record<MiningMediaKind, MediaMiningOverride>
      > => {
        const out: Partial<Record<MiningMediaKind, MediaMiningOverride>> = {};
        for (const kind of ["novel", "manga", "video"] as const) {
          const existing = miningCfg.mediaProfiles?.[kind] ?? {};
          const extraTags = (mediaExtraTagsDraft[kind] ?? "")
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          const merged: MediaMiningOverride = {
            ...existing,
            deckName: existing.deckName?.trim() || null,
            modelName: existing.modelName?.trim() || null,
            extraTags: extraTags.length > 0 ? extraTags : null,
          };
          if (isMediaOverrideActive(merged)) {
            out[kind] = merged;
          }
        }
        return out;
      };

      if (typeof services.updateWatchMiningSettings === "function") {
        const picPolicy = miningCfg.picturePolicy ?? DEFAULT_ENABLED_POLICY;
        const audPolicy =
          miningCfg.sentenceAudioPolicy ?? DEFAULT_ENABLED_POLICY;
        const sentPolicy = miningCfg.sentencePolicy ?? DEFAULT_ENABLED_POLICY;
        const savedMining = await services.updateWatchMiningSettings({
          ...miningCfg,
          pictureField: miningCfg.pictureField?.trim() || null,
          sentenceAudioField: miningCfg.sentenceAudioField?.trim() || null,
          sentenceField: miningCfg.sentenceField?.trim() || null,
          sourceField: miningCfg.sourceField?.trim() || null,
          previousSentenceField:
            miningCfg.previousSentenceField?.trim() || null,
          previousPictureField: miningCfg.previousPictureField?.trim() || null,
          picturePolicy: picPolicy,
          sentenceAudioPolicy: audPolicy,
          sentencePolicy: sentPolicy,
          sourcePolicy: miningCfg.sourcePolicy ?? DEFAULT_ENABLED_POLICY,
          previousSentencePolicy:
            miningCfg.previousSentencePolicy ?? DEFAULT_DISABLED_POLICY,
          previousPicturePolicy:
            miningCfg.previousPicturePolicy ?? DEFAULT_DISABLED_POLICY,
          addWorkTag: Boolean(miningCfg.addWorkTag),
          parentTag: (miningCfg.parentTag ?? "").trim(),
          customTags: parsedCustomTags,
          openInAnkiBrowserAfterMine: Boolean(
            miningCfg.openInAnkiBrowserAfterMine,
          ),
          mediaProfiles: buildMediaProfiles(),
          updateLastCardOverwrite:
            picPolicy.mode === "overwrite" ||
            audPolicy.mode === "overwrite" ||
            sentPolicy.mode === "overwrite",
        });
        const normalized = normalizeMiningSettings(savedMining);
        setMiningCfg(normalized);
        setCustomTagsDraft((normalized.customTags ?? []).join(", "));
        setMediaExtraTagsDraft({
          novel: (normalized.mediaProfiles?.novel?.extraTags ?? []).join(", "),
          manga: (normalized.mediaProfiles?.manga?.extraTags ?? []).join(", "),
          video: (normalized.mediaProfiles?.video?.extraTags ?? []).join(", "),
        });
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

  const fieldRows: Array<{
    key:
      | "picture"
      | "sentenceAudio"
      | "sentence"
      | "source"
      | "previousSentence";
    label: string;
    placeholder: string;
    fieldValue: string | null | undefined;
    policy: MiningFieldPolicy;
    onFieldChange: (val: string | null) => void;
    onPolicyChange: (next: MiningFieldPolicy) => void;
  }> = [
    {
      key: "picture",
      label: "Picture",
      placeholder: "Auto (e.g. Picture)",
      fieldValue: miningCfg.pictureField,
      policy: miningCfg.picturePolicy ?? DEFAULT_ENABLED_POLICY,
      onFieldChange: (val) =>
        setMiningCfg((prev) => ({ ...prev, pictureField: val })),
      onPolicyChange: (policy) =>
        setMiningCfg((prev) => ({ ...prev, picturePolicy: policy })),
    },
    {
      key: "sentenceAudio",
      label: "Sentence Audio",
      placeholder: "Auto (e.g. SentenceAudio)",
      fieldValue: miningCfg.sentenceAudioField,
      policy: miningCfg.sentenceAudioPolicy ?? DEFAULT_ENABLED_POLICY,
      onFieldChange: (val) =>
        setMiningCfg((prev) => ({ ...prev, sentenceAudioField: val })),
      onPolicyChange: (policy) =>
        setMiningCfg((prev) => ({ ...prev, sentenceAudioPolicy: policy })),
    },
    {
      key: "sentence",
      label: "Sentence",
      placeholder: "Auto (e.g. Sentence)",
      fieldValue: miningCfg.sentenceField,
      policy: miningCfg.sentencePolicy ?? DEFAULT_ENABLED_POLICY,
      onFieldChange: (val) =>
        setMiningCfg((prev) => ({ ...prev, sentenceField: val })),
      onPolicyChange: (policy) =>
        setMiningCfg((prev) => ({ ...prev, sentencePolicy: policy })),
    },
    {
      key: "source",
      label: "Source / Work Title",
      placeholder: "Optional (e.g. MiscInfo)",
      fieldValue: miningCfg.sourceField,
      policy: miningCfg.sourcePolicy ?? DEFAULT_ENABLED_POLICY,
      onFieldChange: (val) =>
        setMiningCfg((prev) => ({ ...prev, sourceField: val })),
      onPolicyChange: (policy) =>
        setMiningCfg((prev) => ({ ...prev, sourcePolicy: policy })),
    },
    {
      key: "previousSentence",
      label: "Previous Sentence",
      placeholder: "Optional (e.g. PreviousSentence)",
      fieldValue: miningCfg.previousSentenceField,
      policy: miningCfg.previousSentencePolicy ?? DEFAULT_DISABLED_POLICY,
      onFieldChange: (val) =>
        setMiningCfg((prev) => ({ ...prev, previousSentenceField: val })),
      onPolicyChange: (policy) =>
        setMiningCfg((prev) => ({ ...prev, previousSentencePolicy: policy })),
    },
  ];

  return (
    <form onSubmit={(e) => void handleSave(e)} className="space-y-4 text-xs">
      <datalist id="anki-live-decks">
        {(inspectResult?.decks ?? []).map((deck) => (
          <option key={deck} value={deck} />
        ))}
      </datalist>
      <datalist id="anki-live-models">
        {(inspectResult?.models ?? []).map((model) => (
          <option key={model} value={model} />
        ))}
      </datalist>
      <datalist id="anki-live-fields">
        {activeModelFields.map((field) => (
          <option key={field} value={field} />
        ))}
      </datalist>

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

      {/* 1. AnkiConnect Connection & Mirror */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
              <Database className="h-4 w-4 text-[var(--m3-primary)]" />
              AnkiConnect &amp; Mirror
              {inspectResult?.connected && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                  <CheckCircle2 className="h-3 w-3" />
                  v{inspectResult.version} · {inspectResult.decks.length} decks
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
              Connects to AnkiConnect for card mining, field auto-detection, and
              review history analytics.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={testingConnection}
              onClick={() =>
                void runInspect(ankiCfg.endpoint, ankiCfg.apiKey ?? "")
              }
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              {testingConnection ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plug className="h-3.5 w-3.5" />
              )}
              Test Connection
            </button>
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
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
              API Key (optional)
            </span>
            <div className="relative">
              <input
                type={showApiKey ? "text" : "password"}
                value={ankiCfg.apiKey ?? ""}
                onChange={(e) =>
                  setAnkiCfg({ ...ankiCfg, apiKey: e.target.value })
                }
                placeholder="Leave blank if unset"
                className={`${inputCls} pr-9 font-mono`}
              />
              <button
                type="button"
                aria-label={showApiKey ? "Hide API key" : "Show API key"}
                onClick={() => setShowApiKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)] cursor-pointer"
              >
                {showApiKey ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Mirror Deck Filter (optional)
            </span>
            <input
              type="text"
              list="anki-live-decks"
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
              Mirror Word Fields (comma-separated)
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
              Mirror Sentence Fields (comma-separated)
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

      {/* 2. Target Deck, Note Type & Auto-Mapping */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
            <Layers className="h-4 w-4 text-[var(--m3-primary)]" />
            Dictionary Card Defaults
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
            Target deck and note type when clicking &ldquo;Mine to Anki&rdquo;.
            Test Connection above to pick directly from Anki.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Default Deck
            </span>
            <input
              type="text"
              list="anki-live-decks"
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
              list="anki-live-models"
              value={ankiModelDraft}
              onChange={(e) => setAnkiModelDraft(e.target.value)}
              placeholder="Auto"
              className={inputCls}
            />
          </label>
        </div>

        {detectedPreset && presetNeedsApply && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--m3-primary)]/35 bg-[var(--m3-primary-container)]/35 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--m3-on-surface)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
                Detected {detectedPreset.presetLabel} fields for &ldquo;
                {ankiModelDraft.trim()}&rdquo;
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
                {[
                  detectedPreset.sentenceField &&
                    `Sentence → ${detectedPreset.sentenceField}`,
                  detectedPreset.sentenceAudioField &&
                    `Audio → ${detectedPreset.sentenceAudioField}`,
                  detectedPreset.pictureField &&
                    `Picture → ${detectedPreset.pictureField}`,
                  detectedPreset.sourceField &&
                    `Source → ${detectedPreset.sourceField}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <button
              type="button"
              onClick={handleApplyDetectedPreset}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--m3-on-primary)] hover:opacity-90 cursor-pointer"
            >
              <Sparkles className="h-3 w-3" />
              Apply Detected Fields
            </button>
          </div>
        )}
      </section>

      {/* 3. Field Mapping, Per-Field Policies & Media Capture */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
              <Film className="h-4 w-4 text-[var(--m3-primary)]" />
              Media Profiles, Field Mapping &amp; Capture
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
              Set global defaults for all media, or customize Novels, Manga, and
              Video &amp; Anime individually.
            </p>
          </div>
          {activeMediaTab !== "all" && (
            <button
              type="button"
              onClick={() => {
                setMiningCfg((prev) => {
                  const nextProfiles = { ...(prev.mediaProfiles ?? {}) };
                  delete nextProfiles[activeMediaTab];
                  return { ...prev, mediaProfiles: nextProfiles };
                });
                setMediaExtraTagsDraft((prev) => ({
                  ...prev,
                  [activeMediaTab]: "",
                }));
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-1 text-[11px] font-medium text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              Reset to Defaults
            </button>
          )}
        </div>

        <div
          role="tablist"
          aria-label="Anki media profiles"
          className="flex flex-wrap gap-1.5"
        >
          {(
            [
              { id: "all", label: "All Media (Defaults)", icon: Layers },
              { id: "novel", label: "Novels", icon: BookOpen },
              { id: "manga", label: "Manga", icon: ImageIcon },
              { id: "video", label: "Video & Anime", icon: Film },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const selected = activeMediaTab === id;
            const hasCustom =
              id !== "all" &&
              (isMediaOverrideActive(miningCfg.mediaProfiles?.[id]) ||
                Boolean(mediaExtraTagsDraft[id]?.trim()));
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveMediaTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  selected
                    ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                    : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
                {hasCustom && (
                  <span
                    aria-label="Customized"
                    className={`h-1.5 w-1.5 rounded-full ${
                      selected ? "bg-[var(--m3-on-primary)]" : "bg-[var(--m3-primary)]"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        {activeMediaTab === "all" ? (
          <>

        <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)]">
          <div className="hidden grid-cols-[1.1fr_1.4fr_auto_1fr] gap-2 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--m3-on-surface-variant)] sm:grid">
            <span>Role</span>
            <span>Anki Field</span>
            <span className="text-center">On</span>
            <span>When Filled</span>
          </div>
          <div className="divide-y divide-[var(--border-subtle)]">
            {fieldRows.map((row) => (
              <div
                key={row.key}
                className="grid grid-cols-1 items-center gap-2 px-3 py-2 sm:grid-cols-[1.1fr_1.4fr_auto_1fr]"
              >
                <span className="font-medium text-[var(--m3-on-surface)]">
                  {row.label}
                </span>
                <input
                  type="text"
                  list="anki-live-fields"
                  aria-label={`${row.label} Field`}
                  value={row.fieldValue ?? ""}
                  onChange={(e) =>
                    row.onFieldChange(e.target.value ? e.target.value : null)
                  }
                  placeholder={row.placeholder}
                  className={inputCls}
                />
                <label className="flex items-center justify-start gap-1.5 sm:justify-center cursor-pointer">
                  <input
                    type="checkbox"
                    aria-label={`Enable ${row.label}`}
                    checked={row.policy.enabled}
                    onChange={(e) =>
                      row.onPolicyChange({
                        ...row.policy,
                        enabled: e.target.checked,
                      })
                    }
                    className="accent-[var(--m3-primary)]"
                  />
                  <span className="text-[11px] text-[var(--m3-on-surface-variant)] sm:hidden">
                    Enabled
                  </span>
                </label>
                <select
                  aria-label={`${row.label} write mode`}
                  disabled={!row.policy.enabled}
                  value={row.policy.mode}
                  onChange={(e) =>
                    row.onPolicyChange({
                      ...row.policy,
                      mode: e.target.value as FieldWritePolicy,
                    })
                  }
                  className={`${inputCls} disabled:opacity-45`}
                >
                  <option value="skip_if_filled">Skip if filled</option>
                  <option value="overwrite">Overwrite</option>
                  <option value="append">Append</option>
                </select>
              </div>
            ))}
          </div>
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
          </>
        ) : (() => {
          const kind: MiningMediaKind = activeMediaTab;
          const profile: MediaMiningOverride =
            miningCfg.mediaProfiles?.[kind] ?? {};
          const patchProfile = (patch: Partial<MediaMiningOverride>) => {
            setMiningCfg((prev) => ({
              ...prev,
              mediaProfiles: {
                ...(prev.mediaProfiles ?? {}),
                [kind]: {
                  ...(prev.mediaProfiles?.[kind] ?? {}),
                  ...patch,
                },
              },
            }));
          };
          const triStateVal = (v: boolean | null | undefined) =>
            v === true ? "on" : v === false ? "off" : "inherit";
          const parseTriState = (v: string): boolean | null =>
            v === "on" ? true : v === "off" ? false : null;
          const showVideoAvifTuning =
            kind === "video" &&
            (profile.screenshotMode === "animated_avif" ||
              (!profile.screenshotMode &&
                miningCfg.screenshotMode === "animated_avif"));

          return (
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5">
              <p className="text-[11px] text-[var(--m3-on-surface-variant)]">
                {kind === "novel"
                  ? "Novels default to attaching the book cover to Picture (no animated screenshots or clip audio)."
                  : kind === "manga"
                    ? "Manga defaults to attaching the current page as a static WebP image (no animated screenshots or clip audio)."
                    : "Video & Anime supports static WebP or Animated AVIF clips, plus cue audio capture."}
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Deck Override
                  </span>
                  <input
                    type="text"
                    list="anki-live-decks"
                    aria-label={`${kind} deck override`}
                    value={profile.deckName ?? ""}
                    onChange={(e) =>
                      patchProfile({ deckName: e.target.value || null })
                    }
                    placeholder="Inherit global default"
                    className={inputCls}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Note Type Override
                  </span>
                  <input
                    type="text"
                    list="anki-live-models"
                    aria-label={`${kind} note type override`}
                    value={profile.modelName ?? ""}
                    onChange={(e) =>
                      patchProfile({ modelName: e.target.value || null })
                    }
                    placeholder="Inherit global default"
                    className={inputCls}
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Picture Attachment
                  </span>
                  <select
                    aria-label={`${kind} picture mode`}
                    value={profile.screenshotMode ?? ""}
                    onChange={(e) =>
                      patchProfile({
                        screenshotMode:
                          (e.target.value as MediaScreenshotMode) || null,
                      })
                    }
                    className={inputCls}
                  >
                    {kind === "novel" && (
                      <>
                        <option value="">Book Cover (Default)</option>
                        <option value="cover">Book Cover</option>
                        <option value="off">Off (Text only)</option>
                      </>
                    )}
                    {kind === "manga" && (
                      <>
                        <option value="">Current Page WebP (Default)</option>
                        <option value="webp">Current Page (Static WebP)</option>
                        <option value="off">Off (Text only)</option>
                      </>
                    )}
                    {kind === "video" && (
                      <>
                        <option value="">Inherit global</option>
                        <option value="webp">Static WebP</option>
                        <option value="animated_avif">Animated AVIF</option>
                        <option value="off">Off</option>
                      </>
                    )}
                  </select>
                </label>

                {kind === "video" && (
                  <>
                    <label className="block space-y-1">
                      <span className="font-medium text-[var(--m3-on-surface-variant)]">
                        Cue Audio Capture
                      </span>
                      <select
                        aria-label="video audio capture"
                        value={triStateVal(profile.audioEnabled)}
                        onChange={(e) =>
                          patchProfile({
                            audioEnabled: parseTriState(e.target.value),
                          })
                        }
                        className={inputCls}
                      >
                        <option value="inherit">Enabled (Default)</option>
                        <option value="on">Enabled</option>
                        <option value="off">Off</option>
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="font-medium text-[var(--m3-on-surface-variant)]">
                        Cue Audio Format
                      </span>
                      <select
                        aria-label="video audio format"
                        disabled={profile.audioEnabled === false}
                        value={profile.audioFormat ?? ""}
                        onChange={(e) =>
                          patchProfile({
                            audioFormat:
                              (e.target.value as CueAudioFormat) || null,
                          })
                        }
                        className={`${inputCls} disabled:opacity-45`}
                      >
                        <option value="">Inherit global</option>
                        <option value="mp3">MP3</option>
                        <option value="opus">Opus</option>
                      </select>
                    </label>
                  </>
                )}

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Extra Tags for{" "}
                    {kind === "novel"
                      ? "Novels"
                      : kind === "manga"
                        ? "Manga"
                        : "Video"}
                  </span>
                  <input
                    type="text"
                    aria-label={`${kind} extra tags`}
                    value={mediaExtraTagsDraft[kind] ?? ""}
                    onChange={(e) =>
                      setMediaExtraTagsDraft((prev) => ({
                        ...prev,
                        [kind]: e.target.value,
                      }))
                    }
                    placeholder={
                      kind === "novel"
                        ? "e.g. novel"
                        : kind === "manga"
                          ? "e.g. manga"
                          : "e.g. anime"
                    }
                    className={inputCls}
                  />
                </label>
              </div>

              {showVideoAvifTuning && (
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

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Add Work Title as Tag
                  </span>
                  <select
                    aria-label={`${kind} add work tag`}
                    value={triStateVal(profile.addWorkTag)}
                    onChange={(e) =>
                      patchProfile({
                        addWorkTag: parseTriState(e.target.value),
                      })
                    }
                    className={inputCls}
                  >
                    <option value="inherit">Inherit global</option>
                    <option value="on">Always on</option>
                    <option value="off">Off</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="font-medium text-[var(--m3-on-surface-variant)]">
                    Open in Anki Browser After Mining
                  </span>
                  <select
                    aria-label={`${kind} open in browser`}
                    value={triStateVal(profile.openInAnkiBrowserAfterMine)}
                    onChange={(e) =>
                      patchProfile({
                        openInAnkiBrowserAfterMine: parseTriState(
                          e.target.value,
                        ),
                      })
                    }
                    className={inputCls}
                  >
                    <option value="inherit">Inherit global</option>
                    <option value="on">Always on</option>
                    <option value="off">Off</option>
                  </select>
                </label>
              </div>
            </div>
          );
        })()}
      </section>

      {/* 4. Tags & Post-Mine Behavior */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
            <TagIcon className="h-4 w-4 text-[var(--m3-primary)]" />
            Tags &amp; Post-Mine Actions
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--m3-on-surface-variant)]">
            Automatically tag mined and updated cards by show or book, and
            optionally open them in Anki right away.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Parent Tag Prefix (optional)
            </span>
            <input
              type="text"
              value={miningCfg.parentTag ?? ""}
              onChange={(e) =>
                setMiningCfg({ ...miningCfg, parentTag: e.target.value })
              }
              placeholder="e.g. Kyaru"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[var(--m3-on-surface-variant)]">
              Custom Tags (comma or space-separated)
            </span>
            <input
              type="text"
              value={customTagsDraft}
              onChange={(e) => setCustomTagsDraft(e.target.value)}
              placeholder="e.g. immersion, anime"
              className={inputCls}
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
            <input
              type="checkbox"
              checked={Boolean(miningCfg.addWorkTag)}
              onChange={(e) =>
                setMiningCfg({ ...miningCfg, addWorkTag: e.target.checked })
              }
              className="accent-[var(--m3-primary)]"
            />
            <span className="font-medium text-[var(--m3-on-surface)]">
              Add work/show title as tag
            </span>
          </label>

          <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5">
            <input
              type="checkbox"
              checked={Boolean(miningCfg.openInAnkiBrowserAfterMine)}
              onChange={(e) =>
                setMiningCfg({
                  ...miningCfg,
                  openInAnkiBrowserAfterMine: e.target.checked,
                })
              }
              className="accent-[var(--m3-primary)]"
            />
            <span className="font-medium text-[var(--m3-on-surface)]">
              Open note in Anki Browser after mining
            </span>
          </label>
        </div>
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
