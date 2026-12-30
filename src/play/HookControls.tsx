import { useMemo, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Loader2,
  Replace,
  Sparkles,
  Square,
} from "lucide-react";
import type {
  HookEngineKind,
  HookTargetInfo,
  PlayHookThread,
  PlaySessionSnapshot,
} from "../services/types";

export interface HookControlsProps {
  session: PlaySessionSnapshot;
  selectedTarget: HookTargetInfo | null;
  busy?: boolean;
  showAllThreads: boolean;
  onToggleShowAllThreads: (showAll: boolean) => void;
  onSelectThread: (threadKey: string | null) => void;
  onSwitchEngine: (engine: HookEngineKind) => void;
  onStopHook: () => void;
  onOpenCustomProcess: () => void;
  onOpenReplacements: () => void;
  onAutoPickThread?: () => void;
}

type StatusTone = "green" | "blue" | "neutral";

function getStatusInfo(
  session: PlaySessionSnapshot,
  selectedThread: PlayHookThread | null,
): { tone: StatusTone; label: string } {
  const active =
    session.phase === "attached" || session.phase === "starting";

  if (!active) {
    return { tone: "neutral", label: "Idle" };
  }

  if (session.selectedBy === "agent" || session.engine === "agent") {
    const title = session.matchedAgent?.title;
    return {
      tone: "green",
      label: title ? `Agent: ${title}` : "Agent",
    };
  }

  if (session.selectedBy === "auto" || session.selectedThreadKey === null) {
    return { tone: "blue", label: "Automatic" };
  }

  return {
    tone: "neutral",
    label: selectedThread?.name ?? "Manual",
  };
}

export function HookControls({
  session,
  selectedTarget,
  busy = false,
  showAllThreads,
  onToggleShowAllThreads,
  onSelectThread,
  onSwitchEngine,
  onStopHook,
  onOpenCustomProcess,
  onOpenReplacements,
  onAutoPickThread,
}: HookControlsProps) {
  const [threadsExpanded, setThreadsExpanded] = useState(false);

  const isSessionActive =
    session.phase === "attached" || session.phase === "starting";

  const hasNonNoiseThreads = useMemo(
    () => session.threads.some((t) => !t.likelyNoise),
    [session.threads],
  );

  const visibleThreads = useMemo(() => {
    if (showAllThreads || !hasNonNoiseThreads) {
      return session.threads;
    }
    return session.threads.filter(
      (t) => !t.likelyNoise || t.key === session.selectedThreadKey,
    );
  }, [
    hasNonNoiseThreads,
    session.selectedThreadKey,
    session.threads,
    showAllThreads,
  ]);

  const hiddenNoiseCount = useMemo(() => {
    if (!hasNonNoiseThreads) return 0;
    return session.threads.filter(
      (t) => t.likelyNoise && t.key !== session.selectedThreadKey,
    ).length;
  }, [hasNonNoiseThreads, session.selectedThreadKey, session.threads]);

  const selectedThread = useMemo(
    () =>
      session.threads.find((t) => t.key === session.selectedThreadKey) ?? null,
    [session.selectedThreadKey, session.threads],
  );

  const statusInfo = getStatusInfo(session, selectedThread);

  const canSwitchAgentLuna = Boolean(
    isSessionActive &&
      selectedTarget?.hookable &&
      (selectedTarget?.agent || session.matchedAgent),
  );

  const isAutoSelected =
    session.selectedThreadKey === null || session.selectedBy === "auto";

  const dotClass =
    statusInfo.tone === "green"
      ? "bg-emerald-400"
      : statusInfo.tone === "blue"
        ? "bg-sky-400"
        : "bg-[var(--m3-on-surface-variant)]";

  const pillClass =
    statusInfo.tone === "green"
      ? "bg-emerald-500/15 text-emerald-300"
      : statusInfo.tone === "blue"
        ? "bg-sky-500/15 text-sky-300"
        : "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]";

  return (
    <div
      aria-label="Texthooker Controls"
      className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3 text-xs"
    >
      {/* Compact Single-Row Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {/* Status Indicator */}
          <span
            data-hook-status-tone={statusInfo.tone}
            className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold ${pillClass}`}
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="truncate max-w-[200px]">{statusInfo.label}</span>
          </span>

          {/* Expandable Thread Selector Trigger */}
          <button
            type="button"
            aria-expanded={threadsExpanded}
            aria-label="Select hook thread"
            onClick={() => setThreadsExpanded((v) => !v)}
            className="inline-flex h-8 max-w-[260px] items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <span className="truncate">
              {session.selectedThreadKey === null
                ? "Thread: Automatic"
                : `Thread: ${selectedThread?.name ?? session.selectedThreadKey}`}
            </span>
            <span className="rounded-full bg-[var(--m3-surface-high)] px-1.5 py-0.25 text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]">
              {visibleThreads.length}
            </span>
            {threadsExpanded ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
            )}
          </button>

          {/* Show All (Noise) Toggle */}
          <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]">
            <input
              type="checkbox"
              checked={showAllThreads}
              onChange={(e) => onToggleShowAllThreads(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span>Show all</span>
            {hiddenNoiseCount > 0 && !showAllThreads && (
              <span className="text-[10px] opacity-75">
                (+{hiddenNoiseCount})
              </span>
            )}
          </label>
        </div>

        {/* Right Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          {canSwitchAgentLuna && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                onSwitchEngine(session.engine === "agent" ? "luna" : "agent")
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <span>
                {session.engine === "agent"
                  ? "Switch to LunaHook"
                  : "Use Agent Script"}
              </span>
            </button>
          )}

          {isSessionActive && session.threads.length > 0 && onAutoPickThread && (
            <button
              type="button"
              disabled={busy}
              onClick={onAutoPickThread}
              className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
              <span>Auto-Pick Thread</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenCustomProcess}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <Cpu className="h-3.5 w-3.5" />
            <span>Custom process…</span>
          </button>

          <button
            type="button"
            onClick={onOpenReplacements}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
          >
            <Replace className="h-3.5 w-3.5" />
            <span>Replacements</span>
          </button>

          {isSessionActive && (
            <button
              type="button"
              disabled={busy}
              onClick={onStopHook}
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-3 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3.5 w-3.5" />
              )}
              <span>Stop Hook</span>
            </button>
          )}
        </div>
      </div>

      {/* Expandable Thread Selector List */}
      {threadsExpanded && (
        <div
          role="listbox"
          aria-label="Hook Threads"
          className="max-h-64 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-2"
        >
          {/* Automatic Option at Top */}
          <button
            type="button"
            role="option"
            aria-selected={session.selectedThreadKey === null}
            disabled={busy || !isSessionActive}
            onClick={() => onSelectThread(null)}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition cursor-pointer disabled:cursor-default disabled:opacity-60 ${
              isAutoSelected && isSessionActive
                ? "bg-sky-500/15 text-sky-200"
                : "hover:bg-[var(--m3-surface-high)] text-[var(--m3-on-surface)]"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-full bg-sky-400" />
              <span className="font-semibold">Automatic</span>
              <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                Let Kyaru pick the best dialogue thread automatically
              </span>
            </div>
            {session.selectedThreadKey === null && isSessionActive && (
              <Check className="h-3.5 w-3.5 shrink-0 text-sky-300" />
            )}
          </button>

          {visibleThreads.length === 0 ? (
            <div className="px-3 py-4 text-center text-[11px] text-[var(--m3-on-surface-variant)]">
              {session.threads.length === 0
                ? "No hook threads detected yet."
                : "All detected threads are marked as likely noise. Enable \"Show all\" to inspect them."}
            </div>
          ) : (
            visibleThreads.map((thread) => {
              const selected = thread.key === session.selectedThreadKey;
              return (
                <button
                  key={thread.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={busy}
                  onClick={() => onSelectThread(thread.key)}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition cursor-pointer ${
                    selected
                      ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                      : "hover:bg-[var(--m3-surface-high)] text-[var(--m3-on-surface)]"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {thread.hasJapanese && (
                      <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                        JA
                      </span>
                    )}
                    {thread.likelyNoise && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                        Noise
                      </span>
                    )}
                    <span className="shrink-0 font-semibold">{thread.name}</span>
                    <span className="shrink-0 rounded bg-black/20 px-1.5 py-0.5 font-mono text-[10px] opacity-80">
                      {thread.hookcode}
                    </span>
                    {thread.latestText && (
                      <span className="min-w-0 flex-1 truncate text-[11px] opacity-85">
                        {thread.latestText}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 text-[10px] tabular-nums opacity-75">
                    {thread.sampleCount}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
