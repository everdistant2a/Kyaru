import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Loader2,
  Plus,
  Replace,
  Save,
  Trash2,
  X,
} from "lucide-react";
import type { AppServices, TextReplacementRule } from "../services/types";

export interface ReplacementsModalProps {
  open: boolean;
  services: AppServices;
  onClose: () => void;
}

function createRuleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

function applyReplacementRules(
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
    if (!rule.enabled || !rule.pattern) continue;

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

  return { output: current, errors };
}

export function ReplacementsModal({
  open,
  services,
  onClose,
}: ReplacementsModalProps) {
  const [rules, setRules] = useState<TextReplacementRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testInput, setTestInput] = useState(
    "「テスト……\\n　セリフ（仮）」",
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
      const loaded = await services.getPlayTextReplacements();
      if (mountedRef.current) {
        setRules(loaded.map((r) => ({ ...r })));
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [services]);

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

  const previewResult = useMemo(
    () => applyReplacementRules(testInput, rules),
    [rules, testInput],
  );

  if (!open) return null;

  const handleAddRule = () => {
    setRules((prev) => [
      ...prev,
      {
        id: createRuleId(),
        pattern: "",
        replacement: "",
        isRegex: false,
        enabled: true,
      },
    ]);
  };

  const handleUpdateRule = (
    id: string,
    patch: Partial<TextReplacementRule>,
  ) => {
    setRules((prev) =>
      prev.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    );
  };

  const handleDeleteRule = (id: string) => {
    setRules((prev) => prev.filter((rule) => rule.id !== id));
  };

  const handleMoveRule = (index: number, delta: -1 | 1) => {
    setRules((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await services.savePlayTextReplacements(rules);
      if (!mountedRef.current) return;
      setRules(saved.map((r) => ({ ...r })));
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
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Replace className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="replacements-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                Text Replacements
              </h2>
              <p className="text-xs text-[var(--m3-on-surface-variant)]">
                Ordered plain-text and regex cleanup rules applied to incoming
                hooked lines.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close text replacements modal"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
            >
              {error}
            </div>
          )}

          {/* Rules List */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--m3-on-surface)]">
                Replacement Rules ({rules.length})
              </span>
              <button
                type="button"
                disabled={loading || saving}
                onClick={handleAddRule}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary-container)] px-3 text-xs font-semibold text-[var(--m3-on-primary-container)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Rule</span>
              </button>
            </div>

            {loading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-[var(--m3-on-surface-variant)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Loading replacement rules…</span>
              </div>
            ) : rules.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-[var(--m3-on-surface-variant)]">
                No replacement rules yet. Click <span className="font-semibold">Add Rule</span>{" "}
                to strip control tokens, line breaks, or noise characters.
              </div>
            ) : (
              <div className="space-y-2">
                {rules.map((rule, index) => {
                  const regexErr = previewResult.errors[rule.id];
                  return (
                    <div
                      key={rule.id}
                      data-replacement-rule-id={rule.id}
                      className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3"
                    >
                      <div className="grid gap-2 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                            Pattern
                          </span>
                          <input
                            type="text"
                            value={rule.pattern}
                            onChange={(e) =>
                              handleUpdateRule(rule.id, {
                                pattern: e.target.value,
                              })
                            }
                            placeholder={
                              rule.isRegex ? "\\\\n|\\s+" : "Pattern to match"
                            }
                            className="h-8.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                          />
                        </label>

                        <label className="block space-y-1">
                          <span className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                            Replacement
                          </span>
                          <input
                            type="text"
                            value={rule.replacement}
                            onChange={(e) =>
                              handleUpdateRule(rule.id, {
                                replacement: e.target.value,
                              })
                            }
                            placeholder="Replacement text (leave empty to strip)"
                            className="h-8.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 font-mono text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                          />
                        </label>
                      </div>

                      {regexErr && (
                        <p className="text-[11px] text-rose-300">
                          Invalid regex: {regexErr}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
                            <input
                              type="checkbox"
                              checked={rule.enabled}
                              onChange={(e) =>
                                handleUpdateRule(rule.id, {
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
                                handleUpdateRule(rule.id, {
                                  isRegex: e.target.checked,
                                })
                              }
                              className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
                            />
                            <span>Regex</span>
                          </label>
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={index === 0}
                            onClick={() => handleMoveRule(index, -1)}
                            aria-label={`Move rule ${index + 1} up`}
                            className="rounded-full p-1 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-35 cursor-pointer"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={index === rules.length - 1}
                            onClick={() => handleMoveRule(index, 1)}
                            aria-label={`Move rule ${index + 1} down`}
                            className="rounded-full p-1 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-35 cursor-pointer"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteRule(rule.id)}
                            aria-label={`Delete rule ${index + 1}`}
                            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500/15 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Live Test Preview */}
          <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-3.5">
            <span className="block font-semibold text-[var(--m3-on-surface)]">
              Live Test Preview
            </span>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--m3-on-surface-variant)]">
                  Test Input
                </span>
                <input
                  type="text"
                  value={testInput}
                  onChange={(e) => setTestInput(e.target.value)}
                  aria-label="Replacement test input"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 text-xs text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
              </label>
              <div className="space-y-1">
                <span className="block text-[11px] text-[var(--m3-on-surface-variant)]">
                  Transformed Output
                </span>
                <div
                  data-replacement-test-output="true"
                  className="flex min-h-9 items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--m3-on-surface)] break-all"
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
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleSave()}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            <span>Save Rules</span>
          </button>
        </div>
      </div>
    </div>
  );
}
