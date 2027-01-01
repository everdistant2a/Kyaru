/**
 * Pure observation comparison and perceptual-hash helpers ported from
 * KimochiApp/kimochi (`ui/observation.ts`, `ui/current-lines.ts`, `ui/dhash.ts`).
 *
 * Two normalizations are kept strictly separate:
 * - `stabilityKey`: drops whitespace and sentence-furniture punctuation so
 *   observer jitter on `。` / `、` / `…` cannot prevent settling.
 * - `identityKey`: preserves punctuation and folds compatibility forms +
 *   whitespace runs so `はい` and `はい？` remain distinct.
 */

export interface TextBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ObservedLine {
  text: string;
  box: TextBox;
  /** Optional per-cell ink contrast profile along the line. */
  ink?: number[];
}

export interface Observation {
  text: string;
  lines: ObservedLine[];
  durationMs?: number;
}

function fold(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, "");
}

const PUNCTUATION_NOISE =
  /[\u3001\u3002\u30FB\u2026\u2025\u300C\u300D\u300E\u300F\u3010\u3011\u3014\u3015\u3008\u3009\u300A\u300B\u301C\uFF5E\u2015\u2014\u2013\u2019\u2018\u201C\u201D,.:;!?'"`()[\]{}]/gu;

export function stabilityKey(text: string): string {
  return fold(text).replace(PUNCTUATION_NOISE, "");
}

export function identityKey(text: string): string {
  return fold(text);
}

export function isEmptyText(text: string): boolean {
  return stabilityKey(text) === "";
}

export type Relation =
  | "identical"
  | "growth"
  | "shrink"
  | "evolving"
  | "replacement"
  | "empty"
  | "first";

export interface RelationOptions {
  minCommonPrefix: number;
  tailJitter: number;
}

export const DEFAULT_RELATION_OPTIONS: RelationOptions = {
  minCommonPrefix: 3,
  tailJitter: 1,
};

export function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

export function classify(
  previous: string | null,
  next: string,
  options: RelationOptions = DEFAULT_RELATION_OPTIONS,
): Relation {
  if (next === "") return "empty";
  if (previous === null || previous === "") return "first";
  if (previous === next) return "identical";
  if (next.startsWith(previous)) return "growth";
  if (previous.startsWith(next)) return "shrink";
  const shared = commonPrefixLength(previous, next);
  const shorter = Math.min(previous.length, next.length);
  const longer = Math.max(previous.length, next.length);
  const grew = longer > shorter;
  if (
    grew &&
    shared >= options.minCommonPrefix &&
    shorter - shared <= options.tailJitter
  ) {
    return "evolving";
  }
  return "replacement";
}

export function isEvolving(relation: Relation): boolean {
  return (
    relation === "growth" || relation === "shrink" || relation === "evolving"
  );
}

export function boxesOverlap(
  a: TextBox,
  b: TextBox,
  tolerance: number,
): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

export function sameLayout(
  a: ObservedLine[] | null,
  b: ObservedLine[] | null,
  tolerance: number,
): boolean {
  if (!a || !b || a.length === 0 || a.length !== b.length) return false;
  return a.every((line, index) => boxesOverlap(line.box, b[index].box, tolerance));
}

export function unionBox(
  lines: ObservedLine[] | null | undefined,
): TextBox | null {
  if (!lines || lines.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { box } of lines) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function layoutSignature(
  lines: ObservedLine[] | null | undefined,
  grid = 8,
): string {
  const union = unionBox(lines);
  if (!union) return "none";
  const snap = (value: number): number => Math.round(value / grid) * grid;
  return `${lines?.length ?? 0}@${snap(union.x)},${snap(union.y)},${snap(union.width)}x${snap(union.height)}`;
}

/** Keep only independently verified lines; never fuzzy-match their text. */
export function currentLines(
  before: ObservedLine[] | null,
  now: ObservedLine[] | null,
  tolerance: number,
): ObservedLine[] {
  return (before ?? []).filter(
    (line) =>
      identityKey(line.text) !== "" &&
      (now ?? []).some(
        (next) =>
          identityKey(line.text) === identityKey(next.text) &&
          boxesOverlap(line.box, next.box, tolerance),
      ),
  );
}

/** A nonblank first-pass miss needs confirmation (2 misses) before disappearing. */
export function confirmedCurrentLines(
  before: ObservedLine[] | null,
  now: ObservedLine[] | null,
  tolerance: number,
  misses: Map<ObservedLine, number>,
): ObservedLine[] {
  const verified = new Set(currentLines(before, now, tolerance));
  return (before ?? []).filter((line) => {
    if (verified.has(line)) {
      misses.delete(line);
      return true;
    }
    const count = (misses.get(line) ?? 0) + 1;
    if (count >= 2) {
      misses.delete(line);
      return false;
    }
    misses.set(line, count);
    return true;
  });
}

/** Differing bits between two hex perceptual hashes. */
export function hammingDistance(hash1: string, hash2: string): number {
  if (hash1.length !== hash2.length || hash1.length === 0) return Infinity;
  let distance = 0;
  for (let i = 0; i < hash1.length; i += 1) {
    let xor = parseInt(hash1[i], 16) ^ parseInt(hash2[i], 16);
    if (Number.isNaN(xor)) return Infinity;
    while (xor) {
      distance += 1;
      xor &= xor - 1;
    }
  }
  return distance;
}
