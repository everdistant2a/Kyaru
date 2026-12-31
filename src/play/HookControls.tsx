import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, Cpu, RotateCcw, Settings } from "lucide-react";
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
  hasCustomProcess?: boolean;
  onChooseProcess?: () => void;
  onResetProcess?: () => void;
  onOpenHookSettings?: () => void;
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

  if (session.engine === "agent" || session.selectedBy === "agent") {
    return {
      tone: "green",
      label: "Agent Script",
    };
  }

  if (session.selectedBy === "auto") {
    return { tone: "blue", label: "Automatic" };
  }

  if (session.selectedThreadKey === null) {
    if (session.autoPickNote) {
      return { tone: "blue", label: "Automatic" };
    }
    return { tone: "neutral", label: "Choose the text…" };
  }

  return {
    tone: "neutral",
    label: selectedThread?.name ?? session.selectedThreadKey,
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
  hasCustomProcess = false,
  onChooseProcess,
  onResetProcess,
  onOpenHookSettings,
}: HookControlsProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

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
  const agentMeta = session.matchedAgent ?? selectedTarget?.agent ?? null;
  const hasAgentOption = Boolean(agentMeta);
  const isAgentActive =
    isSessionActive &&
    (session.engine === "agent" || session.selectedBy === "agent");
  const isAutoActive =
    isSessionActive &&
    !isAgentActive &&
    (session.selectedBy === "auto" ||
      (session.selectedThreadKey === null && Boolean(session.autoPickNote)));

  const latestPreview =
    selectedThread?.latestText?.trim() ||
    session.recentLines[session.recentLines.length - 1]?.text?.trim() ||
    (isAgentActive && agentMeta?.title ? agentMeta.title : "");

  const dotClass =
    statusInfo.tone === "green"
      ? "bg-emerald-400"
      : statusInfo.tone === "blue"
        ? "bg-sky-400"
        : "bg-[var(--m3-on-surface-variant)]";

  return (
    <div
      ref={containerRef}
      aria-label="Texthooker Controls"
      className="relative text-xs"
    >
      {/* Single-line hooked text menu trigger */}
      <button
        type="button"
        aria-expanded={menuOpen}
        aria-haspopup="listbox"
        aria-label="Select hook thread"
        onClick={() => setMenuOpen((v) => !v)}
        className="flex h-9 w-full items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-left transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
      >
        <span
          data-hook-status-tone={statusInfo.tone}
          className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}
        />
        <span className="shrink-0 font-semibold text-[var(--m3-on-surface)]">
          {statusInfo.label}
        </span>
        {latestPreview && (
          <span
            lang="ja"
            className="min-w-0 flex-1 truncate text-[11px] text-[var(--m3-on-surface-variant)]"
          >
            {latestPreview}
          </span>
        )}
        {!latestPreview && <span className="flex-1" />}
        {menuOpen ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
        )}
      </button>

      {/* Popover Menu */}
      {menuOpen && (
        <div
          role="listbox"
          aria-label="Hook Threads"
          className="absolute left-0 right-0 z-30 mt-1.5 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-xl"
        >
          <div className="max-h-72 space-y-1 overflow-y-auto p-1.5">
            {hasAgentOption && (
              <button
                type="button"
                role="option"
                aria-selected={isAgentActive}
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  onSwitchEngine("agent");
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition cursor-pointer disabled:opacity-50 ${
                  isAgentActive
                    ? "bg-emerald-500/15 text-emerald-200"
                    : "text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                  <span className="shrink-0 font-semibold">Agent Script</span>
                  {agentMeta?.title && (
                    <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                      {agentMeta.title}
                    </span>
                  )}
                </div>
                {isAgentActive && (
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                )}
              </button>
            )}

            <button
              type="button"
              role="option"
              aria-selected={isAutoActive}
              disabled={busy || (!isSessionActive && session.engine !== "agent")}
              onClick={() => {
                setMenuOpen(false);
                if (session.engine === "agent") {
                  onSwitchEngine("luna");
                } else {
                  onSelectThread(null);
                }
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition cursor-pointer disabled:cursor-default disabled:opacity-60 ${
                isAutoActive
                  ? "bg-sky-500/15 text-sky-200"
                  : "text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-2 w-2 shrink-0 rounded-full bg-sky-400" />
                <span className="shrink-0 font-semibold">
                  LunaHook → Automatic
                </span>
                <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]">
                  Matched to screen
                </span>
              </div>
              {isAutoActive && (
                <Check className="h-3.5 w-3.5 shrink-0 text-sky-300" />
              )}
            </button>

            <div className="px-2.5 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--m3-on-surface-variant)]">
              Detected text
            </div>

            {visibleThreads.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[var(--m3-on-surface-variant)]">
                {session.threads.length === 0
                  ? "No hook threads detected yet."
                  : "All detected threads are likely noise."}
              </div>
            ) : (
              visibleThreads.map((thread) => {
                const selected =
                  isSessionActive &&
                  !isAgentActive &&
                  session.selectedBy !== "auto" &&
                  thread.key === session.selectedThreadKey;
                return (
                  <button
                    key={thread.key}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      onSelectThread(thread.key);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition cursor-pointer ${
                      selected
                        ? "bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]"
                        : "text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="shrink-0 font-semibold">
                        {thread.name}
                      </span>
                      {thread.likelyNoise && (
                        <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.25 text-[9px] font-semibold text-amber-300">
                          Noise
                        </span>
                      )}
                      {thread.latestText && (
                        <span
                          lang="ja"
                          className="min-w-0 flex-1 truncate text-[11px] opacity-80"
                        >
                          {thread.latestText}
                        </span>
                      )}
                    </div>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>
                );
              })
            )}
          </div>

          {/* Bottom Show All Checkbox */}
          <div className="border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)]">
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

          {(onChooseProcess ||
            (hasCustomProcess && onResetProcess) ||
            onOpenHookSettings) && (
            <div className="space-y-0.5 border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-1.5">
              {onChooseProcess && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onChooseProcess();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
                  <span>Choose process…</span>
                </button>
              )}

              {hasCustomProcess && onResetProcess && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onResetProcess();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                  <span>Reset process</span>
                </button>
              )}

              {onOpenHookSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenHookSettings();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer"
                >
                  <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--m3-on-surface-variant)]" />
                  <span>Hook settings…</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
