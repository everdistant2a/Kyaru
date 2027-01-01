/**
 * Scene-change fast-path and per-line scene memory ported from
 * KimochiApp/kimochi (`ui/scene-scanner.ts` & `ui/scene.ts`).
 *
 * Tracks observed lines independently so:
 * - Newly settled lines trigger recognition immediately without waiting for
 *   unrelated blinking/HUD elements.
 * - Disappearing unread lines are rescued from the last frame that showed them.
 * - When the local text observer is blind to a stylized font, perceptual dHash
 *   change + settle triggers a bounded blind-mode scan with exponential backoff.
 */
import {
  boxesOverlap,
  hammingDistance,
  identityKey,
  stabilityKey,
  type ObservedLine,
} from "./observation";

export interface SceneFastPathOptions {
  /** Pixel slack when matching a line across ticks. */
  boxTolerancePx: number;
  /** Consecutive unchanged ticks before a line is considered settled. */
  stableObservations: number;
  /** Hamming distance threshold for blind-mode perceptual hash changes. */
  imageHashThreshold: number;
  /** Max time (ms) a moving scene is held before flushing anyway. */
  maxWaitMs: number;
}

export const DEFAULT_SCENE_FAST_PATH_OPTIONS: SceneFastPathOptions = {
  boxTolerancePx: 3,
  stableObservations: 2,
  imageHashThreshold: 5,
  maxWaitMs: 4000,
};

export interface TrackedSceneLine<Frame> {
  key: string;
  identity: string;
  line: ObservedLine;
  stableCount: number;
  missCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastFrame: Frame;
  recognized: boolean;
}

export type SceneDecision<Frame> =
  | { kind: "none" }
  | { kind: "settled"; frame: Frame; reason: "settled" | "max-wait" }
  | { kind: "rescue"; frame: Frame; lines: ObservedLine[] }
  | { kind: "blind"; frame: Frame };

export class SceneScanner<Frame = unknown> {
  private tracked: TrackedSceneLine<Frame>[] = [];
  private lastHash: string | null = null;
  private blindPendingHash: string | null = null;
  private blindStableCount = 0;
  private blindFrame: Frame | null = null;
  private blindLastRecognizedHash: string | null = null;
  private blindMissStreak = 0;
  private blindNextAllowedAt = 0;

  constructor(
    private options: SceneFastPathOptions = DEFAULT_SCENE_FAST_PATH_OPTIONS,
  ) {}

  updateOptions(patch: Partial<SceneFastPathOptions>): void {
    this.options = { ...this.options, ...patch };
  }

  /**
   * Feed a new capture observation into the scene memory and decide whether
   * an accurate recognition should fire immediately (settled, max-wait, rescue, or blind).
   */
  observe(input: {
    lines: ObservedLine[];
    frame: Frame;
    hash?: string | null;
    nowMs: number;
  }): SceneDecision<Frame> {
    const { lines, frame, hash, nowMs } = input;
    const tol = this.options.boxTolerancePx;
    const required = Math.max(1, Math.floor(this.options.stableObservations));

    // Blind-observer fast-path: observer saw no text, fall back to dHash stability.
    if (lines.length === 0) {
      const rescued = this.collectRescues();
      this.tracked = [];
      if (rescued.length > 0) {
        return {
          kind: "rescue",
          frame: rescued[0].lastFrame,
          lines: rescued.map((r) => r.line),
        };
      }
      if (!hash) {
        return { kind: "none" };
      }
      if (
        this.blindLastRecognizedHash &&
        hammingDistance(this.blindLastRecognizedHash, hash) <=
          this.options.imageHashThreshold
      ) {
        this.lastHash = hash;
        return { kind: "none" };
      }
      if (
        this.blindPendingHash &&
        hammingDistance(this.blindPendingHash, hash) <=
          this.options.imageHashThreshold
      ) {
        this.blindStableCount += 1;
        this.blindFrame = frame;
      } else {
        this.blindPendingHash = hash;
        this.blindStableCount = 1;
        this.blindFrame = frame;
      }
      this.lastHash = hash;

      if (
        this.blindStableCount >= required &&
        nowMs >= this.blindNextAllowedAt &&
        this.blindFrame !== null
      ) {
        const chosenFrame = this.blindFrame;
        this.blindLastRecognizedHash = this.blindPendingHash;
        this.blindPendingHash = null;
        this.blindStableCount = 0;
        this.blindFrame = null;
        return { kind: "blind", frame: chosenFrame };
      }
      return { kind: "none" };
    }

    // Non-empty text observation resets blind-mode state.
    this.blindPendingHash = null;
    this.blindStableCount = 0;
    this.blindFrame = null;
    this.blindMissStreak = 0;
    this.blindNextAllowedAt = 0;
    if (hash) {
      this.lastHash = hash;
    }

    const matchedPrev = new Set<TrackedSceneLine<Frame>>();
    const nextTracked: TrackedSceneLine<Frame>[] = [];

    for (const line of lines) {
      const sKey = stabilityKey(line.text);
      const idKey = identityKey(line.text);
      if (!sKey) continue;

      const existing = this.tracked.find(
        (entry) =>
          !matchedPrev.has(entry) &&
          entry.key === sKey &&
          boxesOverlap(entry.line.box, line.box, tol),
      );
      if (existing) {
        matchedPrev.add(existing);
        nextTracked.push({
          ...existing,
          identity: idKey,
          line,
          stableCount: existing.stableCount + 1,
          missCount: 0,
          lastSeenAt: nowMs,
          lastFrame: frame,
        });
      } else {
        nextTracked.push({
          key: sKey,
          identity: idKey,
          line,
          stableCount: 1,
          missCount: 0,
          firstSeenAt: nowMs,
          lastSeenAt: nowMs,
          lastFrame: frame,
          recognized: false,
        });
      }
    }

    // Lines that disappeared this tick: keep for 1 grace miss; rescue if unread and gone.
    const disappearedUnread: TrackedSceneLine<Frame>[] = [];
    for (const entry of this.tracked) {
      if (matchedPrev.has(entry)) continue;
      const nextMiss = entry.missCount + 1;
      if (nextMiss < 2) {
        nextTracked.push({ ...entry, missCount: nextMiss });
      } else if (!entry.recognized && entry.stableCount >= 1) {
        disappearedUnread.push(entry);
      }
    }

    this.tracked = nextTracked;

    if (disappearedUnread.length > 0) {
      return {
        kind: "rescue",
        frame: disappearedUnread[0].lastFrame,
        lines: disappearedUnread.map((e) => e.line),
      };
    }

    const hasSettledUnread = this.tracked.some(
      (entry) =>
        entry.missCount === 0 &&
        !entry.recognized &&
        entry.stableCount >= required,
    );
    if (hasSettledUnread) {
      return { kind: "settled", frame, reason: "settled" };
    }

    const hasTimedOutUnread = this.tracked.some(
      (entry) =>
        entry.missCount === 0 &&
        !entry.recognized &&
        nowMs - entry.firstSeenAt >= this.options.maxWaitMs,
    );
    if (hasTimedOutUnread) {
      return { kind: "settled", frame, reason: "max-wait" };
    }

    return { kind: "none" };
  }

  /** Mark currently visible lines as recognized so they won't re-trigger. */
  markRecognized(lines?: ObservedLine[] | null): void {
    if (!lines || lines.length === 0) {
      for (const entry of this.tracked) {
        entry.recognized = true;
      }
      return;
    }
    const tol = this.options.boxTolerancePx;
    for (const entry of this.tracked) {
      const covered = lines.some(
        (l) =>
          stabilityKey(l.text) === entry.key ||
          boxesOverlap(l.box, entry.line.box, tol),
      );
      if (covered) {
        entry.recognized = true;
      }
    }
  }

  /** Record an empty blind scan result so blind retries back off exponentially. */
  recordBlindEmpty(nowMs: number): void {
    this.blindMissStreak += 1;
    const backoffMs = Math.min(30_000, 1500 * 2 ** (this.blindMissStreak - 1));
    this.blindNextAllowedAt = nowMs + backoffMs;
  }

  get activeLineCount(): number {
    return this.tracked.filter((t) => t.missCount === 0).length;
  }

  get lastObservedHash(): string | null {
    return this.lastHash;
  }

  private collectRescues(): TrackedSceneLine<Frame>[] {
    return this.tracked.filter((entry) => !entry.recognized && entry.stableCount >= 1);
  }

  reset(): void {
    this.tracked = [];
    this.lastHash = null;
    this.blindPendingHash = null;
    this.blindStableCount = 0;
    this.blindFrame = null;
    this.blindLastRecognizedHash = null;
    this.blindMissStreak = 0;
    this.blindNextAllowedAt = 0;
  }
}
