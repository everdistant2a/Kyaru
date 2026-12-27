import type {
  LibrarySortBuiltinField,
  LibrarySortDirection,
  MediaCategory,
  SeriesSummary,
  TrackingStatus,
  WorkSummary,
} from "../services/types";
import {
  getExtraDataValue,
  parseLeadingNumber,
  type ExtraDataFacetSchema,
} from "./extraData";

export type SortDirection = LibrarySortDirection;
export type SortBuiltinField = LibrarySortBuiltinField | "seriesOrder";
export type SortField =
  | { kind: "builtin"; field: SortBuiltinField }
  | { kind: "extraData"; key: string };

export interface SortStage {
  id: string;
  field: SortField;
  direction: SortDirection;
}

export interface LibrarySortConfig {
  keepArchivedLast: boolean;
  keepOngoingFirst: boolean;
  stages: SortStage[];
}

export type LibraryGroupMode = "series" | "none" | "category";

export const CATEGORY_GROUP_ORDER: MediaCategory[] = [
  "Reading",
  "Watching",
  "Listening",
  "Playing",
];

const CATEGORY_RANK: Record<MediaCategory, number> = {
  Reading: 0,
  Watching: 1,
  Listening: 2,
  Playing: 3,
};

const TRACKING_STATUS_RANK: Record<TrackingStatus, number> = {
  Ongoing: 0,
  "Not Started": 1,
  Paused: 2,
  Complete: 3,
  Dropped: 4,
  Untracked: 5,
};

const VALID_BUILTIN_FIELDS = new Set<string>([
  "title",
  "seriesOrder",
  "updatedAt",
  "createdAt",
  "lastActivity",
  "firstActivity",
  "loggedSeconds",
  "loggedCharacters",
  "characterCountTarget",
  "unitCount",
  "trackingStatus",
  "category",
  "subcategory",
]);

export const DEFAULT_SORT_CONFIG: LibrarySortConfig = {
  keepArchivedLast: true,
  keepOngoingFirst: true,
  stages: [
    {
      id: "default-updated",
      field: { kind: "builtin", field: "updatedAt" },
      direction: "desc",
    },
  ],
};

export function normalizeLibrarySortConfig(raw: unknown): LibrarySortConfig {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_SORT_CONFIG;
  }
  const obj = raw as Partial<LibrarySortConfig>;
  const keepArchivedLast =
    typeof obj.keepArchivedLast === "boolean"
      ? obj.keepArchivedLast
      : DEFAULT_SORT_CONFIG.keepArchivedLast;
  const keepOngoingFirst =
    typeof obj.keepOngoingFirst === "boolean"
      ? obj.keepOngoingFirst
      : DEFAULT_SORT_CONFIG.keepOngoingFirst;
  if (!Array.isArray(obj.stages)) {
    return { ...DEFAULT_SORT_CONFIG, keepArchivedLast, keepOngoingFirst };
  }
  const validStages: SortStage[] = [];
  for (const s of obj.stages) {
    if (!s || typeof s !== "object") continue;
    const dir: SortDirection = s.direction === "asc" ? "asc" : "desc";
    const field = s.field;
    if (!field || typeof field !== "object") continue;
    if (field.kind === "builtin" && VALID_BUILTIN_FIELDS.has(field.field)) {
      validStages.push({
        id: typeof s.id === "string" && s.id ? s.id : crypto.randomUUID(),
        field: { kind: "builtin", field: field.field as SortBuiltinField },
        direction: dir,
      });
    } else if (field.kind === "extraData" && typeof field.key === "string" && field.key.trim()) {
      validStages.push({
        id: typeof s.id === "string" && s.id ? s.id : crypto.randomUUID(),
        field: { kind: "extraData", key: field.key },
        direction: dir,
      });
    }
  }
  return {
    keepArchivedLast,
    keepOngoingFirst,
    stages: validStages,
  };
}

type DecoratedKey =
  | { missing: true }
  | { missing: false; num: number }
  | { missing: false; str: string }
  | { missing: false; groupStr: string; orderNum: number; tieStr: string };

function extractStageKey(
  work: WorkSummary,
  stage: SortStage,
  facetTypesByKey: Map<string, ExtraDataFacetSchema["valueType"]>,
): DecoratedKey {
  if (stage.field.kind === "builtin") {
    switch (stage.field.field) {
      case "title":
        if (work.seriesUid && work.seriesTitle?.trim()) {
          return {
            missing: false,
            groupStr: work.seriesTitle.trim(),
            orderNum: work.seriesOrder ?? Number.POSITIVE_INFINITY,
            tieStr: work.title,
          };
        }
        return {
          missing: false,
          groupStr: work.title,
          orderNum: Number.POSITIVE_INFINITY,
          tieStr: work.title,
        };
      case "seriesOrder":
        if (!work.seriesUid) {
          return { missing: true };
        }
        return {
          missing: false,
          groupStr: work.seriesTitle?.trim() || work.title,
          orderNum: work.seriesOrder ?? Number.POSITIVE_INFINITY,
          tieStr: work.title,
        };
      case "updatedAt":
        return { missing: false, num: work.updatedAt };
      case "createdAt":
        return { missing: false, num: work.createdAt };
      case "lastActivity":
        return work.lastActivityDate
          ? { missing: false, str: work.lastActivityDate }
          : { missing: true };
      case "firstActivity":
        return work.firstActivityDate
          ? { missing: false, str: work.firstActivityDate }
          : { missing: true };
      case "loggedSeconds":
        return work.sessionCount > 0
          ? { missing: false, num: work.loggedSeconds }
          : { missing: true };
      case "loggedCharacters":
        return work.loggedCharacters > 0
          ? { missing: false, num: work.loggedCharacters }
          : { missing: true };
      case "characterCountTarget":
        return work.characterCountTarget > 0
          ? { missing: false, num: work.characterCountTarget }
          : { missing: true };
      case "unitCount":
        return work.unitCount > 0
          ? { missing: false, num: work.unitCount }
          : { missing: true };
      case "trackingStatus":
        return { missing: false, num: TRACKING_STATUS_RANK[work.trackingStatus] ?? 99 };
      case "category":
        return { missing: false, num: CATEGORY_RANK[work.category] ?? 99 };
      case "subcategory":
        return work.subcategory
          ? { missing: false, str: work.subcategory }
          : { missing: true };
    }
  }

  const raw = getExtraDataValue(work.extraData, stage.field.key);
  if (raw === undefined) {
    return { missing: true };
  }
  const facetType = facetTypesByKey.get(stage.field.key.trim().toLowerCase());
  if (facetType === "boolean") {
    return { missing: false, num: 1 };
  }
  if (raw.trim() === "") {
    return { missing: true };
  }
  if (facetType === "numeric") {
    const parsed = parseLeadingNumber(raw);
    return parsed !== null ? { missing: false, num: parsed } : { missing: true };
  }
  return { missing: false, str: raw };
}

function compareDecoratedKeys(a: DecoratedKey, b: DecoratedKey, dir: SortDirection): number {
  if (a.missing && b.missing) return 0;
  // Missing values always sort last regardless of asc/desc.
  if (a.missing) return 1;
  if (b.missing) return -1;

  let cmp = 0;
  if ("groupStr" in a && "groupStr" in b) {
    cmp = a.groupStr.localeCompare(b.groupStr, undefined, {
      sensitivity: "base",
      numeric: true,
    });
    if (cmp === 0) {
      const aInf = !Number.isFinite(a.orderNum);
      const bInf = !Number.isFinite(b.orderNum);
      if (aInf !== bInf) {
        return aInf ? 1 : -1;
      }
      if (!aInf && !bInf && a.orderNum !== b.orderNum) {
        cmp = a.orderNum - b.orderNum;
      } else {
        cmp = a.tieStr.localeCompare(b.tieStr, undefined, {
          sensitivity: "base",
          numeric: true,
        });
      }
    }
  } else if ("num" in a && "num" in b) {
    cmp = a.num - b.num;
  } else if ("str" in a && "str" in b) {
    cmp = a.str.localeCompare(b.str, undefined, { sensitivity: "base", numeric: true });
  }
  return dir === "asc" ? cmp : -cmp;
}

export function compareSeriesMembers(a: WorkSummary, b: WorkSummary): number {
  const oa = a.seriesOrder;
  const ob = b.seriesOrder;
  const aHas = typeof oa === "number" && Number.isFinite(oa);
  const bHas = typeof ob === "number" && Number.isFinite(ob);
  if (aHas && bHas && oa !== ob) {
    return oa - ob;
  }
  if (aHas !== bHas) {
    return aHas ? -1 : 1;
  }
  const titleCmp = a.title.localeCompare(b.title, undefined, {
    sensitivity: "base",
    numeric: true,
  });
  if (titleCmp !== 0) return titleCmp;
  return a.variant.localeCompare(b.variant, undefined, {
    sensitivity: "base",
    numeric: true,
  });
}

export function applyLibrarySort(
  works: WorkSummary[],
  config: LibrarySortConfig,
  facetSchemas: ExtraDataFacetSchema[],
): WorkSummary[] {
  const facetTypesByKey = new Map<string, ExtraDataFacetSchema["valueType"]>(
    facetSchemas.map((f) => [f.key.trim().toLowerCase(), f.valueType]),
  );

  // Schwartzian transform: precompute pinned tier + stage keys once per work.
  const decorated = works.map((work) => {
    const tierRank =
      config.keepArchivedLast && work.status === "Archived"
        ? 2
        : config.keepOngoingFirst && work.trackingStatus === "Ongoing"
          ? 0
          : 1;
    const keys = config.stages.map((stage) =>
      extractStageKey(work, stage, facetTypesByKey),
    );
    return { work, tierRank, keys };
  });

  decorated.sort((a, b) => {
    if (a.tierRank !== b.tierRank) {
      return a.tierRank - b.tierRank;
    }

    for (let i = 0; i < config.stages.length; i += 1) {
      const cmp = compareDecoratedKeys(
        a.keys[i],
        b.keys[i],
        config.stages[i].direction,
      );
      if (cmp !== 0) {
        return cmp;
      }
    }

    if (
      a.work.seriesUid &&
      b.work.seriesUid &&
      a.work.seriesUid === b.work.seriesUid
    ) {
      return compareSeriesMembers(a.work, b.work);
    }

    const titleCmp = a.work.title.localeCompare(b.work.title, undefined, {
      sensitivity: "base",
      numeric: true,
    });
    if (titleCmp !== 0) {
      return titleCmp;
    }
    return a.work.variant.localeCompare(b.work.variant, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  });

  return decorated.map((d) => d.work);
}

export interface SeriesCardSummary {
  seriesUid: string;
  seriesTitle: string;
  seriesVariant: string;
  coverBlobSha256: string | null;
  memberCovers: string[];
  category: MediaCategory;
  subcategory: string;
  memberCount: number;
  completedCount: number;
  unitCountTarget: number;
  totalLoggedSeconds: number;
  totalLoggedChars: number;
  totalTargetChars: number;
  avgCph: number;
  firstActivityDate: string | null;
  lastActivityDate: string | null;
}

export type LibraryCardEntry =
  | { kind: "work"; work: WorkSummary }
  | { kind: "series"; series: SeriesCardSummary };

export type LibraryVirtualRow =
  | { kind: "header"; category: MediaCategory; count: number; key: string }
  | { kind: "seriesSectionHeader"; count: number; key: string }
  | { kind: "standaloneHeader"; count: number; key: string }
  | { kind: "listItem"; work: WorkSummary; key: string }
  | { kind: "seriesListItem"; series: SeriesCardSummary; key: string }
  | {
      kind: "gridRow";
      works: WorkSummary[];
      entries: LibraryCardEntry[];
      key: string;
    };

function pickMostCommon<T extends string>(values: T[], fallback: T): T {
  const counts = new Map<T, number>();
  let best = fallback;
  let bestCount = 0;
  for (const v of values) {
    if (!v) continue;
    const next = (counts.get(v) ?? 0) + 1;
    counts.set(v, next);
    if (next > bestCount) {
      best = v;
      bestCount = next;
    }
  }
  return best;
}

export function buildVirtualLibraryRows(
  works: WorkSummary[],
  viewMode: "poster" | "grid" | "list",
  gridColumns: number,
  groupMode: LibraryGroupMode | boolean,
  options?: {
    seriesByUid?: Map<string, SeriesSummary>;
    collapsedSeriesUids?: Set<string>;
  },
): LibraryVirtualRow[] {
  const safeCols = Math.max(1, gridColumns);
  const resolvedMode: LibraryGroupMode =
    typeof groupMode === "boolean"
      ? groupMode
        ? "category"
        : "none"
      : groupMode;

  const pushEntries = (
    out: LibraryVirtualRow[],
    list: LibraryCardEntry[],
    keyPrefix: string,
  ) => {
    if (viewMode === "list") {
      for (const entry of list) {
        if (entry.kind === "series") {
          out.push({
            kind: "seriesListItem",
            series: entry.series,
            key: `${keyPrefix}:series:${entry.series.seriesUid}`,
          });
        } else {
          out.push({
            kind: "listItem",
            work: entry.work,
            key: `${keyPrefix}:item:${entry.work.uid}`,
          });
        }
      }
      return;
    }
    for (let i = 0; i < list.length; i += safeCols) {
      const slice = list.slice(i, i + safeCols);
      const firstKey =
        slice[0].kind === "series"
          ? `s-${slice[0].series.seriesUid}`
          : slice[0].work.uid;
      out.push({
        kind: "gridRow",
        works: slice
          .filter((e): e is Extract<LibraryCardEntry, { kind: "work" }> => e.kind === "work")
          .map((e) => e.work),
        entries: slice,
        key: `${keyPrefix}:row:${i}:${firstKey}`,
      });
    }
  };

  const pushWorks = (out: LibraryVirtualRow[], list: WorkSummary[], keyPrefix: string) => {
    pushEntries(
      out,
      list.map((work) => ({ kind: "work", work })),
      keyPrefix,
    );
  };

  if (resolvedMode === "none") {
    const out: LibraryVirtualRow[] = [];
    pushWorks(out, works, "all");
    return out;
  }

  if (resolvedMode === "series") {
    const seriesBuckets = new Map<string, WorkSummary[]>();
    const standalone: WorkSummary[] = [];

    for (const w of works) {
      const sUid = w.seriesUid?.trim();
      if (sUid) {
        const list = seriesBuckets.get(sUid);
        if (list) list.push(w);
        else seriesBuckets.set(sUid, [w]);
      } else {
        standalone.push(w);
      }
    }

    const seriesEntries: LibraryCardEntry[] = [];
    for (const [seriesUid, rawMembers] of seriesBuckets.entries()) {
      const members = [...rawMembers].sort(compareSeriesMembers);
      const seriesMeta = options?.seriesByUid?.get(seriesUid);

      let completedCount = 0;
      let totalLoggedSeconds = 0;
      let totalLoggedChars = 0;
      let totalTargetChars = 0;
      const memberCovers: string[] = [];
      let firstActivityDate: string | null = null;
      let lastActivityDate: string | null = null;

      for (const m of members) {
        if (m.trackingStatus === "Complete") completedCount += 1;
        totalLoggedSeconds += m.loggedSeconds;
        totalLoggedChars += m.loggedCharacters;
        totalTargetChars += m.totalUnitChars || m.characterCountTarget;
        if (m.coverBlobSha256 && memberCovers.length < 3) {
          memberCovers.push(m.coverBlobSha256);
        }
        if (
          m.firstActivityDate &&
          (!firstActivityDate || m.firstActivityDate < firstActivityDate)
        ) {
          firstActivityDate = m.firstActivityDate;
        }
        if (
          m.lastActivityDate &&
          (!lastActivityDate || m.lastActivityDate > lastActivityDate)
        ) {
          lastActivityDate = m.lastActivityDate;
        }
      }

      const category = pickMostCommon(
        members.map((m) => m.category),
        members[0].category,
      );
      const subcategory = pickMostCommon(
        members.map((m) => m.subcategory.trim()).filter(Boolean),
        category,
      );

      const avgCph =
        totalLoggedSeconds > 0 && totalLoggedChars > 0
          ? Math.round((totalLoggedChars / totalLoggedSeconds) * 3600)
          : 0;

      seriesEntries.push({
        kind: "series",
        series: {
          seriesUid,
          seriesTitle: seriesMeta?.title || members[0].seriesTitle || "Untitled Series",
          seriesVariant: seriesMeta?.variant ?? "",
          coverBlobSha256: seriesMeta?.coverBlobSha256 ?? memberCovers[0] ?? null,
          memberCovers,
          category,
          subcategory,
          memberCount: members.length,
          completedCount,
          unitCountTarget: seriesMeta?.unitCountTarget ?? 0,
          totalLoggedSeconds,
          totalLoggedChars,
          totalTargetChars,
          avgCph,
          firstActivityDate,
          lastActivityDate,
        },
      });
    }

    const out: LibraryVirtualRow[] = [];
    if (seriesEntries.length > 0) {
      if (standalone.length > 0) {
        out.push({
          kind: "seriesSectionHeader",
          count: seriesEntries.length,
          key: "hdr:series",
        });
      }
      pushEntries(out, seriesEntries, "series-cards");
    }

    if (standalone.length > 0) {
      if (seriesEntries.length > 0) {
        out.push({
          kind: "standaloneHeader",
          count: standalone.length,
          key: "hdr:standalone",
        });
      }
      pushWorks(out, standalone, seriesEntries.length > 0 ? "standalone" : "all");
    }

    return out;
  }

  const buckets = new Map<MediaCategory, WorkSummary[]>();
  for (const w of works) {
    const list = buckets.get(w.category);
    if (list) list.push(w);
    else buckets.set(w.category, [w]);
  }

  const out: LibraryVirtualRow[] = [];
  for (const category of CATEGORY_GROUP_ORDER) {
    const bucket = buckets.get(category);
    if (!bucket || bucket.length === 0) continue;
    out.push({
      kind: "header",
      category,
      count: bucket.length,
      key: `hdr:${category}`,
    });
    pushWorks(out, bucket, category);
  }
  return out;
}

export function getVisibleWorkOrder(rows: LibraryVirtualRow[]): WorkSummary[] {
  const ordered: WorkSummary[] = [];
  for (const row of rows) {
    if (row.kind === "listItem") {
      ordered.push(row.work);
    } else if (row.kind === "gridRow") {
      ordered.push(...row.works);
    }
  }
  return ordered;
}
