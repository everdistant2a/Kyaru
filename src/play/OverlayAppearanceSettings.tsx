import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import "../overlay/overlay-text.css";
import type {
  AppServices,
  CardLook,
  OverlayConfig,
  OverlayStateSnapshot,
  PauseStatusSnapshot,
  UpdateOverlayConfigInput,
} from "../services/types";
import { PlayControllerSettings } from "./PlayControllerSettings";

export interface OverlayAppearanceSettingsProps {
  services: AppServices;
  config?: Partial<OverlayConfig> | null;
  pauseStatus?: PauseStatusSnapshot | null;
  disabled?: boolean;
  onOverlayUpdated?: (snapshot: OverlayStateSnapshot) => void;
  onGroupTextRegionsChange?: (groupTextRegions: boolean) => void;
}

interface PreviewWordEntry {
  id: string;
  surface: string;
  headword: string;
  reading: string;
  partOfSpeech: string;
  gloss: string;
}

type PreviewSegment =
  | { kind: "text"; text: string }
  | { kind: "word"; entry: PreviewWordEntry };

const PREVIEW_WORDS: Record<string, PreviewWordEntry> = {
  houkago: {
    id: "houkago",
    surface: "放課後",
    headword: "放課後",
    reading: "ほうかご",
    partOfSpeech: "n-adv, n-t",
    gloss: "after school",
  },
  toshokan: {
    id: "toshokan",
    surface: "図書館",
    headword: "図書館",
    reading: "としょかん",
    partOfSpeech: "n",
    gloss: "library",
  },
  fushigi: {
    id: "fushigi",
    surface: "不思議",
    headword: "不思議",
    reading: "ふしぎ",
    partOfSpeech: "adj-na, n",
    gloss: "mysterious; marvelous; strange",
  },
  monogatari: {
    id: "monogatari",
    surface: "物語",
    headword: "物語",
    reading: "ものがたり",
    partOfSpeech: "n",
    gloss: "tale; story; legend",
  },
  yonda: {
    id: "yonda",
    surface: "読んだ",
    headword: "読む",
    reading: "よむ",
    partOfSpeech: "v5m, vt",
    gloss: "to read; to recite",
  },
  shiori: {
    id: "shiori",
    surface: "栞",
    headword: "栞",
    reading: "しおり",
    partOfSpeech: "n",
    gloss: "bookmark; guidebook",
  },
};

const PRIMARY_LINE_SEGMENTS: PreviewSegment[] = [
  { kind: "word", entry: PREVIEW_WORDS.houkago },
  { kind: "text", text: "に" },
  { kind: "word", entry: PREVIEW_WORDS.toshokan },
  { kind: "text", text: "で" },
  { kind: "word", entry: PREVIEW_WORDS.fushigi },
  { kind: "text", text: "な" },
  { kind: "word", entry: PREVIEW_WORDS.monogatari },
  { kind: "text", text: "を" },
  { kind: "word", entry: PREVIEW_WORDS.yonda },
  { kind: "text", text: "。" },
];

const HIGHLIGHT_PRESETS: Array<{ hex: string; name: string }> = [
  { hex: "#facc15", name: "Amber" },
  { hex: "#38bdf8", name: "Sky" },
  { hex: "#34d399", name: "Emerald" },
  { hex: "#fb7185", name: "Rose" },
  { hex: "#a78bfa", name: "Violet" },
];

const DEFAULT_OCR_LOOK: CardLook = "theme";
const DEFAULT_HIGHLIGHT_COLOR = "#facc15";
const DEFAULT_HIGHLIGHT_OPACITY = 0.32;
const DEFAULT_OUTLINE_WORD = true;
const DEFAULT_DICTIONARY_OPACITY = 0.96;
const DEFAULT_GROUP_REGIONS = false;
const DEFAULT_DEBUG_OVERLAY = false;
const DEFAULT_CARD_OPACITY = 0.88;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

export function OverlayAppearanceSettings({
  services,
  config,
  pauseStatus,
  disabled = false,
  onOverlayUpdated,
  onGroupTextRegionsChange,
}: OverlayAppearanceSettingsProps) {
  const [ocrLook, setOcrLook] = useState<CardLook>(
    config?.ocrLook ?? DEFAULT_OCR_LOOK,
  );
  const [highlightColor, setHighlightColor] = useState<string>(
    config?.highlightColor ?? DEFAULT_HIGHLIGHT_COLOR,
  );
  const [highlightOpacity, setHighlightOpacity] = useState<number>(
    config?.highlightOpacity !== undefined
      ? clamp(config.highlightOpacity, 0, 1)
      : DEFAULT_HIGHLIGHT_OPACITY,
  );
  const [outlineLookedUpWord, setOutlineLookedUpWord] = useState<boolean>(
    config?.outlineLookedUpWord ?? DEFAULT_OUTLINE_WORD,
  );
  const [dictionaryOpacity, setDictionaryOpacity] = useState<number>(
    config?.dictionaryOpacity !== undefined
      ? clamp(config.dictionaryOpacity, 0.1, 1)
      : DEFAULT_DICTIONARY_OPACITY,
  );
  const [groupTextRegions, setGroupTextRegions] = useState<boolean>(
    config?.groupTextRegions ?? DEFAULT_GROUP_REGIONS,
  );
  const [debugOverlay, setDebugOverlay] = useState<boolean>(
    config?.debugOverlay ?? DEFAULT_DEBUG_OVERLAY,
  );
  const [cardOpacity, setCardOpacity] = useState<number>(
    config?.opacity !== undefined
      ? clamp(config.opacity, 0.1, 1)
      : DEFAULT_CARD_OPACITY,
  );
  const [selectedWordId, setSelectedWordId] = useState<string>("toshokan");

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncFromConfig = useCallback((next: Partial<OverlayConfig>) => {
    if (next.ocrLook !== undefined) {
      setOcrLook(next.ocrLook);
    }
    if (next.highlightColor !== undefined && next.highlightColor.trim()) {
      setHighlightColor(next.highlightColor.trim());
    }
    if (next.highlightOpacity !== undefined) {
      setHighlightOpacity(clamp(next.highlightOpacity, 0, 1));
    }
    if (next.outlineLookedUpWord !== undefined) {
      setOutlineLookedUpWord(next.outlineLookedUpWord);
    }
    if (next.dictionaryOpacity !== undefined) {
      setDictionaryOpacity(clamp(next.dictionaryOpacity, 0.1, 1));
    }
    if (next.groupTextRegions !== undefined) {
      setGroupTextRegions(next.groupTextRegions);
    }
    if (next.debugOverlay !== undefined) {
      setDebugOverlay(next.debugOverlay);
    }
    if (next.opacity !== undefined) {
      setCardOpacity(clamp(next.opacity, 0.1, 1));
    }
  }, []);

  useEffect(() => {
    if (!config) return;
    syncFromConfig(config);
  }, [config, syncFromConfig]);

  useEffect(() => {
    if (config !== undefined) return;
    let active = true;
    void services
      .getPlayOverlayState()
      .then((snap) => {
        if (active && mountedRef.current) {
          syncFromConfig(snap.config);
        }
      })
      .catch(() => {});
    const unsub = services.subscribePlayOverlay?.((snap) => {
      if (active && mountedRef.current) {
        syncFromConfig(snap.config);
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [config, services, syncFromConfig]);

  const commitPatch = useCallback(
    (patch: UpdateOverlayConfigInput) => {
      void services
        .updatePlayOverlayConfig(patch)
        .then((snap) => {
          if (!mountedRef.current) return;
          syncFromConfig(snap.config);
          onOverlayUpdated?.(snap);
        })
        .catch(() => {});
    },
    [onOverlayUpdated, services, syncFromConfig],
  );

  const highlightOpacityPct = Math.round(highlightOpacity * 100);
  const dictionaryOpacityPct = Math.round(dictionaryOpacity * 100);
  const isHighlightOff = highlightOpacity <= 0;

  const activeWord = useMemo(
    () => PREVIEW_WORDS[selectedWordId] ?? PREVIEW_WORDS.toshokan,
    [selectedWordId],
  );

  const stageStyle = useMemo(
    () =>
      ({
        position: "relative",
        inset: "auto",
        width: "100%",
        height: "auto",
        pointerEvents: "auto",
        background:
          "linear-gradient(155deg, #2c3e58 0%, #1f2d42 52%, #182232 100%)",
        "--kyaru-highlight-color": highlightColor,
        "--kyaru-highlight-opacity": String(roundTwoDecimals(highlightOpacity)),
        "--kyaru-card-opacity": String(roundTwoDecimals(cardOpacity)),
        "--kyaru-dict-opacity": String(roundTwoDecimals(dictionaryOpacity)),
      }) as CSSProperties,
    [cardOpacity, dictionaryOpacity, highlightColor, highlightOpacity],
  );

  const primaryBoxStyle = useMemo(
    () =>
      ({
        position: "relative",
        left: "auto",
        top: "auto",
        width: "auto",
        height: "auto",
        display: "block",
        whiteSpace: "normal",
        lineHeight: "1.55",
        padding: "6px 10px",
        borderRadius: "8px",
        "--surface-top": "#2c3e58",
        "--surface-bottom": "#182232",
      }) as CSSProperties,
    [],
  );

  const secondaryChipStyle = useMemo(
    () =>
      ({
        position: "relative",
        left: "auto",
        top: "auto",
        width: "auto",
        height: "auto",
        padding: "2px 8px",
        borderRadius: "6px",
        "--surface-top": "#efe8dc",
        "--surface-bottom": "#d8cebd",
      }) as CSSProperties,
    [],
  );

  return (
    <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-[var(--m3-on-surface-variant)]">
          OCR &amp; Lookup Appearance
        </span>
        <span className="text-[10px] text-[var(--m3-on-surface-variant)]">
          Click or hover words
        </span>
      </div>

      {/* Live Kimochi-style Appearance Preview Stage (shared overlay-text.css) */}
      <div
        data-testid="overlay-appearance-preview"
        aria-label="OCR appearance preview"
        className="kyaru-ocr-stage overflow-hidden rounded-xl border border-[var(--border-subtle)] p-2.5 shadow-inner"
        data-ocr-look={ocrLook}
        data-outline-word={outlineLookedUpWord ? "true" : "false"}
        data-highlight-off={isHighlightOff ? "true" : "false"}
        data-debug-overlay={debugOverlay ? "true" : "false"}
        style={stageStyle}
      >
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div
              className="kyaru-ocr-box inline-flex items-center rounded-md px-2 py-0.5 text-[11px]"
              data-orientation="horizontal"
              data-tone="dark"
              style={secondaryChipStyle}
            >
              <span className="kyaru-ocr-text">
                <span>メニュー：</span>
                <span
                  role="button"
                  tabIndex={0}
                  data-preview-word={PREVIEW_WORDS.shiori.id}
                  aria-pressed={selectedWordId === PREVIEW_WORDS.shiori.id}
                  className={
                    selectedWordId === PREVIEW_WORDS.shiori.id
                      ? "kyaru-ocr-match cursor-pointer"
                      : "cursor-pointer"
                  }
                  onClick={() => setSelectedWordId(PREVIEW_WORDS.shiori.id)}
                  onMouseEnter={() => setSelectedWordId(PREVIEW_WORDS.shiori.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedWordId(PREVIEW_WORDS.shiori.id);
                    }
                  }}
                >
                  {PREVIEW_WORDS.shiori.surface}
                </span>
              </span>
            </div>

            {ocrLook === "transparent" && (
              <span className="rounded bg-black/35 px-1.5 py-0.5 text-[10px] text-white/80">
                Game text visible underneath
              </span>
            )}
          </div>

          <div
            className="kyaru-ocr-box rounded-lg px-2.5 py-1.5 text-[13px] leading-relaxed"
            data-orientation="horizontal"
            data-tone="light"
            style={primaryBoxStyle}
          >
            <span className="kyaru-ocr-text">
              {PRIMARY_LINE_SEGMENTS.map((seg, idx) => {
                if (seg.kind === "text") {
                  return <span key={`txt-${idx}`}>{seg.text}</span>;
                }
                const isSelected = selectedWordId === seg.entry.id;
                return (
                  <span
                    key={seg.entry.id}
                    role="button"
                    tabIndex={0}
                    data-preview-word={seg.entry.id}
                    aria-pressed={isSelected}
                    className={
                      isSelected
                        ? "kyaru-ocr-match cursor-pointer"
                        : "cursor-pointer"
                    }
                    onClick={() => setSelectedWordId(seg.entry.id)}
                    onMouseEnter={() => setSelectedWordId(seg.entry.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedWordId(seg.entry.id);
                      }
                    }}
                  >
                    {seg.entry.surface}
                  </span>
                );
              })}
            </span>
          </div>

          {/* Mini Dictionary Card Preview */}
          <div
            data-testid="overlay-preview-dictionary"
            aria-label="Preview dictionary entry"
            className="rounded-lg border border-white/15 bg-[#12161f] px-2.5 py-2 text-[11px] text-[#eef2f8] shadow-md"
            style={{ opacity: roundTwoDecimals(dictionaryOpacity) }}
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span
                  data-testid="overlay-preview-dict-headword"
                  className="text-xs font-bold text-white"
                >
                  {activeWord.headword}
                </span>
                <span
                  data-testid="overlay-preview-dict-reading"
                  className="text-[10px] text-white/75"
                >
                  {activeWord.reading}
                </span>
              </div>
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[9px] text-white/70">
                {activeWord.partOfSpeech}
              </span>
            </div>
            <p
              data-testid="overlay-preview-dict-gloss"
              className="mt-0.5 text-[11px] text-white/90"
            >
              {activeWord.gloss}
            </p>
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="space-y-2">
        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            OCR look
          </span>
          <select
            aria-label="OCR look"
            value={ocrLook}
            disabled={disabled}
            onChange={(e) => {
              const nextLook = e.target.value as CardLook;
              setOcrLook(nextLook);
              commitPatch({ ocrLook: nextLook });
            }}
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          >
            <option value="theme">Same as Kyaru</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
            <option value="blend">Blend</option>
            <option value="transparent">Transparent</option>
          </select>
        </label>

        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="kyaru-overlay-highlight-color"
            className="font-medium text-[var(--m3-on-surface)]"
          >
            Highlight color
          </label>
          <div className="flex items-center gap-1.5">
            <div
              className="flex items-center gap-1"
              role="group"
              aria-label="Highlight color presets"
            >
              {HIGHLIGHT_PRESETS.map((preset) => {
                const active =
                  highlightColor.toLowerCase() === preset.hex.toLowerCase();
                return (
                  <button
                    key={preset.hex}
                    type="button"
                    disabled={disabled}
                    aria-label={`Highlight preset ${preset.name}`}
                    aria-pressed={active}
                    onClick={() => {
                      setHighlightColor(preset.hex);
                      commitPatch({ highlightColor: preset.hex });
                    }}
                    className={`h-4 w-4 rounded-full border transition cursor-pointer disabled:cursor-not-allowed ${
                      active
                        ? "scale-110 border-[var(--m3-on-surface)] ring-1 ring-[var(--m3-primary)]"
                        : "border-white/25 opacity-85 hover:opacity-100"
                    }`}
                    style={{ backgroundColor: preset.hex }}
                  />
                );
              })}
            </div>
            <input
              id="kyaru-overlay-highlight-color"
              type="color"
              aria-label="Highlight color"
              value={highlightColor}
              disabled={disabled}
              onChange={(e) => {
                const nextColor = e.target.value;
                setHighlightColor(nextColor);
                commitPatch({ highlightColor: nextColor });
              }}
              className="h-6 w-7 cursor-pointer rounded border border-[var(--border-subtle)] bg-transparent p-0 disabled:cursor-not-allowed"
            />
          </div>
        </div>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Highlight opacity
          </span>
          <div className="flex w-36 items-center gap-2">
            <input
              type="range"
              aria-label="Highlight opacity"
              min={0}
              max={100}
              step={1}
              value={highlightOpacityPct}
              disabled={disabled}
              onChange={(e) => {
                const next = clamp(Number(e.target.value) / 100, 0, 1);
                setHighlightOpacity(next);
                commitPatch({ highlightOpacity: roundTwoDecimals(next) });
              }}
              className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span
              data-testid="highlight-opacity-label"
              className="w-8 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]"
            >
              {highlightOpacityPct <= 0 ? "Off" : `${highlightOpacityPct}%`}
            </span>
          </div>
        </label>

        <div className="space-y-0.5">
          <label className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--m3-on-surface)]">
              Outline looked-up word
            </span>
            <input
              type="checkbox"
              aria-label="Outline looked-up word"
              checked={outlineLookedUpWord}
              disabled={disabled}
              onChange={(e) => {
                const next = e.target.checked;
                setOutlineLookedUpWord(next);
                commitPatch({ outlineLookedUpWord: next });
              }}
              className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
            />
          </label>
          {ocrLook === "transparent" && (
            <p className="text-[10px] text-[var(--m3-primary)]">
              Frames the matched word over game text in Transparent look.
            </p>
          )}
        </div>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Dictionary opacity
          </span>
          <div className="flex w-36 items-center gap-2">
            <input
              type="range"
              aria-label="Dictionary opacity"
              min={10}
              max={100}
              step={1}
              value={dictionaryOpacityPct}
              disabled={disabled}
              onChange={(e) => {
                const next = clamp(Number(e.target.value) / 100, 0.1, 1);
                setDictionaryOpacity(next);
                commitPatch({ dictionaryOpacity: roundTwoDecimals(next) });
              }}
              className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span
              data-testid="dictionary-opacity-label"
              className="w-8 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]"
            >
              {dictionaryOpacityPct}%
            </span>
          </div>
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Group text regions
          </span>
          <input
            type="checkbox"
            aria-label="Group text regions"
            checked={groupTextRegions}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.checked;
              setGroupTextRegions(next);
              commitPatch({ groupTextRegions: next });
              onGroupTextRegionsChange?.(next);
            }}
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Debug overlay boxes
          </span>
          <input
            type="checkbox"
            aria-label="Debug overlay boxes"
            checked={debugOverlay}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.checked;
              setDebugOverlay(next);
              commitPatch({ debugOverlay: next });
            }}
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>
      </div>

      <PlayControllerSettings
        services={services}
        config={config}
        pauseStatus={pauseStatus}
        disabled={disabled}
        onOverlayUpdated={onOverlayUpdated}
      />
    </div>
  );
}
