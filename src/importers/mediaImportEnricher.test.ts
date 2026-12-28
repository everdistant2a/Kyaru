import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import {
  clearCoverPreviewCache,
  commitCachedCover,
  decodeDataUrlToBytes,
  fetchPreviewCoverCached,
} from "./coverCache";
import {
  computeMetadataDiff,
  detectPresetFromSelection,
  selectionForPreset,
  summarizeDiffSelection,
} from "./diffEngine";
import {
  rankSearchableProvidersForCategory,
  searchRecommendedProviders,
} from "./index";
import {
  applyMediaImportMetadata,
  cleanMediaReleaseTitle,
  findMatchingSeriesByStem,
  findSeriesMemorySource,
  pickHighConfidenceHit,
} from "./mediaImportEnricher";
import type { ProposedMetadata } from "./types";

describe("mediaImportEnricher & importer simplification", () => {
  beforeEach(() => {
    clearCoverPreviewCache();
  });

  it("strips fansub/codec noise and extracts season or volume markers", () => {
    const s2 = cleanMediaReleaseTitle(
      "[SubsPlease] Sousou no Frieren S02 (1080p) [HEVC].mkv",
    );
    expect(s2.cleanTitle).toBe("Sousou no Frieren S02");
    expect(s2.seriesStem).toBe("Sousou no Frieren");
    expect(s2.seasonNumber).toBe(2);
    expect(s2.seasonLabel).toBe("Season 2");

    const jpSeason = cleanMediaReleaseTitle("薬屋のひとりごと 第2期 (1080p)");
    expect(jpSeason.seriesStem).toBe("薬屋のひとりごと");
    expect(jpSeason.seasonNumber).toBe(2);
    expect(jpSeason.seasonLabel).toBe("Season 2");

    const vol = cleanMediaReleaseTitle("薬屋のひとりごと 4.epub");
    expect(vol.seriesStem).toBe("薬屋のひとりごと");
    expect(vol.volumeLabel).toBe("4");
    expect(vol.volumeOrder).toBe(4);
  });

  it("ranks searchable providers by media category and isolates search errors", async () => {
    expect(
      rankSearchableProvidersForCategory("Reading", "Light Novel").map(
        (p) => p.id,
      )[0],
    ).toBe("jiten");
    expect(
      rankSearchableProvidersForCategory("Reading", "Manga").map((p) => p.id)[0],
    ).toBe("anilist");
    expect(
      rankSearchableProvidersForCategory("Watching", "Anime").map(
        (p) => p.id,
      )[0],
    ).toBe("anilist");
    expect(
      rankSearchableProvidersForCategory("Playing", "Visual Novel").map(
        (p) => p.id,
      )[0],
    ).toBe("vndb");

    // Simulate AniList succeeding while Jiten throws
    const fetchText = vi.fn(async (url: string) => {
      if (url.includes("anilist")) {
        return JSON.stringify({
          data: {
            Page: {
              media: [
                {
                  id: 154587,
                  type: "ANIME",
                  format: "TV",
                  title: { native: "葬送のフリーレン", romaji: "Sousou no Frieren" },
                  siteUrl: "https://anilist.co/anime/154587",
                },
              ],
            },
          },
        });
      }
      throw new Error("Jiten timeout");
    });

    const res = await searchRecommendedProviders("葬送のフリーレン", fetchText, {
      category: "Watching",
      subcategory: "Anime",
      maxProviders: 2,
    });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0].provider).toBe("anilist");
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].provider).toBe("jiten");

    const autoPick = pickHighConfidenceHit(
      "葬送のフリーレン",
      res.hits,
      "Watching",
      "Anime",
    );
    expect(autoPick?.externalId).toBe("154587");
  });

  it("computes fill_empty vs overwrite_all presets while protecting gsm_sync", async () => {
    const services = createMockServices();
    const detail = await services.createWork({
      title: "Custom Title",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "My notes",
      characterCountTarget: 0,
      unitCountTarget: 0,
      extraData: { gsm_sync: "keep-me" },
      tagUids: [],
    });

    const proposed: ProposedMetadata = {
      provider: "jiten",
      providerLabel: "Jiten.moe",
      sourceKey: "Source (Jiten)",
      sourceUrl: "https://jiten.moe/decks/media/999/detail",
      title: "Canonical Title",
      category: "Reading",
      subcategory: "Light Novel",
      description: "Provider description",
      characterCountTarget: 120000,
      extraData: {
        "Source (Jiten)": "https://jiten.moe/decks/media/999/detail",
        gsm_sync: "should-not-overwrite",
      },
      tags: [{ namespace: "genre", name: "Fantasy", color: "#6366f1" }],
      units: [],
      fieldSources: {},
    };

    const plan = computeMetadataDiff(detail, proposed);
    const fillEmpty = selectionForPreset(plan, "fill_empty");
    expect(fillEmpty.selectedScalars.has("title")).toBe(false);
    expect(fillEmpty.selectedScalars.has("description")).toBe(false);
    expect(fillEmpty.selectedScalars.has("characterCountTarget")).toBe(true);
    expect(fillEmpty.selectedExtraKeys.has("gsm_sync")).toBe(false);
    expect(detectPresetFromSelection(plan, fillEmpty)).toBe("fill_empty");

    const overwriteAll = selectionForPreset(plan, "overwrite_all");
    expect(overwriteAll.selectedScalars.has("title")).toBe(true);
    expect(overwriteAll.selectedScalars.has("description")).toBe(true);
    expect(overwriteAll.selectedExtraKeys.has("gsm_sync")).toBe(false);
    expect(detectPresetFromSelection(plan, overwriteAll)).toBe("overwrite_all");

    const summary = summarizeDiffSelection(plan, overwriteAll);
    expect(summary.totalSelected).toBeGreaterThan(0);
  });

  it("deduplicates previewCover and commits cached bytes via uploadCoverBytes without re-downloading", async () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    expect(decodeDataUrlToBytes(dataUrl)?.length).toBeGreaterThan(0);

    const previewCover = vi.fn(async () => dataUrl);
    const uploadCoverBytes = vi.fn(async () => "sha256-cached-cover");
    const downloadAndStoreCover = vi.fn(async () => "sha256-redownloaded");

    const [a, b] = await Promise.all([
      fetchPreviewCoverCached({ previewCover }, "https://example.com/cover.png"),
      fetchPreviewCoverCached({ previewCover }, "https://example.com/cover.png"),
    ]);
    expect(a).toBe(dataUrl);
    expect(b).toBe(dataUrl);
    expect(previewCover).toHaveBeenCalledTimes(1);

    const sha = await commitCachedCover(
      { previewCover, uploadCoverBytes, downloadAndStoreCover },
      "https://example.com/cover.png",
    );
    expect(sha).toBe("sha256-cached-cover");
    expect(uploadCoverBytes).toHaveBeenCalledTimes(1);
    expect(downloadAndStoreCover).not.toHaveBeenCalled();
  });

  it("supports Series Memory and per-volume Jiten enrichment without scaffolding unimported units", async () => {
    const services = createMockServices();
    const series = await services.createSeries({
      title: "薬屋のひとりごと",
      extraData: {
        "Source (Jiten)": "https://jiten.moe/decks/media/42/detail",
      },
    });
    const matchedSeries = findMatchingSeriesByStem([series], "薬屋のひとりごと");
    expect(matchedSeries?.uid).toBe(series.uid);

    const memory = findSeriesMemorySource(series);
    expect(memory?.provider.id).toBe("jiten");
    expect(memory?.url).toBe("https://jiten.moe/decks/media/42/detail");

    const vol2 = await services.createWork({
      title: "薬屋のひとりごと 2",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 0,
      unitCountTarget: 0,
      extraData: {},
      tagUids: [],
      seriesUid: series.uid,
      seriesOrder: 2,
      seriesLabel: "Vol. 2",
    });

    const jitenProposed: ProposedMetadata = {
      provider: "jiten",
      providerLabel: "Jiten.moe",
      sourceKey: "Source (Jiten)",
      sourceUrl: "https://jiten.moe/decks/media/42/detail",
      title: "薬屋のひとりごと",
      category: "Reading",
      subcategory: "Light Novel",
      description: "Mystery in the inner palace.",
      extraData: {
        "Source (Jiten)": "https://jiten.moe/decks/media/42/detail",
        "Jiten Difficulty": "4/10",
      },
      tags: [{ namespace: "genre", name: "Mystery", color: "#6366f1" }],
      units: [
        {
          unitKind: "volume",
          sortIndex: 1,
          numberLabel: "1",
          title: "Volume 1",
          characterCount: 110000,
          pageCount: 0,
          durationSeconds: 0,
          sourceUrl: "https://jiten.moe/decks/media/101/detail",
        },
        {
          unitKind: "volume",
          sortIndex: 2,
          numberLabel: "2",
          title: "Volume 2",
          characterCount: 118420,
          pageCount: 0,
          durationSeconds: 0,
          sourceUrl: "https://jiten.moe/decks/media/102/detail",
        },
        {
          unitKind: "volume",
          sortIndex: 3,
          numberLabel: "3",
          title: "Volume 3",
          characterCount: 125000,
          pageCount: 0,
          durationSeconds: 0,
          sourceUrl: "https://jiten.moe/decks/media/103/detail",
        },
      ],
      fieldSources: {},
    };

    const result = await applyMediaImportMetadata({
      services,
      proposed: jitenProposed,
      series,
      workUids: [vol2.work.uid],
      scaffoldUnimportedUnits: false,
    });
    expect(result.seriesUpdated).toBe(true);
    expect(result.matchedJitenVolumeCount).toBe(1);

    const updatedVol2 = await services.getWorkDetail(vol2.work.uid);
    expect(updatedVol2.work.characterCountTarget).toBe(118420);
    expect(updatedVol2.work.extraData["Source (Jiten)"]).toBe(
      "https://jiten.moe/decks/media/102/detail",
    );
    expect(updatedVol2.units).toHaveLength(0);
  });

  it("persists AniList ID onto Watch works so JimakuSearchModal can resolve AL#<id>", async () => {
    const services = createMockServices();
    const show = await services.createWork({
      title: "葬送のフリーレン",
      variant: "",
      category: "Watching",
      subcategory: "Anime",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 0,
      unitCountTarget: 0,
      extraData: {},
      tagUids: [],
    });

    const anilistProposed: ProposedMetadata = {
      provider: "anilist",
      providerLabel: "AniList",
      sourceKey: "Source (AniList)",
      sourceUrl: "https://anilist.co/anime/154587",
      title: "葬送のフリーレン",
      category: "Watching",
      subcategory: "Anime",
      description: "After a 10-year quest...",
      unitCountTarget: 28,
      extraData: {
        "Source (AniList)": "https://anilist.co/anime/154587",
      },
      tags: [{ namespace: "genre", name: "Adventure", color: "#6366f1" }],
      units: [],
      fieldSources: {},
    };

    await applyMediaImportMetadata({
      services,
      proposed: anilistProposed,
      workUids: [show.work.uid],
      scaffoldUnimportedUnits: false,
    });

    const updated = await services.getWorkDetail(show.work.uid);
    expect(updated.work.extraData["AniList ID"]).toBe("154587");
    expect(updated.work.extraData["Source (AniList)"]).toBe(
      "https://anilist.co/anime/154587",
    );
  });
});
