import { describe, expect, it } from "vitest";
import type { WorkSummary } from "../services/types";
import { inferFacetSchemas } from "./extraData";
import {
  applyLibrarySort,
  buildVirtualLibraryRows,
  getVisibleWorkOrder,
  type LibrarySortConfig,
} from "./sortEngine";

function makeWork(
  overrides: Partial<WorkSummary> & { uid: string; title: string },
): WorkSummary {
  return {
    variant: "",
    category: "Reading",
    subcategory: "Novel",
    status: "Active",
    trackingStatus: "Ongoing",
    language: "Japanese",
    coverBlobSha256: null,
    characterCountTarget: 0,
    unitCountTarget: 0,
    extraData: {},
    createdAt: 1000,
    updatedAt: 1000,
    updatedByDeviceId: "dev",
    tagUids: [],
    unitCount: 0,
    completedUnitCount: 0,
    totalUnitChars: 0,
    firstActivityDate: null,
    lastActivityDate: null,
    loggedSeconds: 0,
    loggedCharacters: 0,
    sessionCount: 0,
    ...overrides,
  };
}

describe("applyLibrarySort Schwartzian multi-stage sorting", () => {
  it("pins Ongoing first and Archived last before applying user stages", () => {
    const works = [
      makeWork({ uid: "w1", title: "Alpha", status: "Archived", trackingStatus: "Complete" }),
      makeWork({ uid: "w2", title: "Beta", status: "Active", trackingStatus: "Complete" }),
      makeWork({ uid: "w3", title: "Gamma", status: "Active", trackingStatus: "Ongoing" }),
    ];
    const config: LibrarySortConfig = {
      keepArchivedLast: true,
      keepOngoingFirst: true,
      stages: [{ id: "s1", field: { kind: "builtin", field: "title" }, direction: "asc" }],
    };

    const sorted = applyLibrarySort(works, config, []);
    expect(sorted.map((w) => w.title)).toEqual(["Gamma", "Beta", "Alpha"]);
  });

  it("sorts missing extra_data values last in both ascending and descending directions", () => {
    const works = [
      makeWork({ uid: "w1", title: "No Diff", trackingStatus: "Complete", extraData: {} }),
      makeWork({ uid: "w2", title: "Hard", trackingStatus: "Complete", extraData: { Difficulty: "9" } }),
      makeWork({ uid: "w3", title: "Easy", trackingStatus: "Complete", extraData: { Difficulty: "2" } }),
    ];
    const schemas = inferFacetSchemas(works);

    const asc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "s1", field: { kind: "extraData", key: "Difficulty" }, direction: "asc" }],
      },
      schemas,
    );
    expect(asc.map((w) => w.title)).toEqual(["Easy", "Hard", "No Diff"]);

    const desc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "s1", field: { kind: "extraData", key: "Difficulty" }, direction: "desc" }],
      },
      schemas,
    );
    expect(desc.map((w) => w.title)).toEqual(["Hard", "Easy", "No Diff"]);
  });

  it("breaks ties by (title, variant) with natural numeric ordering", () => {
    const works = [
      makeWork({ uid: "w1", title: "Re:Zero Vol 10", variant: "", trackingStatus: "Complete" }),
      makeWork({ uid: "w2", title: "Re:Zero Vol 2", variant: "WN", trackingStatus: "Complete" }),
      makeWork({ uid: "w3", title: "Re:Zero Vol 2", variant: "LN", trackingStatus: "Complete" }),
    ];
    const sorted = applyLibrarySort(
      works,
      { keepArchivedLast: false, keepOngoingFirst: false, stages: [] },
      [],
    );
    expect(sorted.map((w) => `${w.title}|${w.variant}`)).toEqual([
      "Re:Zero Vol 2|LN",
      "Re:Zero Vol 2|WN",
      "Re:Zero Vol 10|",
    ]);
  });

  it("sorts by activity metrics keeping unlogged works last in both directions", () => {
    const works = [
      makeWork({ uid: "w-none", title: "Unlogged", trackingStatus: "Complete" }),
      makeWork({
        uid: "w-early",
        title: "Early",
        trackingStatus: "Complete",
        firstActivityDate: "2026-01-02",
        lastActivityDate: "2026-02-01",
        loggedSeconds: 1800,
        loggedCharacters: 5000,
        sessionCount: 1,
      }),
      makeWork({
        uid: "w-late",
        title: "Late",
        trackingStatus: "Complete",
        firstActivityDate: "2026-03-01",
        lastActivityDate: "2026-12-01",
        loggedSeconds: 600,
        loggedCharacters: 12000,
        sessionCount: 1,
      }),
    ];

    const byLastDesc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "l1", field: { kind: "builtin", field: "lastActivity" }, direction: "desc" }],
      },
      [],
    );
    expect(byLastDesc.map((w) => w.uid)).toEqual(["w-late", "w-early", "w-none"]);

    const byFirstAsc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "f1", field: { kind: "builtin", field: "firstActivity" }, direction: "asc" }],
      },
      [],
    );
    expect(byFirstAsc.map((w) => w.uid)).toEqual(["w-early", "w-late", "w-none"]);

    const byTimeDesc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "t1", field: { kind: "builtin", field: "loggedSeconds" }, direction: "desc" }],
      },
      [],
    );
    expect(byTimeDesc.map((w) => w.uid)).toEqual(["w-early", "w-late", "w-none"]);

    const byCharsAsc = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "c1", field: { kind: "builtin", field: "loggedCharacters" }, direction: "asc" }],
      },
      [],
    );
    expect(byCharsAsc.map((w) => w.uid)).toEqual(["w-early", "w-late", "w-none"]);
  });

  it("builds grouped virtual rows and preserves rendered order for Prev/Next navigation", () => {
    const works = [
      makeWork({ uid: "p1", title: "VN 1", category: "Playing" }),
      makeWork({ uid: "r1", title: "Book 1", category: "Reading" }),
      makeWork({ uid: "r2", title: "Book 2", category: "Reading" }),
      makeWork({ uid: "w1", title: "Anime 1", category: "Watching" }),
    ];

    const gridRows = buildVirtualLibraryRows(works, "grid", 2, true);
    expect(
      gridRows.map((r) => {
        if (r.kind === "header") return `H:${r.category}:${r.count}`;
        if (r.kind === "gridRow") return `gridRow:${r.works.length}`;
        if (r.kind === "listItem") return `listItem:${r.work.uid}`;
        return r.kind;
      }),
    ).toEqual([
      "H:Reading:2",
      "gridRow:2",
      "H:Watching:1",
      "gridRow:1",
      "H:Playing:1",
      "gridRow:1",
    ]);
    expect(getVisibleWorkOrder(gridRows).map((w) => w.uid)).toEqual(["r1", "r2", "w1", "p1"]);
  });

  it("builds Group: Series virtual rows with media-style Series cards alongside Individual Works", () => {
    const works = [
      makeWork({
        uid: "v2",
        title: "本好きの下剋上 2",
        category: "Reading",
        subcategory: "Light Novel",
        seriesUid: "s-bookworm",
        seriesTitle: "本好きの下剋上",
        seriesOrder: 2,
        seriesLabel: "Vol. 2",
        trackingStatus: "Ongoing",
        loggedSeconds: 3600,
        loggedCharacters: 18000,
      }),
      makeWork({
        uid: "standalone-1",
        title: "Solo Book",
      }),
      makeWork({
        uid: "v1",
        title: "本好きの下剋上 1",
        category: "Reading",
        subcategory: "Light Novel",
        seriesUid: "s-bookworm",
        seriesTitle: "本好きの下剋上",
        seriesOrder: 1,
        seriesLabel: "Vol. 1",
        trackingStatus: "Complete",
        loggedSeconds: 7200,
        loggedCharacters: 30000,
      }),
    ];

    const rows = buildVirtualLibraryRows(works, "grid", 3, "series");
    expect(rows.map((r) => r.kind)).toEqual([
      "seriesSectionHeader",
      "gridRow",
      "standaloneHeader",
      "gridRow",
    ]);

    const seriesRow = rows[1];
    expect(seriesRow.kind).toBe("gridRow");
    if (seriesRow.kind === "gridRow") {
      expect(seriesRow.entries).toHaveLength(1);
      const entry = seriesRow.entries[0];
      expect(entry.kind).toBe("series");
      if (entry.kind === "series") {
        expect(entry.series.seriesTitle).toBe("本好きの下剋上");
        expect(entry.series.category).toBe("Reading");
        expect(entry.series.subcategory).toBe("Light Novel");
        expect(entry.series.memberCount).toBe(2);
        expect(entry.series.completedCount).toBe(1);
        expect(entry.series.totalLoggedSeconds).toBe(10800);
        expect(entry.series.totalLoggedChars).toBe(48000);
        expect(entry.series.avgCph).toBe(16000);
      }
    }

    expect(getVisibleWorkOrder(rows).map((w) => w.uid)).toEqual(["standalone-1"]);

    // List view emits a seriesListItem followed by standalone listItem
    const listRows = buildVirtualLibraryRows(works, "list", 1, "series");
    expect(listRows.map((r) => r.kind)).toEqual([
      "seriesSectionHeader",
      "seriesListItem",
      "standaloneHeader",
      "listItem",
    ]);
  });

  it("keeps series members ordered by seriesOrder under Title and Series & Volume Order sorts", () => {
    const works = [
      makeWork({
        uid: "v10",
        title: "Ascendance 10",
        seriesUid: "s1",
        seriesTitle: "Ascendance",
        seriesOrder: 10,
        trackingStatus: "Complete",
      }),
      makeWork({
        uid: "v2",
        title: "Ascendance 2",
        seriesUid: "s1",
        seriesTitle: "Ascendance",
        seriesOrder: 2,
        trackingStatus: "Complete",
      }),
      makeWork({
        uid: "v1-5",
        title: "Ascendance Side Story",
        seriesUid: "s1",
        seriesTitle: "Ascendance",
        seriesOrder: 1.5,
        trackingStatus: "Complete",
      }),
      makeWork({
        uid: "solo",
        title: "Zebra Standalone",
        trackingStatus: "Complete",
      }),
    ];

    const byTitle = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "t", field: { kind: "builtin", field: "title" }, direction: "asc" }],
      },
      [],
    );
    expect(byTitle.map((w) => w.uid)).toEqual(["v1-5", "v2", "v10", "solo"]);

    const bySeriesOrder = applyLibrarySort(
      works,
      {
        keepArchivedLast: false,
        keepOngoingFirst: false,
        stages: [{ id: "s", field: { kind: "builtin", field: "seriesOrder" }, direction: "asc" }],
      },
      [],
    );
    expect(bySeriesOrder.map((w) => w.uid)).toEqual(["v1-5", "v2", "v10", "solo"]);
  });
});
