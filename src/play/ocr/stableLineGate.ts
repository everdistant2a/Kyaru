/**
 * Per-line stability gate ported from KimochiApp/kimochi (`ui/stable-line-gate.ts`).
 *
 * Tracks readiness per line independently so unrelated moving text (e.g. a HUD clock
 * or scrolling ticker) cannot reset a stable menu item or dialogue line's settle clock.
 */
import { currentLines, type ObservedLine } from "./observation";

export class StableLineGate {
  private previous: Array<{ line: ObservedLine; count: number }> = [];
  private covered: ObservedLine[] = [];
  private missing = new Map<ObservedLine, number>();

  /**
   * Record an observation and return `true` if at least one uncovered line has been
   * observed unchanged for `required` consecutive ticks within `tolerance` pixels.
   */
  observe(lines: ObservedLine[], tolerance: number, required: number): boolean {
    const minRequired = Math.max(1, Math.floor(required));
    this.covered = this.covered.filter((line) => {
      if (currentLines([line], lines, tolerance).length > 0) {
        this.missing.delete(line);
        return true;
      }
      const count = (this.missing.get(line) ?? 0) + 1;
      if (count >= 2) {
        this.missing.delete(line);
        return false;
      }
      this.missing.set(line, count);
      return true;
    });

    this.previous = lines.map((line) => {
      const old = this.previous.find(
        (entry) => currentLines([line], [entry.line], tolerance).length > 0,
      );
      return { line, count: (old?.count ?? 0) + 1 };
    });

    return this.previous.some(
      ({ line, count }) =>
        count >= minRequired &&
        currentLines([line], this.covered, tolerance).length === 0,
    );
  }

  /** Mark lines as already recognized/covered so they do not re-trigger recognition. */
  cover(lines: ObservedLine[] | null): void {
    this.covered = lines ? [...lines] : [];
    this.missing.clear();
  }

  /** Current uncovered lines that have reached `required` consecutive observations. */
  readyLines(tolerance: number, required: number): ObservedLine[] {
    const minRequired = Math.max(1, Math.floor(required));
    return this.previous
      .filter(
        ({ line, count }) =>
          count >= minRequired &&
          currentLines([line], this.covered, tolerance).length === 0,
      )
      .map(({ line }) => line);
  }

  reset(): void {
    this.previous = [];
    this.missing.clear();
    this.covered = [];
  }
}
