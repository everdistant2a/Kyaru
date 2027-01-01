/**
 * Adaptive Auto-OCR scheduler ported from KimochiApp/kimochi (`ui/autoscan.ts`).
 *
 * Pure TypeScript state machine with injected clock and timer scheduler so every
 * transition (settle loop, adaptive polling, scene-change fast-path, duplicate
 * suppression, error backoff, lookup hold, watcher resolution) is deterministic
 * and testable with fake timers.
 */
import {
  classify,
  hammingDistance,
  identityKey,
  isEvolving,
  layoutSignature,
  sameLayout,
  stabilityKey,
  type Observation,
  type ObservedLine,
  type Relation,
} from "./observation";
import { StableLineGate } from "./stableLineGate";
import { SceneScanner } from "./sceneScanner";
import {
  observerModeOf,
  resolveWatcher,
  type OcrEngineCapability,
  type Watcher,
  type WatcherChoice,
} from "./watcher";

export type ObserverMode = "text" | "image";
export type SchedulerState = "idle" | "running" | "paused" | "suspended" | "unavailable";

export interface OcrSchedulerSettings {
  pollIntervalMs: number;
  adaptivePollingEnabled: boolean;
  adaptivePollMinMs: number;
  adaptivePollMaxMs: number;
  observerMode: ObserverMode;
  watcherChoice: WatcherChoice;
  stableObservations: number;
  maxCandidateAgeMs: number;
  minRequestSpacingMs: number;
  emptyObservationsToClear: number;
  boxTolerancePx: number;
  errorBackoffMs: number;
  maxErrorBackoffMs: number;
  maxConsecutiveErrors: number;
  imageHashThreshold: number;
}

export const DEFAULT_OCR_SCHEDULER_SETTINGS: OcrSchedulerSettings = {
  pollIntervalMs: 500,
  adaptivePollingEnabled: true,
  adaptivePollMinMs: 250,
  adaptivePollMaxMs: 500,
  observerMode: "text",
  watcherChoice: "auto",
  stableObservations: 2,
  maxCandidateAgeMs: 4000,
  minRequestSpacingMs: 1200,
  emptyObservationsToClear: 3,
  boxTolerancePx: 3,
  errorBackoffMs: 2000,
  maxErrorBackoffMs: 30_000,
  maxConsecutiveErrors: 5,
  imageHashThreshold: 5,
};

export interface SchedulerCaptureSample<Frame = unknown> {
  frame: Frame;
  hash?: string | null;
  observation?: Observation | null;
  observerError?: string | null;
  observerUnsupported?: boolean;
  observerBusy?: boolean;
  observerSkipped?: boolean;
  contentFingerprint?: string | null;
  generation?: number;
}

export interface SchedulerOcrResult {
  fullText: string;
  lines?: ObservedLine[];
}

export interface SchedulerResultInfo {
  publish: boolean;
  reason: "settled" | "max-wait" | "rescue" | "blind" | "image-settled";
  generation: number;
}

export type SchedulerEvent =
  | { type: "observation"; relation: Relation; stable: number; chars: number; layout: string }
  | { type: "visual-invalidated"; reason: "empty" | "changed" | "source"; chars: number }
  | { type: "request"; reason: SchedulerResultInfo["reason"] }
  | { type: "result"; published: boolean; reason: SchedulerResultInfo["reason"]; chars: number }
  | { type: "error"; stage: "capture" | "observer" | "recognize"; message: string; backoffMs: number }
  | { type: "status"; state: SchedulerState; message: string };

export interface SchedulerCounters {
  ticks: number;
  captures: number;
  observations: number;
  emptyObservations: number;
  requests: number;
  published: number;
  refreshedWithoutPublishing: number;
  suppressedDuplicateSubmission: number;
  suppressedDuplicatePublication: number;
  sameLayoutReplacements: number;
  rescues: number;
  blindRequests: number;
  errors: number;
  backoffSkips: number;
  spacingDeferrals: number;
}

export interface TimerAdapter {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface OcrSchedulerDeps<Frame = unknown> {
  now?(): number;
  timers?: TimerAdapter;
  captureFrame(): Promise<SchedulerCaptureSample<Frame>>;
  recognize(frame: Frame): Promise<SchedulerOcrResult | null>;
  onResult(
    result: SchedulerOcrResult,
    frame: Frame,
    info: SchedulerResultInfo,
  ): void | Promise<void>;
  onEvent?(event: SchedulerEvent): void;
  isBusy?(): boolean;
  generation?(): number;
}

export type SchedulerTickOutcome =
  | "paused"
  | "busy"
  | "backoff"
  | "unavailable"
  | "observed"
  | "requested"
  | "deferred"
  | "error";

interface Candidate<Frame> {
  key: string;
  text: string;
  lines: ObservedLine[];
  frame: Frame;
  generation: number;
  count: number;
  runStartedAt: number;
  submitted: boolean;
}

function defaultCounters(): SchedulerCounters {
  return {
    ticks: 0,
    captures: 0,
    observations: 0,
    emptyObservations: 0,
    requests: 0,
    published: 0,
    refreshedWithoutPublishing: 0,
    suppressedDuplicateSubmission: 0,
    suppressedDuplicatePublication: 0,
    sameLayoutReplacements: 0,
    rescues: 0,
    blindRequests: 0,
    errors: 0,
    backoffSkips: 0,
    spacingDeferrals: 0,
  };
}

export class OcrScheduler<Frame = unknown> {
  private settings: OcrSchedulerSettings;
  private readonly now: () => number;
  private readonly timers: TimerAdapter;

  private candidate: Candidate<Frame> | null = null;
  private lineGate = new StableLineGate();
  private sceneScanner: SceneScanner<Frame>;

  private lastSubmittedKey = "";
  private lastPublishedKey = "";
  private lastRequestAt = Number.NEGATIVE_INFINITY;
  private requestHoldUntil = 0;
  private emptyStreak = 0;
  private quietStreak = 0;
  private errorStreak = 0;
  private backoffUntil = 0;

  private lastHash: string | null = null;
  private imageStableCount = 0;
  private lastImageSubmittedHash: string | null = null;
  private lastFingerprint: string | null = null;
  private lastObservedLines: ObservedLine[] | null = null;
  private shownKey: string | null = null;
  private activeGeneration: number | null = null;

  private intervalMs: number;
  private running = false;
  private paused = false;
  private suspended = false;
  private unavailable = false;
  private tickInFlight = false;
  private timerHandle: unknown = null;
  private counters: SchedulerCounters = defaultCounters();

  constructor(
    private readonly deps: OcrSchedulerDeps<Frame>,
    settings: Partial<OcrSchedulerSettings> = {},
  ) {
    this.settings = {
      ...DEFAULT_OCR_SCHEDULER_SETTINGS,
      ...settings,
    };
    this.settings.stableObservations = Math.max(
      2,
      Math.floor(this.settings.stableObservations) || 2,
    );
    this.intervalMs = this.settings.pollIntervalMs;
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) =>
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.sceneScanner = new SceneScanner<Frame>({
      boxTolerancePx: this.settings.boxTolerancePx,
      stableObservations: this.settings.stableObservations,
      imageHashThreshold: this.settings.imageHashThreshold,
      maxWaitMs: this.settings.maxCandidateAgeMs,
    });
  }

  /** Resolve the active watcher for an OCR mode + capability map and sync `observerMode`. */
  syncWatcher(
    ocrMode: string,
    engines: Partial<Record<string, OcrEngineCapability>>,
    language = "ja",
  ): Watcher {
    const watcher = resolveWatcher(
      ocrMode,
      engines,
      this.settings.watcherChoice,
      language,
    );
    this.settings.observerMode = observerModeOf(watcher);
    return watcher;
  }

  updateSettings(patch: Partial<OcrSchedulerSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.settings.stableObservations = Math.max(
      2,
      Math.floor(this.settings.stableObservations) || 2,
    );
    this.sceneScanner.updateOptions({
      boxTolerancePx: this.settings.boxTolerancePx,
      stableObservations: this.settings.stableObservations,
      imageHashThreshold: this.settings.imageHashThreshold,
      maxWaitMs: this.settings.maxCandidateAgeMs,
    });
    if (!this.settings.adaptivePollingEnabled) {
      this.intervalMs = this.settings.pollIntervalMs;
    }
  }

  get state(): SchedulerState {
    if (this.unavailable) return "unavailable";
    if (this.suspended) return "suspended";
    if (!this.running) return "idle";
    return this.paused ? "paused" : "running";
  }

  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  get stats(): Readonly<SchedulerCounters> {
    return { ...this.counters };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    this.suspended = false;
    this.unavailable = false;
    this.errorStreak = 0;
    this.backoffUntil = 0;
    this.emit({ type: "status", state: "running", message: "Auto OCR started" });
    this.scheduleNext(0);
  }

  stop(): void {
    this.running = false;
    this.paused = false;
    this.clearTimer();
    this.emit({ type: "status", state: "idle", message: "Auto OCR stopped" });
  }

  pause(): void {
    if (!this.running) return;
    this.paused = true;
    this.clearTimer();
    this.emit({ type: "status", state: "paused", message: "Auto OCR paused" });
  }

  resume(): void {
    if (!this.running) return;
    this.paused = false;
    this.suspended = false;
    this.errorStreak = 0;
    this.backoffUntil = 0;
    this.emit({ type: "status", state: "running", message: "Auto OCR resumed" });
    this.scheduleNext(0);
  }

  /** Defer expensive recognition requests while the user is inspecting a lookup popup. */
  holdRequestsUntil(untilMs: number): void {
    this.requestHoldUntil = Math.max(this.requestHoldUntil, untilMs);
  }

  clearRequestHold(): void {
    this.requestHoldUntil = 0;
  }

  reset(): void {
    this.candidate = null;
    this.lineGate.reset();
    this.sceneScanner.reset();
    this.lastSubmittedKey = "";
    this.lastPublishedKey = "";
    this.emptyStreak = 0;
    this.quietStreak = 0;
    this.lastHash = null;
    this.imageStableCount = 0;
    this.lastImageSubmittedHash = null;
    this.lastFingerprint = null;
    this.lastObservedLines = null;
    this.shownKey = null;
    this.activeGeneration = null;
  }

  private clearTimer(): void {
    if (this.timerHandle !== null) {
      this.timers.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    this.clearTimer();
    if (!this.running || this.paused || this.suspended || this.unavailable) {
      return;
    }
    this.timerHandle = this.timers.setTimeout(() => {
      this.timerHandle = null;
      void this.tick().finally(() => {
        if (this.running && !this.paused && !this.suspended && !this.unavailable) {
          this.scheduleNext(this.intervalMs);
        }
      });
    }, Math.max(0, delayMs));
  }

  /** Execute one deterministic scheduler tick (callable directly in tests). */
  async tick(): Promise<SchedulerTickOutcome> {
    this.counters.ticks += 1;

    if (this.unavailable) return "unavailable";
    if (this.suspended || this.paused) return "paused";
    if (this.tickInFlight || this.deps.isBusy?.()) return "busy";

    const nowMs = this.now();
    if (nowMs < this.backoffUntil) {
      this.counters.backoffSkips += 1;
      return "backoff";
    }

    this.tickInFlight = true;
    try {
      this.counters.captures += 1;
      let sample: SchedulerCaptureSample<Frame>;
      try {
        sample = await this.deps.captureFrame();
      } catch (err) {
        this.recordError("capture", err, nowMs);
        return "error";
      }

      const generation = sample.generation ?? this.deps.generation?.() ?? 0;
      if (this.activeGeneration !== null && generation !== this.activeGeneration) {
        this.reset();
        this.emit({ type: "visual-invalidated", reason: "source", chars: 0 });
      }
      this.activeGeneration = generation;

      if (sample.observerUnsupported && this.settings.observerMode === "text") {
        this.unavailable = true;
        this.emit({
          type: "status",
          state: "unavailable",
          message: "No local OCR observer available",
        });
        return "unavailable";
      }

      if (sample.observerBusy || sample.observerSkipped) {
        this.tuneCadence(true);
        return "observed";
      }

      if (sample.observerError && this.settings.observerMode === "text") {
        this.recordError("observer", sample.observerError, nowMs);
        return "error";
      }

      // Image-comparison fallback mode.
      if (this.settings.observerMode === "image") {
        return await this.handleImageMode(sample, generation, nowMs);
      }

      // Text-observer mode.
      const obs = sample.observation;
      if (!obs) {
        this.recordError("observer", "Observer returned no observation", nowMs);
        return "error";
      }

      // Byte-identical pixel fingerprint suppresses observer jitter.
      if (
        sample.contentFingerprint &&
        this.lastFingerprint === sample.contentFingerprint &&
        this.candidate
      ) {
        this.candidate.count += 1;
        this.quietStreak += 1;
        this.tuneCadence(false);
        return await this.maybeFlushCandidate(generation, nowMs);
      }
      this.lastFingerprint = sample.contentFingerprint ?? null;

      return await this.handleTextObservation(sample, obs, generation, nowMs);
    } finally {
      this.tickInFlight = false;
    }
  }

  private async handleImageMode(
    sample: SchedulerCaptureSample<Frame>,
    generation: number,
    nowMs: number,
  ): Promise<SchedulerTickOutcome> {
    const hash = sample.hash ?? null;
    if (!hash) {
      this.tuneCadence(false);
      return "observed";
    }
    this.counters.observations += 1;
    if (
      this.lastImageSubmittedHash &&
      hammingDistance(this.lastImageSubmittedHash, hash) <=
        this.settings.imageHashThreshold
    ) {
      this.lastHash = hash;
      this.quietStreak += 1;
      this.tuneCadence(false);
      return "observed";
    }
    if (
      this.lastHash &&
      hammingDistance(this.lastHash, hash) <= this.settings.imageHashThreshold
    ) {
      this.imageStableCount += 1;
    } else {
      this.imageStableCount = 1;
    }
    this.lastHash = hash;

    if (this.imageStableCount >= this.settings.stableObservations) {
      if (!this.canSendRequest(nowMs)) {
        this.counters.spacingDeferrals += 1;
        return "deferred";
      }
      this.lastImageSubmittedHash = hash;
      return await this.runRecognition(sample.frame, generation, "image-settled", nowMs);
    }
    this.tuneCadence(true);
    return "observed";
  }

  private async handleTextObservation(
    sample: SchedulerCaptureSample<Frame>,
    obs: Observation,
    generation: number,
    nowMs: number,
  ): Promise<SchedulerTickOutcome> {
    this.counters.observations += 1;
    this.errorStreak = 0;

    const sKey = stabilityKey(obs.text);
    const prevKey = this.candidate?.key ?? null;
    const relation = classify(prevKey, sKey);
    const layout = layoutSignature(obs.lines);

    const sceneDecision = this.sceneScanner.observe({
      lines: obs.lines,
      frame: sample.frame,
      hash: sample.hash,
      nowMs,
    });

    if (relation === "empty") {
      this.counters.emptyObservations += 1;
      this.emptyStreak += 1;
      if (this.shownKey !== null) {
        this.shownKey = null;
        this.emit({ type: "visual-invalidated", reason: "empty", chars: 0 });
      }
      if (this.emptyStreak >= this.settings.emptyObservationsToClear) {
        this.lastSubmittedKey = "";
        this.lastPublishedKey = "";
        this.candidate = null;
        this.lineGate.reset();
      }
      this.emit({
        type: "observation",
        relation,
        stable: 0,
        chars: 0,
        layout,
      });

      if (sceneDecision.kind === "rescue" && this.canSendRequest(nowMs)) {
        this.counters.rescues += 1;
        return await this.runRecognition(sceneDecision.frame, generation, "rescue", nowMs);
      }
      if (sceneDecision.kind === "blind" && this.canSendRequest(nowMs)) {
        this.counters.blindRequests += 1;
        const outcome = await this.runRecognition(sceneDecision.frame, generation, "blind", nowMs);
        return outcome;
      }

      this.tuneCadence(false);
      return "observed";
    }

    this.emptyStreak = 0;

    const perLineReady = this.lineGate.observe(
      obs.lines,
      this.settings.boxTolerancePx,
      this.settings.stableObservations,
    );

    if (relation === "identical" && this.candidate) {
      this.candidate.count += 1;
      this.candidate.frame = sample.frame;
      this.candidate.lines = obs.lines;
      this.candidate.text = obs.text;
      this.quietStreak += 1;
    } else if (isEvolving(relation) && this.candidate) {
      this.candidate = {
        key: sKey,
        text: obs.text,
        lines: obs.lines,
        frame: sample.frame,
        generation,
        count: 1,
        runStartedAt: this.candidate.runStartedAt,
        submitted: false,
      };
      this.quietStreak = 0;
    } else {
      if (
        relation === "replacement" &&
        sameLayout(this.lastObservedLines, obs.lines, this.settings.boxTolerancePx)
      ) {
        this.counters.sameLayoutReplacements += 1;
      }
      if (this.shownKey !== null && this.shownKey !== sKey) {
        this.shownKey = null;
        this.emit({
          type: "visual-invalidated",
          reason: "changed",
          chars: sKey.length,
        });
      }
      this.candidate = {
        key: sKey,
        text: obs.text,
        lines: obs.lines,
        frame: sample.frame,
        generation,
        count: 1,
        runStartedAt: nowMs,
        submitted: false,
      };
      this.quietStreak = 0;
    }

    this.lastObservedLines = obs.lines;
    this.emit({
      type: "observation",
      relation,
      stable: this.candidate.count,
      chars: sKey.length,
      layout,
    });

    const settledByLineGate = perLineReady && !this.candidate.submitted;
    const outcome = await this.maybeFlushCandidate(
      generation,
      nowMs,
      settledByLineGate || sceneDecision.kind === "settled",
    );
    this.tuneCadence(this.quietStreak < 2);
    return outcome;
  }

  private async maybeFlushCandidate(
    generation: number,
    nowMs: number,
    fastPathReady = false,
  ): Promise<SchedulerTickOutcome> {
    if (!this.candidate || this.candidate.submitted) {
      return "observed";
    }
    const ageMs = nowMs - this.candidate.runStartedAt;
    const settled =
      this.candidate.count >= this.settings.stableObservations || fastPathReady;
    const maxWaitReached = ageMs >= this.settings.maxCandidateAgeMs;

    if (!settled && !maxWaitReached) {
      return "observed";
    }

    const idKey = identityKey(this.candidate.text);
    if (idKey !== "" && idKey === this.lastSubmittedKey) {
      this.candidate.submitted = true;
      this.counters.suppressedDuplicateSubmission += 1;
      return "observed";
    }

    if (!this.canSendRequest(nowMs)) {
      this.counters.spacingDeferrals += 1;
      return "deferred";
    }

    const reason: SchedulerResultInfo["reason"] = settled ? "settled" : "max-wait";
    this.candidate.submitted = true;
    this.lastSubmittedKey = idKey;
    const linesToCover = this.candidate.lines;
    const outcome = await this.runRecognition(
      this.candidate.frame,
      generation,
      reason,
      nowMs,
    );
    if (outcome === "requested") {
      this.lineGate.cover(linesToCover);
      this.sceneScanner.markRecognized(linesToCover);
      this.shownKey = this.candidate.key;
    } else {
      // Allow retry after backoff on recognition failure.
      this.candidate.submitted = false;
      this.lastSubmittedKey = "";
    }
    return outcome;
  }

  private canSendRequest(nowMs: number): boolean {
    if (nowMs < this.requestHoldUntil) return false;
    return nowMs - this.lastRequestAt >= this.settings.minRequestSpacingMs;
  }

  private async runRecognition(
    frame: Frame,
    generation: number,
    reason: SchedulerResultInfo["reason"],
    nowMs: number,
  ): Promise<SchedulerTickOutcome> {
    this.counters.requests += 1;
    this.lastRequestAt = nowMs;
    this.emit({ type: "request", reason });

    let result: SchedulerOcrResult | null;
    try {
      result = await this.deps.recognize(frame);
    } catch (err) {
      this.recordError("recognize", err, nowMs);
      return "error";
    }

    this.errorStreak = 0;
    if (!result || !result.fullText.trim()) {
      if (reason === "blind") {
        this.sceneScanner.recordBlindEmpty(nowMs);
      }
      return "requested";
    }

    const resultId = identityKey(result.fullText);
    const publish = resultId !== "" && resultId !== this.lastPublishedKey;
    if (publish) {
      this.lastPublishedKey = resultId;
      this.counters.published += 1;
    } else {
      this.counters.refreshedWithoutPublishing += 1;
      this.counters.suppressedDuplicatePublication += 1;
    }

    await this.deps.onResult(result, frame, { publish, reason, generation });
    this.emit({
      type: "result",
      published: publish,
      reason,
      chars: resultId.length,
    });
    return "requested";
  }

  private tuneCadence(active: boolean): void {
    if (!this.settings.adaptivePollingEnabled) {
      this.intervalMs = this.settings.pollIntervalMs;
      return;
    }
    this.intervalMs = active
      ? this.settings.adaptivePollMinMs
      : this.settings.adaptivePollMaxMs;
  }

  private recordError(
    stage: "capture" | "observer" | "recognize",
    err: unknown,
    nowMs: number,
  ): void {
    this.counters.errors += 1;
    this.errorStreak += 1;
    const backoffMs = Math.min(
      this.settings.maxErrorBackoffMs,
      this.settings.errorBackoffMs * 2 ** Math.max(0, this.errorStreak - 1),
    );
    this.backoffUntil = nowMs + backoffMs;
    const message = err instanceof Error ? err.message : String(err);
    this.emit({ type: "error", stage, message, backoffMs });

    if (this.errorStreak >= this.settings.maxConsecutiveErrors) {
      this.suspended = true;
      this.clearTimer();
      this.emit({
        type: "status",
        state: "suspended",
        message: `Auto OCR suspended after ${this.errorStreak} consecutive errors: ${message}`,
      });
    }
  }

  private emit(event: SchedulerEvent): void {
    this.deps.onEvent?.(event);
  }
}
