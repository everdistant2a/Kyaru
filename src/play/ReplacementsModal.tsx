import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  ListFilter,
  Loader2,
  Plus,
  Save,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import type { AppServices, TextReplacementRule } from "../services/types";

export interface ReplacementsModalProps {
  open: boolean;
  services: AppServices;
  onClose: () => void;
  initialRules?: TextReplacementRule[] | null;
  onSaveOverride?: (rules: TextReplacementRule[]) => Promise<void> | void;
}

export type PipelineStepKind =
  | "string_replacement"
  | "remove_repeated_chars"
  | "remove_repeated_lines"
  | "remove_control_chars"
  | "target_language_filter"
  | "remove_non_shift_jis"
  | "remove_newlines"
  | "remove_numbers"
  | "remove_english_letters"
  | "remove_curly_braces"
  | "remove_angle_brackets"
  | "extract_jp_brackets"
  | "limit_lines"
  | "unicode_nfkc";

interface PipelineStepDef {
  kind: PipelineStepKind;
  builtin: string | null;
  name: string;
  hint: string;
}

interface PipelineStepState {
  kind: PipelineStepKind;
  builtin: string | null;
  ruleId: string;
  enabled: boolean;
  param: string;
}

const PIPELINE_STEPS: readonly PipelineStepDef[] = [
  {
    kind: "string_replacement",
    builtin: null,
    name: "String Replacement",
    hint: "Custom plain & regex rules",
  },
  {
    kind: "remove_repeated_chars",
    builtin: "remove_repeated_chars",
    name: "Remove Repeated Characters",
    hint: "AAABBBBCCCC → ABC",
  },
  {
    kind: "remove_repeated_lines",
    builtin: "remove_repeated_lines",
    name: "Remove Repeated Lines",
    hint: "ABCDABCDABCD → ABCD",
  },
  {
    kind: "remove_control_chars",
    builtin: "remove_control_chars",
    name: "Remove Control Characters",
    hint: "Strip ASCII control chars",
  },
  {
    kind: "target_language_filter",
    builtin: "target_language_filter",
    name: "Target Language Filter",
    hint: "Keep Japanese blocks",
  },
  {
    kind: "remove_non_shift_jis",
    builtin: "remove_non_shift_jis",
    name: "Remove Non-Shift-JIS Characters",
    hint: "Shift-JIS charset only",
  },
  {
    kind: "remove_newlines",
    builtin: "remove_newlines",
    name: "Remove Newlines",
    hint: "Join without spaces",
  },
  {
    kind: "remove_numbers",
    builtin: "remove_numbers",
    name: "Remove Numbers",
    hint: "Strip 0-9",
  },
  {
    kind: "remove_english_letters",
    builtin: "remove_english_letters",
    name: "Remove English Letters",
    hint: "Strip a-z, A-Z",
  },
  {
    kind: "remove_curly_braces",
    builtin: "remove_curly_braces",
    name: "Remove Curly Braces / Script Tags",
    hint: "{tag}...{/tag}",
  },
  {
    kind: "remove_angle_brackets",
    builtin: "remove_angle_brackets",
    name: "Remove Angle Brackets / HTML",
    hint: "<br>, <ruby>...",
  },
  {
    kind: "extract_jp_brackets",
    builtin: "extract_jp_brackets",
    name: "Extract 「」 Bracketed Text",
    hint: "Keep 「...」 only",
  },
  {
    kind: "limit_lines",
    builtin: "limit_lines",
    name: "Extract/Limit Lines",
    hint: "Max lines",
  },
  {
    kind: "unicode_nfkc",
    builtin: "unicode_nfkc",
    name: "Unicode Normalization",
    hint: "NFKC",
  },
] as const;

const STEP_DEF_BY_KIND = new Map<PipelineStepKind, PipelineStepDef>(
  PIPELINE_STEPS.map((def) => [def.kind, def]),
);

const BUILTIN_TO_KIND = new Map<string, PipelineStepKind>(
  PIPELINE_STEPS.filter((d) => d.builtin !== null).map((d) => [
    d.builtin as string,
    d.kind,
  ]),
);

function createRuleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeMaxLines(raw: string): string {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return "1";
  }
  return String(parsed);
}

function buildDefaultSteps(): PipelineStepState[] {
  return PIPELINE_STEPS.map((def) => ({
    kind: def.kind,
    builtin: def.builtin,
    ruleId: def.builtin ? `builtin-${def.builtin}` : "string_replacement",
    enabled: false,
    param: def.kind === "limit_lines" ? "1" : "",
  }));
}

function hydratePipeline(loaded: TextReplacementRule[]): {
  steps: PipelineStepState[];
  customRules: TextReplacementRule[];
} {
  if (!loaded || loaded.length === 0) {
    return {
      steps: buildDefaultSteps(),
      customRules: [],
    };
  }

  const customRules: TextReplacementRule[] = [];
  const seenKinds: PipelineStepKind[] = [];
  const builtinState = new Map<
    PipelineStepKind,
    { ruleId: string; enabled: boolean; param: string }
  >();

  for (const rule of loaded) {
    const builtinKey = rule.builtin ?? null;
    if (!builtinKey) {
      customRules.push({ ...rule, builtin: null });
      if (!seenKinds.includes("string_replacement")) {
        seenKinds.push("string_replacement");
      }
      continue;
    }

    const kind = BUILTIN_TO_KIND.get(builtinKey);
    if (!kind) continue;
    if (!seenKinds.includes(kind)) {
      seenKinds.push(kind);
    }
    if (!builtinState.has(kind)) {
      builtinState.set(kind, {
        ruleId: rule.id || `builtin-${builtinKey}`,
        enabled: rule.enabled,
        param:
          kind === "limit_lines"
            ? sanitizeMaxLines(rule.replacement || "1")
            : "",
      });
    }
  }

  const orderedKinds: PipelineStepKind[] = [...seenKinds];
  if (!orderedKinds.includes("string_replacement")) {
    orderedKinds.unshift("string_replacement");
  }
  for (const def of PIPELINE_STEPS) {
    if (!orderedKinds.includes(def.kind)) {
      orderedKinds.push(def.kind);
    }
  }

  const steps: PipelineStepState[] = orderedKinds.map((kind) => {
    const def = STEP_DEF_BY_KIND.get(kind)!;
    if (kind === "string_replacement") {
      return {
        kind,
        builtin: null,
        ruleId: "string_replacement",
        enabled: customRules.some((r) => r.enabled),
        param: "",
      };
    }
    const found = builtinState.get(kind);
    return {
      kind,
      builtin: def.builtin,
      ruleId: found?.ruleId ?? `builtin-${def.builtin}`,
      enabled: found?.enabled ?? false,
      param:
        kind === "limit_lines"
          ? found?.param ?? "1"
          : "",
    };
  });

  return { steps, customRules };
}

function serializePipeline(
  steps: PipelineStepState[],
  customRules: TextReplacementRule[],
): TextReplacementRule[] {
  const out: TextReplacementRule[] = [];
  for (const step of steps) {
    if (step.kind === "string_replacement") {
      for (const rule of customRules) {
        out.push({
          ...rule,
          builtin: null,
        });
      }
      continue;
    }
    out.push({
      id: step.ruleId || `builtin-${step.builtin}`,
      pattern: "",
      replacement:
        step.kind === "limit_lines" ? sanitizeMaxLines(step.param) : "",
      isRegex: false,
      enabled: step.enabled,
      builtin: step.builtin,
    });
  }
  return out;
}

function validateRegexPattern(pattern: string): string | null {
  if (!pattern) return null;
  try {
    new RegExp(pattern, "g");
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "Invalid regular expression";
  }
}

function isJapaneseCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xff65 && cp <= 0xff9f)
  );
}

function isShiftJisCodePoint(cp: number): boolean {
  return (
    cp === 0x0a ||
    cp === 0x09 ||
    (cp >= 0x0020 && cp <= 0x007e) ||
    (cp >= 0x00a2 && cp <= 0x00f7) ||
    (cp >= 0x2010 && cp <= 0x266f) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xff61 && cp <= 0xff9f)
  );
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

function undoRepeatedCharsAuto(input: string): string {
  if (!input) return input;
  const chars = Array.from(input);
  if (chars.length < 4) return input;

  const detectN = (n: number): boolean => {
    if (chars.length % n !== 0 || chars.length < n * 2) return false;
    for (let i = 0; i < chars.length; i += n) {
      const first = chars[i];
      for (let j = 1; j < n; j += 1) {
        if (chars[i + j] !== first) return false;
      }
    }
    return true;
  };

  let factor = 0;
  if (detectN(4)) factor = 4;
  else if (detectN(3)) factor = 3;
  else if (detectN(2)) factor = 2;
  else return input;

  let out = "";
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    let run = 1;
    while (i + run < chars.length && chars[i + run] === ch) {
      run += 1;
    }
    const emit = Math.max(1, Math.floor(run / factor));
    out += ch.repeat(emit);
    i += run;
  }
  return out;
}

function collapseRepeatedSubstringLine(line: string): string {
  const chars = Array.from(line);
  const n = chars.length;
  if (n < 4) return line;
  for (let unitLen = 1; unitLen <= Math.floor(n / 2); unitLen += 1) {
    if (n % unitLen !== 0) continue;
    let allMatch = true;
    for (let i = unitLen; i < n; i += 1) {
      if (chars[i] !== chars[i % unitLen]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return chars.slice(0, unitLen).join("");
    }
  }
  return line;
}

function applyBuiltinProcessor(
  input: string,
  kind: string,
  param: string,
): string {
  switch (kind) {
    case "remove_repeated_chars": {
      const undone = undoRepeatedCharsAuto(input);
      if (undone !== input) return undone;
      let out = "";
      let prev: string | null = null;
      for (const ch of Array.from(input)) {
        if (ch !== prev) {
          out += ch;
          prev = ch;
        }
      }
      return out;
    }
    case "remove_repeated_lines": {
      const seen: string[] = [];
      for (const raw of input.split(/\r?\n/)) {
        const collapsed = collapseRepeatedSubstringLine(raw.trim());
        if (collapsed.length > 0 && !seen.includes(collapsed)) {
          seen.push(collapsed);
        }
      }
      return seen.join("\n");
    }
    case "remove_control_chars": {
      let out = "";
      for (const ch of Array.from(input)) {
        const cp = ch.codePointAt(0) ?? 0;
        if (!isControlCodePoint(cp) || ch === "\n" || ch === "\t") {
          out += ch;
        }
      }
      return out;
    }
    case "target_language_filter": {
      return input
        .split(/\r?\n/)
        .filter((line) =>
          Array.from(line).some((ch) =>
            isJapaneseCodePoint(ch.codePointAt(0) ?? 0),
          ),
        )
        .join("\n");
    }
    case "remove_non_shift_jis": {
      let out = "";
      for (const ch of Array.from(input)) {
        const cp = ch.codePointAt(0) ?? 0;
        if (isShiftJisCodePoint(cp)) {
          out += ch;
        }
      }
      return out;
    }
    case "remove_newlines":
      return input.replace(/[\r\n]/g, "");
    case "remove_numbers":
      return input.replace(/[0-9\uFF10-\uFF19]/g, "");
    case "remove_english_letters":
      return input.replace(/[a-zA-Z]/g, "");
    case "remove_curly_braces":
      return input.replace(/\{[^}]*\}/g, "");
    case "remove_angle_brackets":
      return input.replace(/<[^>]*>/g, "");
    case "extract_jp_brackets": {
      const matches: string[] = [];
      let rest = input;
      while (true) {
        const start = rest.indexOf("「");
        if (start === -1) break;
        const after = rest.slice(start + 1);
        const end = after.indexOf("」");
        if (end === -1) break;
        const inner = after.slice(0, end).trim();
        if (inner.length > 0) {
          matches.push(inner);
        }
        rest = after.slice(end + 1);
      }
      return matches.length === 0 ? input : matches.join("\n");
    }
    case "limit_lines": {
      const maxLines = Math.max(
        1,
        Number.parseInt(param.trim(), 10) || 1,
      );
      return input
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(0, maxLines)
        .join("\n");
    }
    case "unicode_nfkc":
      return input.normalize("NFKC");
    default:
      return input;
  }
}

function cleanHookText(raw: string): string {
  let out = "";
  let prevSpace = false;
  for (const ch of Array.from(raw)) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\r" || cp === 0xfeff || cp === 0) {
      continue;
    }
    if (isControlCodePoint(cp) && ch !== "\n" && ch !== "\t") {
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (!prevSpace) {
        out += " ";
        prevSpace = true;
      }
      continue;
    }
    prevSpace = false;
    out += ch;
  }
  const trimmed = out.trim();
  const chars = Array.from(trimmed);
  return chars.length > 2000 ? chars.slice(0, 2000).join("") : trimmed;
}

function applyPipelinePreview(
  input: string,
  rules: TextReplacementRule[],
): { output: string; errors: Record<string, string> } {
  let current = input;
  const errors: Record<string, string> = {};

  for (const rule of rules) {
    if (rule.isRegex && rule.pattern) {
      const regexErr = validateRegexPattern(rule.pattern);
      if (regexErr) {
        errors[rule.id] = regexErr;
        continue;
      }
    }
    if (!rule.enabled) continue;
    if (rule.builtin) {
      current = applyBuiltinProcessor(
        current,
        rule.builtin,
        rule.replacement ?? "",
      );
      continue;
    }
    if (!rule.pattern) continue;

    if (rule.isRegex) {
      try {
        const re = new RegExp(rule.pattern, "g");
        current = current.replace(re, rule.replacement);
      } catch (err) {
        errors[rule.id] =
          err instanceof Error ? err.message : "Invalid regular expression";
      }
    } else {
      current = current.split(rule.pattern).join(rule.replacement);
    }
  }

  return { output: cleanHookText(current), errors };
}

export function ReplacementsModal({
  open,
  services,
  onClose,
  initialRules,
  onSaveOverride,
}: ReplacementsModalProps) {
  const [steps, setSteps] = useState<PipelineStepState[]>(buildDefaultSteps);
  const [customRules, setCustomRules] = useState<TextReplacementRule[]>([]);
  const [stringRulesExpanded, setStringRulesExpanded] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testInput, setTestInput] = useState(
    "「テスト……\n　<ruby>セリフ</ruby>（仮）」",
  );
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadRules = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loaded =
        initialRules !== undefined && initialRules !== null
          ? initialRules
          : await services.getPlayTextReplacements();
      if (!mountedRef.current) return;
      const hydrated = hydratePipeline(loaded);
      setSteps(hydrated.steps);
      setCustomRules(hydrated.customRules);
      setStringRulesExpanded(false);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [initialRules, services]);

  useEffect(() => {
    if (!open) return;
    void loadRules();
  }, [open, loadRules]);

  useEffect(() => {
    if (!open || saving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, onClose]);

  const serializedRules = useMemo(
    () => serializePipeline(steps, customRules),
    [steps, customRules],
  );

  const previewResult = useMemo(
    () => applyPipelinePreview(testInput, serializedRules),
    [serializedRules, testInput],
  );

  const enabledCount = useMemo(
    () => steps.filter((step) => step.enabled).length,
    [steps],
  );

  if (!open) return null;

  const handleToggleStep = (kind: PipelineStepKind, enabled: boolean) => {
    setSteps((prev) =>
      prev.map((step) =>
        step.kind === kind ? { ...step, enabled } : step,
      ),
    );
    if (kind === "string_replacement") {
      setCustomRules((prev) =>
        prev.map((rule) => ({ ...rule, enabled })),
      );
    }
  };

  const handleUpdateLimitLines = (param: string) => {
    setSteps((prev) =>
      prev.map((step) =>
        step.kind === "limit_lines" ? { ...step, param } : step,
      ),
    );
  };

  const handleMoveStep = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= steps.length ||
      toIndex >= steps.length
    ) {
      return;
    }
    setSteps((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(fromIndex, 1);
      copy.splice(toIndex, 0, item);
      return copy;
    });
  };

  const handleAddCustomRule = () => {
    setCustomRules((prev) => [
      ...prev,
      {
        id: createRuleId(),
        pattern: "",
        replacement: "",
        isRegex: false,
        enabled: true,
        builtin: null,
      },
    ]);
    setSteps((prev) =>
      prev.map((step) =>
        step.kind === "string_replacement"
          ? { ...step, enabled: true }
          : step,
      ),
    );
  };

  const handleUpdateCustomRule = (
    id: string,
    patch: Partial<TextReplacementRule>,
  ) => {
    setCustomRules((prev) => {
      const next = prev.map((rule) =>
        rule.id === id ? { ...rule, ...patch, builtin: null } : rule,
      );
      const anyEnabled = next.some((r) => r.enabled);
      setSteps((prevSteps) =>
        prevSteps.map((step) =>
          step.kind === "string_replacement"
            ? { ...step, enabled: anyEnabled }
            : step,
        ),
      );
      return next;
    });
  };

  const handleDeleteCustomRule = (id: string) => {
    setCustomRules((prev) => {
      const next = prev.filter((rule) => rule.id !== id);
      const anyEnabled = next.some((r) => r.enabled);
      setSteps((prevSteps) =>
        prevSteps.map((step) =>
          step.kind === "string_replacement"
            ? { ...step, enabled: anyEnabled }
            : step,
        ),
      );
      return next;
    });
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (onSaveOverride) {
        await onSaveOverride(serializedRules);
      } else {
        const saved = await services.savePlayTextReplacements(serializedRules);
        if (!mountedRef.current) return;
        const hydrated = hydratePipeline(saved);
        setSteps(hydrated.steps);
        setCustomRules(hydrated.customRules);
      }
      if (!mountedRef.current) return;
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="replacements-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <ListFilter className="h-4 w-4" />
            </div>
            <h2
              id="replacements-modal-title"
              className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
            >
              Processing Pipeline
            </h2>
            <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[var(--m3-on-surface-variant)]">
              {enabledCount} of 14 enabled
            </span>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close processing pipeline modal"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Ordered 14-Step Pipeline List */}
        <div className="flex-1 space-y-2 overflow-y-auto px-5 py-3.5 text-xs">
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
            >
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[var(--m3-on-surface-variant)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading pipeline…</span>
            </div>
          ) : (
            <div className="space-y-1">
              {steps.map((step, index) => {
                const def = STEP_DEF_BY_KIND.get(step.kind)!;
                const checkboxId = `pipeline-step-${step.kind}`;
                const indexLabel = String(index + 1).padStart(2, "0");
                const isStringReplacement = step.kind === "string_replacement";
                const isLimitLines = step.kind === "limit_lines";

                return (
                  <div
                    key={step.kind}
                    data-pipeline-step={step.kind}
                    className="space-y-1.5"
                  >
                    <div
                      draggable={!saving}
                      onDragStart={() => setDragIndex(index)}
                      onDragOver={(e) => {
                        e.preventDefault();
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragIndex !== null) {
                          handleMoveStep(dragIndex, index);
                          setDragIndex(null);
                        }
                      }}
                      onDragEnd={() => setDragIndex(null)}
                      className={`flex items-center gap-2 rounded-xl border px-2.5 py-1.5 transition ${
                        dragIndex === index
                          ? "border-[var(--m3-primary)] bg-[var(--m3-primary-container)]/35 opacity-75"
                          : step.enabled
                            ? "border-[var(--border-subtle)] bg-[var(--m3-surface-low)]"
                            : "border-[var(--border-subtle)]/70 bg-[var(--m3-surface-low)]/55"
                      }`}
                    >
                      <GripVertical
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--m3-on-surface-variant)]/55"
                      />

                      <span className="w-5 shrink-0 font-mono text-[11px] font-medium tabular-nums text-[var(--m3-on-surface-variant)]">
                        {indexLabel}
                      </span>

                      <input
                        id={checkboxId}
                        type="checkbox"
                        checked={step.enabled}
                        onChange={(e) =>
                          handleToggleStep(step.kind, e.target.checked)
                        }
                        className="h-3.5 w-3.5 shrink-0 accent-[var(--m3-primary)] cursor-pointer"
                      />

                      <div className="flex min-w-0 flex-1 items-baseline gap-2">
                        <label
                          htmlFor={checkboxId}
                          className={`truncate text-xs font-medium cursor-pointer ${
                            step.enabled
                              ? "text-[var(--m3-on-surface)]"
                              : "text-[var(--m3-on-surface-variant)]"
                          }`}
                        >
                          {def.name}
                        </label>
                        <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]/75">
                          {isStringReplacement && customRules.length > 0
                            ? `${customRules.length} rule${customRules.length === 1 ? "" : "s"}`
                            : def.hint}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {isLimitLines && (
                          <input
                            type="number"
                            min={1}
                            max={99}
                            aria-label="Max lines"
                            value={step.param}
                            onChange={(e) =>
                              handleUpdateLimitLines(e.target.value)
                            }
                            onBlur={() =>
                              handleUpdateLimitLines(
                                sanitizeMaxLines(step.param),
                              )
                            }
                            className="h-6.5 w-14 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 text-center font-mono text-[11px] tabular-nums text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                          />
                        )}

                        {isStringReplacement && (
                          <button
                            type="button"
                            aria-label="Configure String Replacement rules"
                            aria-expanded={stringRulesExpanded}
                            onClick={() =>
                              setStringRulesExpanded((prev) => !prev)
                            }
                            className={`rounded-lg p-1 transition cursor-pointer ${
                              stringRulesExpanded
                                ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                                : "text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)]"
                            }`}
                          >
                            <Settings className="h-3.5 w-3.5" />
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={index === 0}
                          onClick={() => handleMoveStep(index, index - 1)}
                          aria-label={`Move ${def.name} up`}
                          className="rounded-lg p-1 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-30 cursor-pointer disabled:cursor-default"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={index === steps.length - 1}
                          onClick={() => handleMoveStep(index, index + 1)}
                          aria-label={`Move ${def.name} down`}
                          className="rounded-lg p-1 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-30 cursor-pointer disabled:cursor-default"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Expanded String Replacement Rules Editor */}
                    {isStringReplacement && stringRulesExpanded && (
                      <div
                        data-string-replacement-editor="true"
                        className="ml-6 space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-[var(--m3-on-surface)]">
                            Custom String Replacement Rules ({customRules.length})
                          </span>
                          <button
                            type="button"
                            onClick={handleAddCustomRule}
                            className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--m3-primary-container)] px-2.5 text-[11px] font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 cursor-pointer"
                          >
                            <Plus className="h-3 w-3" />
                            <span>Add Rule</span>
                          </button>
                        </div>

                        {customRules.length === 0 ? (
                          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-3 text-center text-[11px] text-[var(--m3-on-surface-variant)]">
                            No custom rules yet. Click{" "}
                            <span className="font-semibold">Add Rule</span> to
                            match plain text or regex patterns.
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {customRules.map((rule, ruleIdx) => {
                              const regexErr = previewResult.errors[rule.id];
                              return (
                                <div
                                  key={rule.id}
                                  data-replacement-rule-id={rule.id}
                                  className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-2.5"
                                >
                                  <div className="grid gap-2 sm:grid-cols-2">
                                    <label className="block space-y-0.5">
                                      <span className="text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                                        Pattern
                                      </span>
                                      <input
                                        type="text"
                                        value={rule.pattern}
                                        onChange={(e) =>
                                          handleUpdateCustomRule(rule.id, {
                                            pattern: e.target.value,
                                          })
                                        }
                                        placeholder={
                                          rule.isRegex
                                            ? "\\n|\\s+"
                                            : "Pattern to match"
                                        }
                                        className="h-7.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 font-mono text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                                      />
                                    </label>

                                    <label className="block space-y-0.5">
                                      <span className="text-[10px] font-medium text-[var(--m3-on-surface-variant)]">
                                        Replacement
                                      </span>
                                      <input
                                        type="text"
                                        value={rule.replacement}
                                        onChange={(e) =>
                                          handleUpdateCustomRule(rule.id, {
                                            replacement: e.target.value,
                                          })
                                        }
                                        placeholder="Replacement text"
                                        className="h-7.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 font-mono text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                                      />
                                    </label>
                                  </div>

                                  {regexErr && (
                                    <p className="text-[11px] text-rose-300">
                                      Invalid regex: {regexErr}
                                    </p>
                                  )}

                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-3">
                                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
                                        <input
                                          type="checkbox"
                                          checked={rule.enabled}
                                          onChange={(e) =>
                                            handleUpdateCustomRule(rule.id, {
                                              enabled: e.target.checked,
                                            })
                                          }
                                          className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                                        />
                                        <span>Enabled</span>
                                      </label>

                                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
                                        <input
                                          type="checkbox"
                                          checked={rule.isRegex}
                                          onChange={(e) =>
                                            handleUpdateCustomRule(rule.id, {
                                              isRegex: e.target.checked,
                                            })
                                          }
                                          className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                                        />
                                        <span>Regex</span>
                                      </label>
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleDeleteCustomRule(rule.id)
                                      }
                                      aria-label={`Delete rule ${ruleIdx + 1}`}
                                      className="inline-flex h-6.5 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500/15 cursor-pointer"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                      <span>Delete</span>
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Compact Live Test Preview */}
        <div className="border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-3 text-xs">
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                Test input
              </span>
              <textarea
                rows={2}
                value={testInput}
                onChange={(e) => setTestInput(e.target.value)}
                aria-label="Test input"
                className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
              />
            </label>
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                Output
              </span>
              <div
                data-replacement-test-output="true"
                className="min-h-[50px] whitespace-pre-wrap break-all rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--m3-on-surface)]"
              >
                {previewResult.output || (
                  <span className="italic text-[var(--m3-on-surface-variant)]">
                    (empty)
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-8.5 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleSave()}
            className="inline-flex h-8.5 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            <span>Save</span>
          </button>
        </div>
      </div>
    </div>
  );
}
