import { getExtraDataEntry } from "../library/extraData";
import { inferDefaultCategoryFromSubcategory } from "../library/mediaCategoryDefaults";
import { extractSeriesStem } from "../reader/epub/bookshelfGrouping";
import type {
  AppServices,
  MediaCategory,
  Series,
  Tag,
  Unit,
  UnitKind,
  Work,
  WorkDetail,
  WorkSummary,
} from "../services/types";
import { extractJitenDeckId } from "./providers/jiten";
import type { FieldProvenance, ProposedMetadata, ProposedUnit } from "./types";

export type JitenVolumeMatchReason =
  | "linked_deck"
  | "volume_number"
  | "part_label"
  | "title_match";

export interface JitenVolumeAlignmentRow {
  unit: ProposedUnit;
  matchedWorkUid: string | null;
  matchReason: JitenVolumeMatchReason | null;
  suggestedSeriesOrder: number;
  suggestedSeriesLabel: string;
  suggestedWorkTitle: string;
}

export interface JitenSingleWorkMatch {
  unit: ProposedUnit;
  matchReason: JitenVolumeMatchReason;
  suggestedSeriesOrder: number;
  suggestedSeriesLabel: string;
}

const JP_PART_LABELS = new Set([
  "上",
  "中",
  "下",
  "前編",
  "後編",
  "中編",
  "前篇",
  "後篇",
]);

function normalizeCompareKey(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /[\s\u3000\-–—−－:：〜~～・/／,、._!?！？「」『』()（）[\]【】〈〉《》]+/g,
      "",
    );
}

function stripLeadingStem(fullTitle: string, seriesTitle: string): string {
  const trimmedFull = fullTitle.trim();
  const trimmedSeries = seriesTitle.trim();
  if (!trimmedFull || !trimmedSeries) return trimmedFull;

  const fullChars = Array.from(trimmedFull);
  const seriesChars = Array.from(trimmedSeries);
  if (fullChars.length <= seriesChars.length) return "";

  for (let i = 0; i < seriesChars.length; i += 1) {
    if (
      fullChars[i].normalize("NFKC").toLowerCase() !==
      seriesChars[i].normalize("NFKC").toLowerCase()
    ) {
      return trimmedFull;
    }
  }
  return fullChars
    .slice(seriesChars.length)
    .join("")
    .replace(/^[\s\u3000\-–—−－:：〜~～・/／,、_]+/u, "")
    .trim();
}

function parseNumericLabel(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const direct = Number(trimmed);
    return Number.isFinite(direct) ? direct : null;
  }
  const stem = extractSeriesStem(`Series ${trimmed}`);
  if (stem.volumeLabel && /^\d+(?:\.\d+)?$/.test(stem.volumeLabel)) {
    const n = Number(stem.volumeLabel);
    return Number.isFinite(n) ? n : null;
  }
  const match = /(\d+(?:\.\d+)?)/.exec(trimmed);
  if (match) {
    const n = Number(match[1]);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function formatVolumeSeriesLabel(
  rawLabel: string | null | undefined,
  fallbackOrder: number,
  unitKind: UnitKind = "volume",
): string {
  const trimmed = (rawLabel ?? "").trim();
  const prefix =
    unitKind === "chapter"
      ? "Ch."
      : unitKind === "episode"
        ? "Ep."
        : unitKind === "route"
          ? "Route"
          : unitKind === "part"
            ? "Part"
            : "Vol.";

  if (!trimmed) {
    return `${prefix} ${fallbackOrder}`;
  }
  if (/^(?:vol(?:ume)?\.?|ch(?:apter)?\.?|ep(?:isode)?\.?|route|part|第)/i.test(trimmed)) {
    return trimmed;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return `${prefix} ${trimmed}`;
  }
  return trimmed;
}

/**
 * Produces an unambiguous standalone Work title for an individual Jiten child volume.
 * Many Jiten child sub-decks are titled generically (`"Volume 1"`, `"第1巻"`, `"1"`, or a bare arc subtitle).
 * Prefixing the parent series title prevents cross-series SQLite `UNIQUE(title, variant)` collisions
 * while keeping volume titles already prefixed with the series stem untouched.
 */
export function formatJitenVolumeWorkTitle(
  seriesTitle: string,
  rawUnitTitle: string,
  volumeNumberLabel: string,
): string {
  const cleanSeries = seriesTitle.trim();
  const cleanUnit = rawUnitTitle.trim();
  const cleanNum = volumeNumberLabel.trim();

  if (!cleanSeries) {
    return cleanUnit || (cleanNum ? `Vol. ${cleanNum}` : "Volume");
  }
  if (!cleanUnit) {
    return cleanNum ? `${cleanSeries} ${cleanNum}` : cleanSeries;
  }

  const normSeries = normalizeCompareKey(cleanSeries);
  const normUnit = normalizeCompareKey(cleanUnit);
  if (normSeries && normUnit.startsWith(normSeries)) {
    return cleanUnit;
  }

  // Also check against the series title's own base stem (e.g. if seriesTitle has a subtitle after `～`)
  const baseSeriesStem = extractSeriesStem(cleanSeries).stem.trim();
  const shortSeriesBeforeWave = cleanSeries.split(/[〜~～]/)[0]?.trim() ?? "";
  for (const prefixCandidate of [baseSeriesStem, shortSeriesBeforeWave]) {
    const normPrefix = normalizeCompareKey(prefixCandidate);
    if (normPrefix.length >= 3 && normUnit.startsWith(normPrefix)) {
      return cleanUnit;
    }
  }

  // Bare numbers ("1", "02") or generic volume markers ("Volume 1", "Vol. 2", "第3巻")
  if (/^\d+(?:\.\d+)?$/.test(cleanUnit)) {
    return `${cleanSeries} ${cleanUnit}`;
  }
  return `${cleanSeries} ${cleanUnit}`;
}

interface WorkVolumeSignal {
  workUid: string;
  inTargetSeries: boolean;
  linkedJitenDeckId: string | null;
  numericOrder: number | null;
  partLabel: string | null;
  normTitle: string;
  normSubtitle: string;
}

function buildWorkSignal(
  work: Pick<
    Work,
    "uid" | "title" | "seriesUid" | "seriesOrder" | "seriesLabel" | "extraData"
  >,
  seriesTitle: string,
  targetSeriesUid?: string | null,
  units?: Unit[],
): WorkVolumeSignal {
  const sourceJiten = getExtraDataEntry(work.extraData, "Source (Jiten)")?.value;
  const linkedJitenDeckId = sourceJiten ? extractJitenDeckId(sourceJiten) : null;

  const titleStem = extractSeriesStem(work.title);
  const labelStem = work.seriesLabel ? extractSeriesStem(`Series ${work.seriesLabel}`) : null;

  let numericOrder: number | null = null;
  if (typeof work.seriesOrder === "number" && Number.isFinite(work.seriesOrder)) {
    numericOrder = work.seriesOrder;
  } else if (work.seriesLabel?.trim()) {
    numericOrder = parseNumericLabel(work.seriesLabel);
  }
  if (numericOrder === null && titleStem.volumeLabel !== null) {
    numericOrder = parseNumericLabel(titleStem.volumeLabel);
  }
  if (numericOrder === null && units && units.length === 1) {
    const u = units[0];
    const unitTitleStem = extractSeriesStem(u.title);
    if (unitTitleStem.volumeLabel !== null) {
      numericOrder = parseNumericLabel(unitTitleStem.volumeLabel);
    } else if (u.numberLabel.trim() && u.numberLabel.trim() !== "1") {
      numericOrder = parseNumericLabel(u.numberLabel);
    }
  }

  let partLabel: string | null = null;
  for (const candidate of [
    work.seriesLabel?.trim() ?? "",
    labelStem?.volumeLabel ?? "",
    titleStem.volumeLabel ?? "",
  ]) {
    if (JP_PART_LABELS.has(candidate)) {
      partLabel = candidate;
      break;
    }
  }

  const subtitle = stripLeadingStem(work.title, seriesTitle);
  return {
    workUid: work.uid,
    inTargetSeries: Boolean(targetSeriesUid && work.seriesUid === targetSeriesUid),
    linkedJitenDeckId,
    numericOrder,
    partLabel,
    normTitle: normalizeCompareKey(work.title),
    normSubtitle: normalizeCompareKey(subtitle),
  };
}

interface UnitVolumeSignal {
  unit: ProposedUnit;
  deckId: string | null;
  numericOrder: number;
  partLabel: string | null;
  suggestedSeriesLabel: string;
  suggestedWorkTitle: string;
  normFullTitle: string;
  normRawTitle: string;
  normSubtitle: string;
}

function buildUnitSignal(unit: ProposedUnit, seriesTitle: string): UnitVolumeSignal {
  const deckId =
    unit.externalId?.trim() ||
    (unit.sourceUrl ? extractJitenDeckId(unit.sourceUrl) : null);
  const directTitleStem = extractSeriesStem(unit.title);
  const titleStem =
    directTitleStem.volumeLabel !== null
      ? directTitleStem
      : extractSeriesStem(`Series ${unit.title}`);

  const parsedFromTitle =
    titleStem.volumeLabel !== null ? parseNumericLabel(titleStem.volumeLabel) : null;
  const parsedFromInferred =
    typeof unit.inferredVolumeOrder === "number" &&
    Number.isFinite(unit.inferredVolumeOrder)
      ? unit.inferredVolumeOrder
      : parseNumericLabel(unit.numberLabel);
  const numericOrder = parsedFromTitle ?? parsedFromInferred ?? unit.sortIndex;

  let partLabel: string | null = null;
  for (const candidate of [
    titleStem.volumeLabel ?? "",
    unit.inferredVolumeLabel ?? "",
  ]) {
    if (JP_PART_LABELS.has(candidate)) {
      partLabel = candidate;
      break;
    }
  }

  const rawLabel =
    partLabel ??
    titleStem.volumeLabel ??
    unit.inferredVolumeLabel ??
    unit.numberLabel ??
    String(numericOrder);
  const suggestedSeriesLabel = formatVolumeSeriesLabel(
    rawLabel,
    numericOrder,
    unit.unitKind,
  );
  const suggestedWorkTitle = formatJitenVolumeWorkTitle(
    seriesTitle,
    unit.title,
    unit.numberLabel || String(numericOrder),
  );
  const subtitle = stripLeadingStem(unit.title, seriesTitle);

  return {
    unit,
    deckId,
    numericOrder,
    partLabel,
    suggestedSeriesLabel,
    suggestedWorkTitle,
    normFullTitle: normalizeCompareKey(suggestedWorkTitle),
    normRawTitle: normalizeCompareKey(unit.title),
    normSubtitle: normalizeCompareKey(subtitle),
  };
}

function scoreUnitWorkMatch(
  u: UnitVolumeSignal,
  w: WorkVolumeSignal,
): { score: number; reason: JitenVolumeMatchReason } | null {
  const seriesBonus = w.inTargetSeries ? 10 : 0;

  if (u.deckId && w.linkedJitenDeckId && u.deckId === w.linkedJitenDeckId) {
    return { score: 1000 + seriesBonus, reason: "linked_deck" };
  }

  if (
    w.numericOrder !== null &&
    Math.abs(w.numericOrder - u.numericOrder) < 1e-6
  ) {
    const titleExact =
      w.normTitle === u.normFullTitle || w.normTitle === u.normRawTitle ? 5 : 0;
    return {
      score: 800 + seriesBonus + titleExact,
      reason: "volume_number",
    };
  }

  if (u.partLabel && w.partLabel && u.partLabel === w.partLabel) {
    return { score: 700 + seriesBonus, reason: "part_label" };
  }

  if (
    w.normTitle &&
    (w.normTitle === u.normFullTitle ||
      (u.normRawTitle.length >= 3 && w.normTitle === u.normRawTitle) ||
      (w.normSubtitle.length >= 3 &&
        u.normSubtitle.length >= 3 &&
        w.normSubtitle === u.normSubtitle))
  ) {
    return { score: 600 + seriesBonus, reason: "title_match" };
  }

  return null;
}

/**
 * Aligns Jiten child sub-decks (`proposed.units`) one-to-one against existing
 * Series member Volume Works (and optional matching unlinked library works).
 */
export function matchJitenUnitsToWorks(
  proposed: ProposedMetadata,
  candidateWorks: WorkSummary[],
  options?: {
    seriesTitle?: string;
    targetSeriesUid?: string | null;
  },
): JitenVolumeAlignmentRow[] {
  const seriesTitle =
    options?.seriesTitle?.trim() ||
    proposed.title?.trim() ||
    getExtraDataEntry(proposed.extraData, "Series")?.value?.trim() ||
    "";

  const unitSignals = proposed.units.map((u) => buildUnitSignal(u, seriesTitle));
  const workSignals = candidateWorks.map((w) =>
    buildWorkSignal(w, seriesTitle, options?.targetSeriesUid),
  );

  interface ScoredEdge {
    unitIdx: number;
    workUid: string;
    score: number;
    reason: JitenVolumeMatchReason;
  }

  const edges: ScoredEdge[] = [];
  unitSignals.forEach((uSig, unitIdx) => {
    for (const wSig of workSignals) {
      const match = scoreUnitWorkMatch(uSig, wSig);
      if (match) {
        edges.push({
          unitIdx,
          workUid: wSig.workUid,
          score: match.score,
          reason: match.reason,
        });
      }
    }
  });

  edges.sort((a, b) => b.score - a.score || a.unitIdx - b.unitIdx);

  const assignedUnits = new Map<
    number,
    { workUid: string; reason: JitenVolumeMatchReason }
  >();
  const usedWorks = new Set<string>();

  for (const edge of edges) {
    if (assignedUnits.has(edge.unitIdx) || usedWorks.has(edge.workUid)) {
      continue;
    }
    assignedUnits.set(edge.unitIdx, {
      workUid: edge.workUid,
      reason: edge.reason,
    });
    usedWorks.add(edge.workUid);
  }

  return unitSignals.map((uSig, idx) => {
    const match = assignedUnits.get(idx);
    return {
      unit: uSig.unit,
      matchedWorkUid: match?.workUid ?? null,
      matchReason: match?.reason ?? null,
      suggestedSeriesOrder: uSig.numericOrder,
      suggestedSeriesLabel: uSig.suggestedSeriesLabel,
      suggestedWorkTitle: uSig.suggestedWorkTitle,
    };
  });
}

/**
 * Determines whether an existing `WorkDetail` looks like a single-volume entry
 * (rather than a multi-volume container work) and finds its matching Jiten child volume.
 */
export function findBestJitenUnitForWork(
  proposed: ProposedMetadata,
  existing: WorkDetail,
): JitenSingleWorkMatch | null {
  if (proposed.provider !== "jiten" || proposed.units.length < 2) {
    return null;
  }

  // If the existing work already holds multiple volume units, it's acting as a
  // multi-unit container work rather than an individual volume card.
  const volumeUnits = existing.units.filter((u) => u.unitKind === "volume");
  if (volumeUnits.length >= 2 && !existing.work.seriesUid) {
    return null;
  }

  const seriesTitle =
    existing.work.seriesTitle?.trim() ||
    proposed.title?.trim() ||
    extractSeriesStem(existing.work.title).stem ||
    existing.work.title;

  const wSig = buildWorkSignal(
    existing.work,
    seriesTitle,
    existing.work.seriesUid,
    existing.units,
  );

  let best: {
    uSig: UnitVolumeSignal;
    score: number;
    reason: JitenVolumeMatchReason;
  } | null = null;

  for (const unit of proposed.units) {
    const uSig = buildUnitSignal(unit, seriesTitle);
    const match = scoreUnitWorkMatch(uSig, wSig);
    if (match && (!best || match.score > best.score)) {
      best = { uSig, score: match.score, reason: match.reason };
    }
  }

  if (!best) return null;
  return {
    unit: best.uSig.unit,
    matchReason: best.reason,
    suggestedSeriesOrder: best.uSig.numericOrder,
    suggestedSeriesLabel: best.uSig.suggestedSeriesLabel,
  };
}

/**
 * Projects a single Jiten child `ProposedUnit` from a parent Series deck into
 * a standalone `ProposedMetadata` payload for that individual Volume Work.
 */
export function projectJitenUnitAsVolumeMetadata(
  parentProposed: ProposedMetadata,
  unit: ProposedUnit,
  seriesTitleOverride?: string,
): ProposedMetadata {
  const seriesTitle =
    seriesTitleOverride?.trim() ||
    parentProposed.title?.trim() ||
    getExtraDataEntry(parentProposed.extraData, "Series")?.value?.trim() ||
    "";

  const uSig = buildUnitSignal(unit, seriesTitle);
  const fieldSources: Record<string, FieldProvenance> = {};
  const extraData: Record<string, string> = {};

  // Inherit series-wide release/difficulty only when the child sub-deck lacks its own
  if (unit.extraData) {
    Object.assign(extraData, unit.extraData);
  }
  if (seriesTitle) {
    extraData["Series"] = seriesTitle;
    fieldSources["extra:Series"] = "entireSeries";
  }
  if (!extraData["Jiten Difficulty"] && parentProposed.extraData["Jiten Difficulty"]) {
    extraData["Jiten Difficulty"] = parentProposed.extraData["Jiten Difficulty"];
    fieldSources["extra:Jiten Difficulty"] = "entireSeries";
  }
  if (!extraData["Release Date"] && parentProposed.extraData["Release Date"]) {
    extraData["Release Date"] = parentProposed.extraData["Release Date"];
    fieldSources["extra:Release Date"] = "entireSeries";
  }

  const resolvedSourceUrl = unit.sourceUrl || parentProposed.sourceUrl;
  extraData["Source (Jiten)"] = resolvedSourceUrl;
  if (unit.sourceUrl && parentProposed.sourceUrl && unit.sourceUrl !== parentProposed.sourceUrl) {
    extraData["Jiten Parent Deck"] = parentProposed.sourceUrl;
  }

  const coverUrl = unit.coverUrl || parentProposed.coverUrl;
  if (!unit.coverUrl && parentProposed.coverUrl) {
    fieldSources.cover = "entireSeries";
  }
  if (parentProposed.description) {
    fieldSources.description = "entireSeries";
  }

  return {
    provider: parentProposed.provider,
    providerLabel: parentProposed.providerLabel,
    sourceKey: parentProposed.sourceKey,
    sourceUrl: resolvedSourceUrl,
    title: uSig.suggestedWorkTitle,
    category: parentProposed.category,
    subcategory: parentProposed.subcategory,
    language: parentProposed.language ?? "Japanese",
    description: parentProposed.description,
    coverUrl,
    coverHeaders: parentProposed.coverHeaders,
    characterCountTarget: unit.characterCount > 0 ? unit.characterCount : undefined,
    unitCountTarget: 1,
    extraData,
    tags: parentProposed.tags,
    units: [],
    fieldSources,
  };
}

export type JitenRowAction =
  | { kind: "existing"; workUid: string }
  | { kind: "create" }
  | { kind: "skip" };

export interface ApplyJitenSeriesSyncOptions {
  services: AppServices;
  proposed: ProposedMetadata;
  existingSeries?: Series | null;
  newSeriesTitle?: string;
  newSeriesVariant?: string;
  existingWorks: WorkSummary[];
  existingTags?: Tag[];
  rows: Array<{
    alignment: JitenVolumeAlignmentRow;
    action: JitenRowAction;
  }>;
  updateSeriesMetadata: boolean;
  syncCharacterCounts: boolean;
  downloadVolumeCovers: boolean;
  overwriteExistingCovers: boolean;
  overwriteVolumeTitles: boolean;
  onProgress?: (completedSteps: number, totalSteps: number) => void;
}

export interface ApplyJitenSeriesSyncResult {
  series: Series;
  updatedWorkUids: string[];
  createdWorkUids: string[];
}

function resolveCanonicalCategory(proposed: ProposedMetadata): MediaCategory {
  if (proposed.subcategory) {
    const inferred = inferDefaultCategoryFromSubcategory(proposed.subcategory);
    if (inferred) return inferred;
  }
  return proposed.category ?? "Reading";
}

function allocateUniqueWorkTitle(
  desiredTitle: string,
  variant: string,
  labelHint: string,
  takenLowerKeys: Set<string>,
): string {
  const normVariant = variant.trim().toLowerCase();
  const keyFor = (t: string) => `${t.trim().toLowerCase()}::${normVariant}`;

  const base = desiredTitle.trim() || "Volume";
  if (!takenLowerKeys.has(keyFor(base))) {
    takenLowerKeys.add(keyFor(base));
    return base;
  }

  const hint = labelHint.trim();
  if (hint) {
    const withHint = `${base} (${hint})`;
    if (!takenLowerKeys.has(keyFor(withHint))) {
      takenLowerKeys.add(keyFor(withHint));
      return withHint;
    }
  }

  let seq = 2;
  while (true) {
    const candidate = `${base} (${seq})`;
    if (!takenLowerKeys.has(keyFor(candidate))) {
      takenLowerKeys.add(keyFor(candidate));
      return candidate;
    }
    seq += 1;
  }
}

/**
 * Applies a Jiten parent series deck across a `Series` and its mapped Volume `Work`s
 * (enriching existing volume works in place and/or creating clean individual volume works).
 */
export async function applyJitenSeriesVolumeSync(
  opts: ApplyJitenSeriesSyncOptions,
): Promise<ApplyJitenSeriesSyncResult> {
  const {
    services,
    proposed,
    existingWorks,
    rows,
    updateSeriesMetadata,
    syncCharacterCounts,
    downloadVolumeCovers,
    overwriteExistingCovers,
    overwriteVolumeTitles,
    onProgress,
  } = opts;

  const activeRows = rows.filter((r) => r.action.kind !== "skip");
  const totalSteps = activeRows.length + 1;
  let completedSteps = 0;
  const bumpProgress = () => {
    completedSteps += 1;
    onProgress?.(Math.min(completedSteps, totalSteps), totalSteps);
  };

  // 1. Download series cover & needed per-volume covers in bounded batches of 4
  let seriesCoverSha: string | null = null;
  if (
    proposed.coverUrl &&
    (!opts.existingSeries ||
      (updateSeriesMetadata &&
        (!opts.existingSeries.coverBlobSha256 || overwriteExistingCovers)))
  ) {
    try {
      seriesCoverSha = await services.downloadAndStoreCover(
        proposed.coverUrl,
        proposed.coverHeaders,
      );
    } catch {
      seriesCoverSha = null;
    }
  }

  const workByUid = new Map(existingWorks.map((w) => [w.uid, w]));
  const unitCoverShaBySortIndex = new Map<number, string>();
  if (downloadVolumeCovers) {
    const coverQueue = activeRows.filter((r) => {
      const coverUrl = r.alignment.unit.coverUrl;
      if (!coverUrl) return false;
      if (r.action.kind === "create") return true;
      if (r.action.kind === "existing") {
        const target = workByUid.get(r.action.workUid);
        return overwriteExistingCovers || !target?.coverBlobSha256;
      }
      return false;
    });

    const BATCH_SIZE = 4;
    for (let i = 0; i < coverQueue.length; i += BATCH_SIZE) {
      const batch = coverQueue.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (r) => {
          const url = r.alignment.unit.coverUrl;
          if (!url) return;
          try {
            const sha = await services.downloadAndStoreCover(
              url,
              proposed.coverHeaders,
            );
            unitCoverShaBySortIndex.set(r.alignment.unit.sortIndex, sha);
          } catch {
            // Non-fatal: continue syncing metadata even if a cover CDN fetch fails
          }
        }),
      );
    }
  }

  // 2. Create or update the target Series
  const seriesTitle =
    opts.existingSeries?.title.trim() ||
    opts.newSeriesTitle?.trim() ||
    proposed.title?.trim() ||
    "Series";
  const seriesVariant =
    opts.existingSeries?.variant ?? opts.newSeriesVariant?.trim() ?? "";

  const seriesExtraPatch: Record<string, string> = {};
  if (proposed.sourceUrl) {
    seriesExtraPatch["Source (Jiten)"] = proposed.sourceUrl;
  }
  if (proposed.extraData["Jiten Difficulty"]) {
    seriesExtraPatch["Jiten Difficulty"] = proposed.extraData["Jiten Difficulty"];
  }
  if (proposed.extraData["Unique Words"]) {
    seriesExtraPatch["Unique Words"] = proposed.extraData["Unique Words"];
  }
  if (proposed.extraData["Unique Kanji"]) {
    seriesExtraPatch["Unique Kanji"] = proposed.extraData["Unique Kanji"];
  }
  if (proposed.extraData["Release Date"]) {
    seriesExtraPatch["Release Date"] = proposed.extraData["Release Date"];
  }

  let series: Series;
  if (opts.existingSeries) {
    const cur = opts.existingSeries;
    const nextDesc =
      updateSeriesMetadata &&
      proposed.description &&
      (!cur.description.trim() || overwriteVolumeTitles)
        ? proposed.description
        : !cur.description.trim() && proposed.description
          ? proposed.description
          : cur.description;
    const nextCover =
      seriesCoverSha &&
      (!cur.coverBlobSha256 || (updateSeriesMetadata && overwriteExistingCovers))
        ? seriesCoverSha
        : cur.coverBlobSha256;
    const nextTarget =
      updateSeriesMetadata && proposed.units.length > 0
        ? Math.max(cur.unitCountTarget ?? 0, proposed.units.length)
        : cur.unitCountTarget;

    series = await services.updateSeries({
      uid: cur.uid,
      title: cur.title,
      variant: cur.variant,
      description: nextDesc,
      coverBlobSha256: nextCover,
      unitCountTarget: nextTarget,
      extraData: { ...cur.extraData, ...seriesExtraPatch },
      expectedUpdatedAt: cur.updatedAt,
    });
  } else {
    const allSeries = await services.listSeries();
    const matchedExisting = allSeries.find(
      (s) =>
        s.title.trim().toLowerCase() === seriesTitle.toLowerCase() &&
        s.variant.trim().toLowerCase() === seriesVariant.toLowerCase(),
    );
    if (matchedExisting) {
      const fullExisting = await services.getSeries(matchedExisting.uid);
      series = await services.updateSeries({
        uid: fullExisting.uid,
        title: fullExisting.title,
        variant: fullExisting.variant,
        description: fullExisting.description.trim()
          ? fullExisting.description
          : (proposed.description ?? ""),
        coverBlobSha256:
          fullExisting.coverBlobSha256 ??
          seriesCoverSha ??
          unitCoverShaBySortIndex.get(proposed.units[0]?.sortIndex ?? 1) ??
          null,
        unitCountTarget: Math.max(
          fullExisting.unitCountTarget ?? 0,
          proposed.units.length,
        ),
        extraData: { ...fullExisting.extraData, ...seriesExtraPatch },
        expectedUpdatedAt: fullExisting.updatedAt,
      });
    } else {
      const fallbackFirstVolCover =
        unitCoverShaBySortIndex.get(proposed.units[0]?.sortIndex ?? 1) ?? null;
      series = await services.createSeries({
        title: seriesTitle,
        variant: seriesVariant,
        description: proposed.description ?? "",
        coverBlobSha256: seriesCoverSha ?? fallbackFirstVolCover,
        unitCountTarget: proposed.units.length,
        extraData: seriesExtraPatch,
      });
    }
  }
  bumpProgress();

  // Ensure any proposed tags exist when creating brand-new works
  const tagUidList: string[] = [];
  if (proposed.tags.length > 0 && activeRows.some((r) => r.action.kind === "create")) {
    const knownTags = opts.existingTags ?? (await services.listTags().catch(() => []));
    const byKey = new Map(
      knownTags.map((t) => [`${t.namespace}:${t.name.trim().toLowerCase()}`, t.uid]),
    );
    for (const tagIn of proposed.tags) {
      const k = `${tagIn.namespace}:${tagIn.name.trim().toLowerCase()}`;
      const existingUid = byKey.get(k);
      if (existingUid) {
        tagUidList.push(existingUid);
      } else {
        try {
          const createdTag = await services.createTag(tagIn);
          byKey.set(k, createdTag.uid);
          tagUidList.push(createdTag.uid);
        } catch {
          // Ignore tag race
        }
      }
    }
  }

  const takenTitleKeys = new Set(
    existingWorks.map(
      (w) => `${w.title.trim().toLowerCase()}::${w.variant.trim().toLowerCase()}`,
    ),
  );

  const canonicalCategory = resolveCanonicalCategory(proposed);
  const canonicalSubcategory = proposed.subcategory?.trim() || "Novel";

  const updatedWorkUids: string[] = [];
  const createdWorkUids: string[] = [];
  const seriesAssignments: Array<{
    workUid: string;
    seriesOrder: number | null;
    seriesLabel: string;
  }> = [];

  // 3. Apply per-volume metadata & series membership
  for (const row of activeRows) {
    const { alignment, action } = row;
    const projected = projectJitenUnitAsVolumeMetadata(
      proposed,
      alignment.unit,
      series.title,
    );
    const volCoverSha =
      unitCoverShaBySortIndex.get(alignment.unit.sortIndex) ??
      seriesCoverSha ??
      null;

    if (action.kind === "existing") {
      const detail = await services.getWorkDetail(action.workUid);
      const shouldSetCover =
        Boolean(volCoverSha) &&
        (!detail.work.coverBlobSha256 || overwriteExistingCovers);
      const shouldSetTitle =
        overwriteVolumeTitles &&
        Boolean(projected.title?.trim()) &&
        projected.title!.trim() !== detail.work.title.trim();

      let nextTitle: string | undefined;
      if (shouldSetTitle && projected.title) {
        const candidateKey = `${projected.title.trim().toLowerCase()}::${detail.work.variant.trim().toLowerCase()}`;
        if (!takenTitleKeys.has(candidateKey)) {
          takenTitleKeys.add(candidateKey);
          nextTitle = projected.title.trim();
        }
      }

      await services.applyMetadataImport({
        workUid: detail.work.uid,
        expectedUpdatedAt: detail.work.updatedAt,
        title: nextTitle,
        description: !detail.work.description.trim()
          ? projected.description
          : undefined,
        coverBlobSha256: shouldSetCover ? volCoverSha : undefined,
        characterCountTarget:
          syncCharacterCounts && alignment.unit.characterCount > 0
            ? alignment.unit.characterCount
            : undefined,
        extraDataPatch: projected.extraData,
        addTags: proposed.tags,
        scaffoldUnits: [],
      });

      // Keep the volume work's single primary Unit synchronized without creating duplicate units
      if (detail.units.length === 1) {
        const primary = detail.units[0];
        const needsCharFill =
          syncCharacterCounts &&
          primary.characterCount === 0 &&
          alignment.unit.characterCount > 0;
        const needsCoverFill =
          Boolean(volCoverSha) &&
          (!primary.coverBlobSha256 || overwriteExistingCovers);
        if (needsCharFill || needsCoverFill) {
          await services.upsertUnit({
            uid: primary.uid,
            workUid: detail.work.uid,
            unitKind: primary.unitKind,
            sortIndex: primary.sortIndex,
            numberLabel: primary.numberLabel,
            title: primary.title,
            characterCount: needsCharFill
              ? alignment.unit.characterCount
              : primary.characterCount,
            pageCount: primary.pageCount,
            durationSeconds: primary.durationSeconds,
            coverBlobSha256: needsCoverFill ? volCoverSha : primary.coverBlobSha256,
            trackingStatus: primary.trackingStatus,
          });
        }
      } else if (detail.units.length === 0 && alignment.unit.characterCount > 0) {
        await services.upsertUnit({
          workUid: detail.work.uid,
          unitKind: alignment.unit.unitKind,
          sortIndex: 1,
          numberLabel: alignment.unit.numberLabel,
          title: alignment.unit.title,
          characterCount: alignment.unit.characterCount,
          pageCount: alignment.unit.pageCount,
          durationSeconds: alignment.unit.durationSeconds,
          coverBlobSha256: volCoverSha,
          trackingStatus:
            detail.work.trackingStatus === "Complete" ? "Complete" : "Not Started",
        });
      }

      seriesAssignments.push({
        workUid: detail.work.uid,
        seriesOrder: detail.work.seriesOrder ?? alignment.suggestedSeriesOrder,
        seriesLabel:
          detail.work.seriesLabel?.trim() || alignment.suggestedSeriesLabel,
      });
      updatedWorkUids.push(detail.work.uid);
    } else if (action.kind === "create") {
      const uniqueTitle = allocateUniqueWorkTitle(
        alignment.suggestedWorkTitle,
        series.variant,
        alignment.suggestedSeriesLabel,
        takenTitleKeys,
      );

      const created = await services.createWork({
        title: uniqueTitle,
        variant: series.variant,
        category: canonicalCategory,
        subcategory: canonicalSubcategory,
        status: "Active",
        trackingStatus: "Not Started",
        language: projected.language ?? "Japanese",
        description: projected.description ?? "",
        coverBlobSha256: volCoverSha,
        characterCountTarget: syncCharacterCounts
          ? alignment.unit.characterCount
          : 0,
        unitCountTarget: 1,
        extraData: projected.extraData,
        tagUids: tagUidList,
        seriesUid: series.uid,
        seriesOrder: alignment.suggestedSeriesOrder,
        seriesLabel: alignment.suggestedSeriesLabel,
      });

      await services.upsertUnit({
        workUid: created.work.uid,
        unitKind: alignment.unit.unitKind,
        sortIndex: 1,
        numberLabel: alignment.unit.numberLabel,
        title: alignment.unit.title,
        characterCount: syncCharacterCounts ? alignment.unit.characterCount : 0,
        pageCount: alignment.unit.pageCount,
        durationSeconds: alignment.unit.durationSeconds,
        coverBlobSha256: volCoverSha,
        trackingStatus: "Not Started",
      });

      createdWorkUids.push(created.work.uid);
    }

    bumpProgress();
  }

  if (seriesAssignments.length > 0) {
    series = await services.assignWorksToSeries({
      seriesUid: series.uid,
      members: seriesAssignments,
    });
  }

  return {
    series,
    updatedWorkUids,
    createdWorkUids,
  };
}
