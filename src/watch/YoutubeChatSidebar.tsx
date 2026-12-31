import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Loader2,
  MessageSquare,
  RefreshCw,
  Shield,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AppServices,
  YoutubeChatMessage,
  YoutubeChatRun,
  YoutubeChatSession,
} from "../services/types";

export interface YoutubeChatSidebarProps {
  services: AppServices;
  videoUrlOrId: string;
  currentTime: number;
  isPlaying: boolean;
  open: boolean;
  onLookupText: (query: string, sentence: string) => void;
  onClose?: () => void;
  tabsSlot?: React.ReactNode;
}

const MAX_LIVE_MESSAGES = 500;
const MAX_REPLAY_BUFFER = 2000;
const MAX_REPLAY_VISIBLE = 300;
const REPLAY_LOOKAHEAD_MS = 15_000;
const REPLAY_SEEK_THRESHOLD_SEC = 15;
const LOOKUP_SCAN_LEN = 16;

function extractClickedSubstring(
  e: React.MouseEvent<HTMLSpanElement>,
  fallbackText: string,
): string {
  // Prefer explicit text selection if the user highlighted a phrase.
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const selected = sel?.toString().trim();
  if (selected) {
    return selected.slice(0, LOOKUP_SCAN_LEN);
  }

  // Try caret offset at click coordinates so clicking mid-sentence looks up from that character.
  try {
    const doc = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    let textContent: string | null = null;
    let offset = 0;
    if (typeof doc.caretPositionFromPoint === "function") {
      const pos = doc.caretPositionFromPoint(e.clientX, e.clientY);
      if (pos && pos.offsetNode.nodeType === Node.TEXT_NODE) {
        textContent = pos.offsetNode.textContent;
        offset = pos.offset;
      }
    } else if (typeof doc.caretRangeFromPoint === "function") {
      const range = doc.caretRangeFromPoint(e.clientX, e.clientY);
      if (range && range.startContainer.nodeType === Node.TEXT_NODE) {
        textContent = range.startContainer.textContent;
        offset = range.startOffset;
      }
    }
    if (textContent && offset < textContent.length) {
      const slice = textContent.slice(offset, offset + LOOKUP_SCAN_LEN).trim();
      if (slice) return slice;
    }
  } catch {
    // Fallback below
  }

  return fallbackText.trim().slice(0, LOOKUP_SCAN_LEN);
}

function formatOffsetMs(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function ChatEmote({
  src,
  label,
  large = false,
}: {
  src: string;
  label: string;
  large?: boolean;
}) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span
        className="mx-0.5 inline-block text-[11px] text-[var(--m3-on-surface-variant)]"
        title={label}
      >
        {label}
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={label}
      title={label}
      referrerPolicy="no-referrer"
      decoding="async"
      onError={() => setFailed(true)}
      className={`relative mx-0.5 inline-block align-middle object-contain transition-transform duration-150 ease-out hover:z-30 hover:scale-[1.85] hover:drop-shadow-lg ${
        large ? "h-8 w-8" : "h-6 w-6"
      }`}
    />
  );
}

export function YoutubeChatSidebar({
  services,
  videoUrlOrId,
  currentTime,
  isPlaying,
  open,
  onLookupText,
  onClose,
  tabsSlot,
}: YoutubeChatSidebarProps) {
  const [session, setSession] = useState<YoutubeChatSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  // Live mode message ring buffer
  const [liveMessages, setLiveMessages] = useState<YoutubeChatMessage[]>([]);
  // VOD replay buffered messages (sorted by videoOffsetMs)
  const [replayBuffer, setReplayBuffer] = useState<YoutubeChatMessage[]>([]);

  const [autoScroll, setAutoScroll] = useState(true);
  const autoScrollRef = useRef(true);
  autoScrollRef.current = autoScroll;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrollTokenRef = useRef(0);
  const userScrollIntentUntilRef = useRef(0);
  const lastScrollTopRef = useRef(0);

  const seenIdsRef = useRef<Set<string>>(new Set());
  const continuationRef = useRef<string | null>(null);
  const replayPollingRef = useRef(false);
  const replayMaxOffsetRef = useRef<number>(-1);
  const lastReplayTimeRef = useRef<number>(currentTime);
  const currentTimeRef = useRef<number>(currentTime);
  currentTimeRef.current = currentTime;

  // 1. Initialize YouTube chat session when video changes or user clicks Retry
  useEffect(() => {
    if (!open || !videoUrlOrId.trim()) return;
    let active = true;
    setLoading(true);
    setError(null);
    setEnded(false);
    setSession(null);
    setLiveMessages([]);
    setReplayBuffer([]);
    setAutoScroll(true);
    autoScrollRef.current = true;
    scrollTokenRef.current = 0;
    userScrollIntentUntilRef.current = 0;
    lastScrollTopRef.current = 0;
    seenIdsRef.current = new Set();
    continuationRef.current = null;
    replayMaxOffsetRef.current = -1;
    lastReplayTimeRef.current = currentTimeRef.current;

    void services
      .initYoutubeChat(videoUrlOrId)
      .then((sess) => {
        if (!active) return;
        setSession(sess);
        continuationRef.current = sess.continuation;
        if (!sess.available) {
          setError(sess.unavailableReason || "Live chat is unavailable for this video.");
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [open, retryToken, services, videoUrlOrId]);

  // 2. Live chat polling loop (active livestreams)
  useEffect(() => {
    if (!open || !session || !session.available || session.isReplay) return;
    let active = true;
    let timer: number | null = null;
    let consecutiveErrors = 0;
    let refreshedOnInvalidArg = false;

    const pollOnce = async () => {
      if (!active) return;
      const cont = continuationRef.current;
      if (!cont) {
        setEnded(true);
        return;
      }
      try {
        const res = await services.pollYoutubeChat({
          apiKey: session.apiKey,
          clientVersion: session.clientVersion,
          continuation: cont,
          visitorData: session.visitorData ?? undefined,
          isReplay: false,
        });
        if (!active) return;
        consecutiveErrors = 0;
        refreshedOnInvalidArg = false;
        setError(null);
        continuationRef.current = res.nextContinuation;

        if (res.messages.length > 0) {
          const fresh: YoutubeChatMessage[] = [];
          for (const msg of res.messages) {
            if (!seenIdsRef.current.has(msg.id)) {
              seenIdsRef.current.add(msg.id);
              fresh.push(msg);
            }
          }
          if (fresh.length > 0) {
            setLiveMessages((prev) => {
              const combined = [...prev, ...fresh];
              if (combined.length > MAX_LIVE_MESSAGES) {
                return combined.slice(combined.length - MAX_LIVE_MESSAGES);
              }
              return combined;
            });
          }
        }

        if (res.ended || !res.nextContinuation) {
          setEnded(true);
          return;
        }
        const delay = Math.max(1500, Math.min(15000, res.timeoutMs || 4000));
        timer = window.setTimeout(() => {
          void pollOnce();
        }, delay);
      } catch (err) {
        if (!active) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (
          !refreshedOnInvalidArg &&
          (msg.includes("HTTP 400") || msg.includes("INVALID_ARGUMENT"))
        ) {
          refreshedOnInvalidArg = true;
          try {
            const refreshed = await services.initYoutubeChat(videoUrlOrId);
            if (!active) return;
            if (refreshed.available && refreshed.continuation) {
              continuationRef.current = refreshed.continuation;
              if (refreshed.isReplay !== session.isReplay) {
                setSession(refreshed);
                return;
              }
              timer = window.setTimeout(() => {
                void pollOnce();
              }, 1500);
              return;
            }
          } catch {
            // Fall through to standard retry/error handling.
          }
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          setError(msg);
          return;
        }
        timer = window.setTimeout(() => {
          void pollOnce();
        }, consecutiveErrors * 3000);
      }
    };

    void pollOnce();

    return () => {
      active = false;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [open, services, session, videoUrlOrId]);

  // 3. VOD Chat Replay fetch helper & playback-synced polling
  const fetchReplayChunk = useCallback(
    async (sess: YoutubeChatSession, seekOffsetMs?: number) => {
      if (replayPollingRef.current) return;
      const cont =
        seekOffsetMs !== undefined ? sess.continuation : continuationRef.current;
      if (!cont) {
        setEnded(true);
        return;
      }
      replayPollingRef.current = true;
      try {
        const res = await services.pollYoutubeChat({
          apiKey: sess.apiKey,
          clientVersion: sess.clientVersion,
          continuation: cont,
          visitorData: sess.visitorData ?? undefined,
          isReplay: true,
          playerOffsetMs: seekOffsetMs ?? Math.round(currentTimeRef.current * 1000),
        });
        continuationRef.current = res.nextContinuation;
        setError(null);

        if (res.messages.length > 0) {
          const fresh: YoutubeChatMessage[] = [];
          for (const msg of res.messages) {
            if (!seenIdsRef.current.has(msg.id)) {
              seenIdsRef.current.add(msg.id);
              fresh.push(msg);
              if (
                typeof msg.videoOffsetMs === "number" &&
                msg.videoOffsetMs > replayMaxOffsetRef.current
              ) {
                replayMaxOffsetRef.current = msg.videoOffsetMs;
              }
            }
          }
          if (fresh.length > 0) {
            setReplayBuffer((prev) => {
              const merged = [...prev, ...fresh].sort(
                (a, b) => (a.videoOffsetMs ?? 0) - (b.videoOffsetMs ?? 0),
              );
              if (merged.length > MAX_REPLAY_BUFFER) {
                return merged.slice(merged.length - MAX_REPLAY_BUFFER);
              }
              return merged;
            });
          }
        }
        if (res.ended || !res.nextContinuation) {
          setEnded(true);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        replayPollingRef.current = false;
      }
    },
    [services],
  );

  // Trigger replay fetches on initial load, playback advance, or large seeks
  useEffect(() => {
    if (!open || !session || !session.available || !session.isReplay) return;
    const nowMs = Math.round(currentTime * 1000);
    const delta = Math.abs(currentTime - lastReplayTimeRef.current);
    lastReplayTimeRef.current = currentTime;

    if (delta > REPLAY_SEEK_THRESHOLD_SEC) {
      // User seeked significantly: reset replay buffer and re-sync at new offset
      seenIdsRef.current = new Set();
      setReplayBuffer([]);
      setEnded(false);
      replayMaxOffsetRef.current = -1;
      continuationRef.current = session.continuation;
      void fetchReplayChunk(session, nowMs);
      return;
    }

    if (ended) return;
    const needsInitial = replayMaxOffsetRef.current < 0;
    const needsLookahead =
      isPlaying && nowMs + REPLAY_LOOKAHEAD_MS >= replayMaxOffsetRef.current;
    if (needsInitial || needsLookahead) {
      void fetchReplayChunk(session);
    }
  }, [currentTime, ended, fetchReplayChunk, isPlaying, open, session]);

  const visibleMessages = useMemo(() => {
    if (!session?.isReplay) {
      return liveMessages;
    }
    const cutoffMs = Math.round(currentTime * 1000) + 500;
    const eligible = replayBuffer.filter(
      (m) => m.videoOffsetMs == null || m.videoOffsetMs <= cutoffMs,
    );
    if (eligible.length > MAX_REPLAY_VISIBLE) {
      return eligible.slice(eligible.length - MAX_REPLAY_VISIBLE);
    }
    return eligible;
  }, [currentTime, liveMessages, replayBuffer, session?.isReplay]);

  const lastMessageId =
    visibleMessages.length > 0
      ? visibleMessages[visibleMessages.length - 1].id
      : null;

  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const token = scrollTokenRef.current + 1;
    scrollTokenRef.current = token;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    // Clear only when this call is still the latest pending programmatic scroll.
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        if (scrollTokenRef.current !== token) return;
        if (
          autoScrollRef.current &&
          Date.now() > userScrollIntentUntilRef.current &&
          scrollContainerRef.current
        ) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
          lastScrollTopRef.current = scrollContainerRef.current.scrollTop;
        }
        scrollTokenRef.current = 0;
      });
    } else if (scrollTokenRef.current === token) {
      scrollTokenRef.current = 0;
    }
  }, []);

  // Auto-scroll to bottom whenever a new message arrives (including after the
  // ring buffer hits MAX_LIVE_MESSAGES / MAX_REPLAY_VISIBLE where `.length` stops changing).
  useEffect(() => {
    if (!autoScroll || !open) return;
    scrollToBottom();
  }, [autoScroll, lastMessageId, open, scrollToBottom]);

  // Keep pinned to the bottom when emoji images load, wrapped text expands height,
  // or the outer scroll container resizes (window resize, fullscreen, chrome toggle).
  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const content = contentRef.current;
    const container = scrollContainerRef.current;
    if (!content && !container) return;
    const observer = new ResizeObserver(() => {
      if (autoScrollRef.current) {
        scrollToBottom();
      }
    });
    if (content) observer.observe(content);
    if (container) observer.observe(container);
    return () => observer.disconnect();
  }, [open, scrollToBottom]);

  const markUserScrollIntent = useCallback(() => {
    userScrollIntentUntilRef.current = Date.now() + 600;
    // User gesture immediately supersedes any in-flight programmatic scroll.
    scrollTokenRef.current = 0;
  }, []);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        markUserScrollIntent();
      }
    },
    [markUserScrollIntent],
  );

  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") {
        markUserScrollIntent();
      }
    },
    [markUserScrollIntent],
  );

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const scrolledUp = el.scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;

    if (distFromBottom <= 48) {
      userScrollIntentUntilRef.current = 0;
      if (!autoScrollRef.current) setAutoScroll(true);
      return;
    }

    // Ignore upward scrollTop shifts caused by programmatic jumps, ring-buffer
    // pruning at the top of the list, or async WebKitGTK layout adjustments.
    if (scrollTokenRef.current > 0) {
      return;
    }
    if (scrolledUp && Date.now() <= userScrollIntentUntilRef.current) {
      if (autoScrollRef.current) setAutoScroll(false);
    }
  }, []);

  const handleJumpToLatest = useCallback(() => {
    userScrollIntentUntilRef.current = 0;
    autoScrollRef.current = true;
    setAutoScroll(true);
    scrollToBottom();
  }, [scrollToBottom]);

  const renderRun = (
    run: YoutubeChatRun,
    msg: YoutubeChatMessage,
    idx: number,
    largeEmote = false,
  ) => {
    if (run.kind === "emoji") {
      if (run.imageUrl) {
        return (
          <ChatEmote
            key={idx}
            src={run.imageUrl}
            label={run.label}
            large={largeEmote}
          />
        );
      }
      return (
        <span key={idx} className="mx-0.5 text-[var(--m3-on-surface-variant)]">
          {run.label}
        </span>
      );
    }
    return (
      <span
        key={idx}
        lang="ja"
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation();
          const query = extractClickedSubstring(e, run.text);
          if (query) {
            onLookupText(query, msg.plainText);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            const q = run.text.trim().slice(0, LOOKUP_SCAN_LEN);
            if (q) onLookupText(q, msg.plainText);
          }
        }}
        title="Click to look up in Hachidori dictionary"
        className="cursor-pointer rounded-sm transition-colors hover:bg-[var(--m3-primary)]/15"
      >
        {run.text}
      </span>
    );
  };

  if (!open) return null;

  const showEmptyErrorCard =
    !loading && Boolean(error) && visibleMessages.length === 0;

  return (
    <aside
      data-testid="youtube-chat-sidebar"
      className="flex h-full min-h-0 w-80 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--m3-surface-low)] text-xs text-[var(--m3-on-surface)] lg:w-96"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        {tabsSlot ? (
          <div className="min-w-0 flex-1">{tabsSlot}</div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
            <span className="truncate font-semibold">
              {session?.isReplay ? "Chat Replay" : "Live Chat"}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          {session?.available && !ended && (
            <span
              className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                session.isReplay
                  ? "bg-[var(--m3-surface-high)] text-[var(--m3-on-surface-variant)]"
                  : "bg-red-500/15 text-red-400"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  session.isReplay ? "bg-[var(--m3-primary)]" : "bg-red-500 animate-pulse"
                }`}
              />
              {session.isReplay ? "SYNC" : "LIVE"}
            </span>
          )}
          {!showEmptyErrorCard && (
            <button
              type="button"
              onClick={() => setRetryToken((t) => t + 1)}
              title="Reconnect chat"
              aria-label="Reconnect chat"
              className="rounded-md p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Close sidebar"
              aria-label="Close sidebar"
              className="rounded-md p-1 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="relative flex-1 min-h-0">
        <div
          ref={scrollContainerRef}
          data-testid="youtube-chat-scroll-container"
          onScroll={handleScroll}
          onWheel={handleWheel}
          onTouchStart={markUserScrollIntent}
          onPointerDown={markUserScrollIntent}
          onKeyDown={handleContainerKeyDown}
          className="h-full overflow-y-auto px-2.5 py-2 [overflow-anchor:none]"
        >
          <div ref={contentRef} className="space-y-1.5">
          {loading && visibleMessages.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-[var(--m3-on-surface-variant)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--m3-primary)]" />
              <span>Connecting to YouTube chat…</span>
            </div>
          )}

          {!loading && error && visibleMessages.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4 text-center text-[var(--m3-on-surface-variant)]">
              <p className="text-[11px] leading-relaxed">{error}</p>
              <button
                type="button"
                onClick={() => setRetryToken((t) => t + 1)}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-surface-high)] px-3 py-1 text-[11px] font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-primary)] hover:text-[var(--m3-on-primary)] cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            </div>
          )}

          {!loading && !error && visibleMessages.length === 0 && (
            <div className="py-10 text-center text-[11px] text-[var(--m3-on-surface-variant)]">
              {session?.isReplay
                ? "Waiting for chat messages at this timestamp…"
                : "Connected. Waiting for new chat messages…"}
            </div>
          )}

          {visibleMessages.map((msg) => {
            const isSuperChat = Boolean(msg.superchatAmount);
            const timeLabel =
              msg.timestampText || formatOffsetMs(msg.videoOffsetMs);
            return (
              <div
                key={msg.id}
                data-testid="youtube-chat-message"
                className={`rounded-lg px-2 py-1.5 leading-relaxed ${
                  isSuperChat
                    ? "border border-amber-500/45 bg-amber-500/10"
                    : "hover:bg-[var(--m3-surface)]/70"
                }`}
              >
                <div className="flex flex-wrap items-center gap-1 text-[11px]">
                  {timeLabel && (
                    <span className="tabular-nums text-[10px] text-[var(--m3-on-surface-variant)]">
                      {timeLabel}
                    </span>
                  )}
                  <span
                    className={`font-semibold truncate max-w-[160px] ${
                      msg.isOwner
                        ? "rounded bg-amber-400/20 px-1 text-amber-300"
                        : msg.isModerator
                          ? "text-sky-400"
                          : msg.isMember
                            ? "text-emerald-400"
                            : "text-[var(--m3-on-surface-variant)]"
                    }`}
                  >
                    {msg.authorName}
                  </span>
                  {msg.isModerator && (
                    <Shield
                      className="h-3 w-3 shrink-0 text-sky-400"
                      aria-label="Moderator"
                    />
                  )}
                  {isSuperChat && (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                      <Sparkles className="h-2.5 w-2.5" />
                      {msg.superchatAmount}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 break-words text-[12.5px] leading-snug text-[var(--m3-on-surface)]">
                  {msg.runs.length > 0 ? (
                    (() => {
                      const isEmoteOnly = msg.runs.every(
                        (r) => r.kind === "emoji" || !r.text.trim(),
                      );
                      return msg.runs.map((run, idx) =>
                        renderRun(run, msg, idx, isEmoteOnly),
                      );
                    })()
                  ) : (
                    <span
                      lang="ja"
                      role="button"
                      tabIndex={0}
                      onClick={(e) => {
                        e.stopPropagation();
                        const q = extractClickedSubstring(e, msg.plainText);
                        if (q) onLookupText(q, msg.plainText);
                      }}
                      className="cursor-pointer hover:bg-[var(--m3-primary)]/15"
                    >
                      {msg.plainText}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {ended && visibleMessages.length > 0 && (
            <div className="py-2 text-center text-[10px] text-[var(--m3-on-surface-variant)]">
              {session?.isReplay ? "End of chat replay" : "Live chat ended"}
            </div>
          )}
          </div>
        </div>

        {!autoScroll && (
          <button
            type="button"
            onClick={handleJumpToLatest}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary)] px-3 py-1 text-[11px] font-semibold text-[var(--m3-on-primary)] shadow-md cursor-pointer"
          >
            <ArrowDown className="h-3 w-3" />
            Jump to latest
          </button>
        )}
      </div>

      {error && visibleMessages.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-300">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={() => setRetryToken((t) => t + 1)}
            className="shrink-0 underline cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}
    </aside>
  );
}
