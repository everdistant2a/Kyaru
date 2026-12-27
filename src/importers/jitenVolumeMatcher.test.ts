import { describe, expect, it, vi } from "vitest";
import { findMatchingSeriesVolumeWork } from "../reader/EpubImportModal";
import { createMockServices } from "../services/mock";
import type { WorkSummary } from "../services/types";
import {
  applyJitenSeriesVolumeSync,
  findBestJitenUnitForWork,
  formatJitenVolumeWorkTitle,
  matchJitenUnitsToWorks,
  projectJitenUnitAsVolumeMetadata,
} from "./jitenVolumeMatcher";
import { parseJitenDetailResponse } from "./providers/jiten";
import type { ProposedMetadata } from "./types";

function makeWorkSummary(
  overrides: Partial<WorkSummary> & { uid: string; title: string },
): WorkSummary {
  return {
    uid: overrides.uid,
    title: overrides.title,
    variant: overrides.variant ?? "",
    category: overrides.category ?? "Reading",
    subcategory: overrides.subcategory ?? "Light Novel",
    status: overrides.status ?? "Active",
    trackingStatus: overrides.trackingStatus ?? "Ongoing",
    language: overrides.language ?? "Japanese",
    coverBlobSha256: overrides.coverBlobSha256 ?? null,
    characterCountTarget: overrides.characterCountTarget ?? 0,
    unitCountTarget: overrides.unitCountTarget ?? 1,
    extraData: overrides.extraData ?? {},
    seriesUid: overrides.seriesUid ?? null,
    seriesOrder: overrides.seriesOrder ?? null,
    seriesLabel: overrides.seriesLabel ?? "",
    seriesTitle: overrides.seriesTitle ?? null,
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 1,
    updatedByDeviceId: overrides.updatedByDeviceId ?? "test-device",
    tagUids: overrides.tagUids ?? [],
    unitCount: overrides.unitCount ?? 1,
    completedUnitCount: overrides.completedUnitCount ?? 0,
    totalUnitChars: overrides.totalUnitChars ?? 0,
    firstActivityDate: overrides.firstActivityDate ?? null,
    lastActivityDate: overrides.lastActivityDate ?? null,
    loggedSeconds: overrides.loggedSeconds ?? 0,
    loggedCharacters: overrides.loggedCharacters ?? 0,
    sessionCount: overrides.sessionCount ?? 0,
  };
}

function makeSampleJitenSeriesDeck(): ProposedMetadata {
  return parseJitenDetailResponse(
    JSON.stringify({
      data: {
        mainDeck: {
          deckId: 900,
          originalTitle: "薬屋のひとりごと",
          mediaType: "Novel",
          description: "<p>後宮謎解きエンターテインメント。</p>",
          coverName: "900/series.jpg",
          characterCount: 470000,
          difficulty: 4.1,
        },
        subDecks: [
          {
            deckId: 901,
            originalTitle: "Volume 1",
            characterCount: 112000,
            difficulty: 3.8,
            uniqueWordCount: 4600,
            uniqueKanjiCount: 1320,
            coverName: "901/v1.jpg",
          },
          {
            deckId: 902,
            originalTitle: "第2巻",
            characterCount: 118500,
            difficulty: 4.0,
            uniqueWordCount: 4950,
            uniqueKanjiCount: 1390,
            coverName: "902/v2.jpg",
          },
          {
            deckId: 903,
            originalTitle: "薬屋のひとりごと 2.5",
            characterCount: 64000,
            difficulty: 3.9,
            coverName: "903/v25.jpg",
          },
          {
            deckId: 904,
            originalTitle: "薬屋のひとりごと 短編集",
            characterCount: 85000,
            difficulty: 4.3,
            coverName: "904/ss.jpg",
          },
        ],
      },
    }),
  );
}

describe("Jiten volume-to-series alignment & sync", () => {
  it("formats standalone volume Work titles without cross-series collisions", () => {
    const cases = [
      {
        series: "薬屋のひとりごと",
        unit: "Volume 1",
        num: "1",
        expected: "薬屋のひとりごと Volume 1",
      },
      {
        series: "薬屋のひとりごと",
        unit: "第2巻",
        num: "2",
        expected: "薬屋のひとりごと 第2巻",
      },
      {
        series: "薬屋のひとりごと",
        unit: "薬屋のひとりごと 3",
        num: "3",
        expected: "薬屋のひとりごと 3",
      },
      {
        series: "本好きの下剋上～司書になるためには手段を選んでいられません～",
        unit: "本好きの下剋上 第一部 兵士の娘1",
        num: "1",
        expected: "本好きの下剋上 第一部 兵士の娘1",
      },
      {
        series: "無職転生",
        unit: "4",
        num: "4",
        expected: "無職転生 4",
      },
    ];

    for (const c of cases) {
      expect(formatJitenVolumeWorkTitle(c.series, c.unit, c.num)).toBe(c.expected);
    }
  });

  it("aligns Jiten sub-decks to volume Works across linked_deck, volume_number, fractional, part_label, and title_match", () => {
    const proposed = makeSampleJitenSeriesDeck();
    const candidates: WorkSummary[] = [
      // Linked explicitly to sub-deck 902 even though its title has no digits
      makeWorkSummary({
        uid: "w-vol2",
        title: "薬屋のひとりごと 二",
        seriesUid: "s-kusuriya",
        extraData: { "Source (Jiten)": "https://jiten.moe/decks/media/902" },
      }),
      // Numeric volume match for Vol. 1
      makeWorkSummary({
        uid: "w-vol1",
        title: "薬屋のひとりごと 01",
        seriesUid: "s-kusuriya",
        seriesOrder: 1,
        seriesLabel: "Vol. 1",
      }),
      // Fractional volume 2.5 via unlinked work title
      makeWorkSummary({
        uid: "w-vol25",
        title: "薬屋のひとりごと 2.5巻",
      }),
      // Subtitle / non-numbered special volume match
      makeWorkSummary({
        uid: "w-ss",
        title: "薬屋のひとりごと 短編集",
        seriesUid: "s-kusuriya",
      }),
    ];

    const rows = matchJitenUnitsToWorks(proposed, candidates, {
      seriesTitle: "薬屋のひとりごと",
      targetSeriesUid: "s-kusuriya",
    });

    expect(rows.map((r) => [r.matchedWorkUid, r.matchReason])).toEqual([
      ["w-vol1", "volume_number"],
      ["w-vol2", "linked_deck"],
      ["w-vol25", "volume_number"],
      ["w-ss", "title_match"],
    ]);

    // Also verify Japaneseの上/下 part-label matching
    const twoPartDeck = parseJitenDetailResponse(
      JSON.stringify({
        data: {
          mainDeck: { deckId: 700, originalTitle: "ノルウェイの森", mediaType: "Novel" },
          subDecks: [
            { deckId: 701, originalTitle: "ノルウェイの森 上", characterCount: 95000 },
            { deckId: 702, originalTitle: "ノルウェイの森 下", characterCount: 98000 },
          ],
        },
      }),
    );
    const partRows = matchJitenUnitsToWorks(
      twoPartDeck,
      [
        makeWorkSummary({ uid: "w-ge", title: "ノルウェイの森（下）", seriesUid: "s-norway" }),
        makeWorkSummary({ uid: "w-jou", title: "ノルウェイの森（上）", seriesUid: "s-norway" }),
      ],
      { seriesTitle: "ノルウェイの森", targetSeriesUid: "s-norway" },
    );
    expect(partRows.map((r) => [r.matchedWorkUid, r.matchReason])).toEqual([
      ["w-jou", "part_label"],
      ["w-ge", "part_label"],
    ]);
  });

  it("projects a matched Jiten sub-deck onto a single-volume Work without scaffolding child units", async () => {
    const services = createMockServices();
    const proposed = makeSampleJitenSeriesDeck();

    const vol2 = await services.createWork({
      title: "薬屋のひとりごと 第02巻",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 0,
      unitCountTarget: 1,
      extraData: {},
      tagUids: [],
    });
    await services.upsertUnit({
      workUid: vol2.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "薬屋のひとりごと 第02巻",
      characterCount: 119123,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });

    const refreshedVol2 = await services.getWorkDetail(vol2.work.uid);
    const match = findBestJitenUnitForWork(proposed, refreshedVol2);
    expect(match).not.toBeNull();
    expect(match?.unit.externalId).toBe("902");
    expect(match?.matchReason).toBe("volume_number");

    const projected = projectJitenUnitAsVolumeMetadata(
      proposed,
      match!.unit,
      "薬屋のひとりごと",
    );
    expect(projected.sourceUrl).toBe("https://jiten.moe/decks/media/902");
    expect(projected.characterCountTarget).toBe(118500);
    expect(projected.extraData["Jiten Difficulty"]).toBe("4.0");
    expect(projected.extraData["Jiten Parent Deck"]).toBe(
      "https://jiten.moe/decks/media/900",
    );
    expect(projected.units).toEqual([]);

    // Multi-volume container works (2+ volume units, no seriesUid) return null so child-unit mode remains intact
    const container = await services.createWork({
      title: "薬屋のひとりごと 全巻",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 0,
      unitCountTarget: 2,
      extraData: {},
      tagUids: [],
    });
    await services.upsertUnit({
      workUid: container.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "Vol 1",
      characterCount: 100000,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Complete",
    });
    await services.upsertUnit({
      workUid: container.work.uid,
      unitKind: "volume",
      sortIndex: 2,
      numberLabel: "2",
      title: "Vol 2",
      characterCount: 100000,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });
    const containerDetail = await services.getWorkDetail(container.work.uid);
    expect(findBestJitenUnitForWork(proposed, containerDetail)).toBeNull();
  });

  it("syncs Jiten series across existing volumes + scaffolds unowned volumes and matches subsequent EPUB imports", async () => {
    const services = createMockServices();
    vi.spyOn(services, "downloadAndStoreCover").mockImplementation(
      async (url: string) => `sha-${url.replace(/[^a-z0-9]/gi, "_")}`,
    );

    const series = await services.createSeries({
      title: "薬屋のひとりごと",
    });

    // Existing Vol 1 already has an exact Hoshi EPUB character count (113,450) on unit "1"
    const existingVol1 = await services.createWork({
      title: "薬屋のひとりごと 1",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 0,
      unitCountTarget: 1,
      extraData: {},
      tagUids: [],
      seriesUid: series.uid,
      seriesOrder: 1,
      seriesLabel: "Vol. 1",
    });
    await services.upsertUnit({
      workUid: existingVol1.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "薬屋のひとりごと 1",
      characterCount: 113450,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });

    const snapBefore = await services.getLibrarySnapshot();
    const proposed = makeSampleJitenSeriesDeck();
    const alignments = matchJitenUnitsToWorks(proposed, snapBefore.works, {
      seriesTitle: series.title,
      targetSeriesUid: series.uid,
    });

    const syncResult = await applyJitenSeriesVolumeSync({
      services,
      proposed,
      existingSeries: series,
      existingWorks: snapBefore.works,
      rows: alignments.map((alignment) => ({
        alignment,
        action: alignment.matchedWorkUid
          ? { kind: "existing", workUid: alignment.matchedWorkUid }
          : { kind: "create" },
      })),
      updateSeriesMetadata: true,
      syncCharacterCounts: true,
      downloadVolumeCovers: true,
      overwriteExistingCovers: false,
      overwriteVolumeTitles: false,
    });

    expect(syncResult.updatedWorkUids).toEqual([existingVol1.work.uid]);
    expect(syncResult.createdWorkUids).toHaveLength(3);
    expect(syncResult.series.unitCountTarget).toBe(4);
    expect(syncResult.series.extraData["Source (Jiten)"]).toBe(
      "https://jiten.moe/decks/media/900",
    );

    // Existing Vol 1 was enriched without adding a duplicate unit or clobbering its real EPUB character count
    const vol1After = await services.getWorkDetail(existingVol1.work.uid);
    expect(vol1After.units).toHaveLength(1);
    expect(vol1After.units[0].characterCount).toBe(113450);
    expect(vol1After.work.characterCountTarget).toBe(112000);
    expect(vol1After.work.extraData["Jiten Difficulty"]).toBe("3.8");
    expect(vol1After.work.extraData["Source (Jiten)"]).toBe(
      "https://jiten.moe/decks/media/901",
    );

    // Pre-scaffolded Vol 2 has 1 unbound unit with Jiten's character count and matches subsequent EPUB imports
    const snapAfter = await services.getLibrarySnapshot();
    const matchedForVol2Import = findMatchingSeriesVolumeWork(snapAfter.works, {
      seriesUid: series.uid,
      targetOrder: 2,
      volumeLabel: "2",
    });
    expect(matchedForVol2Import).toBeDefined();
    expect(matchedForVol2Import?.title).toBe("薬屋のひとりごと 第2巻");
    expect(matchedForVol2Import?.trackingStatus).toBe("Not Started");
    expect(matchedForVol2Import?.characterCountTarget).toBe(118500);

    // Single-file drop by seriesTitle + volumeLabel also resolves to the pre-scaffolded Vol 2 work
    const matchedSingleDrop = findMatchingSeriesVolumeWork(snapAfter.works, {
      seriesTitle: "薬屋のひとりごと",
      volumeLabel: "02",
    });
    expect(matchedSingleDrop?.uid).toBe(matchedForVol2Import?.uid);
  });
});
