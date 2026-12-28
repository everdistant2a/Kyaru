import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffMergeModal } from "../importers/DiffMergeModal";
import { createMockServices } from "../services/mock";
import { SeriesJitenModal } from "./SeriesJitenModal";

afterEach(() => {
  cleanup();
});

const SAMPLE_JITEN_SEARCH_JSON = JSON.stringify({
  data: [
    {
      deckId: 900,
      originalTitle: "無職転生",
      mediaType: "Novel",
      characterCount: 340000,
      difficulty: 3.9,
    },
  ],
});

const SAMPLE_JITEN_DETAIL_JSON = JSON.stringify({
  data: {
    mainDeck: {
      deckId: 900,
      originalTitle: "無職転生",
      mediaType: "Novel",
      description: "<p>異世界転生ファンタジー。</p>",
      coverName: "900/series.jpg",
      characterCount: 340000,
      difficulty: 3.9,
    },
    subDecks: [
      {
        deckId: 901,
        originalTitle: "無職転生 1",
        characterCount: 110000,
        difficulty: 3.6,
        coverName: "901/v1.jpg",
      },
      {
        deckId: 902,
        originalTitle: "無職転生 2",
        characterCount: 115000,
        difficulty: 3.9,
        coverName: "902/v2.jpg",
      },
      {
        deckId: 903,
        originalTitle: "無職転生 3",
        characterCount: 115000,
        difficulty: 4.1,
        coverName: "903/v3.jpg",
      },
    ],
  },
});

describe("SeriesJitenModal & DiffMergeModal Jiten volume integration", () => {
  it("aligns Jiten sub-decks to series volumes, scaffolds unowned volumes on toggle, and applies mapping", async () => {
    const services = createMockServices();
    vi.spyOn(services, "downloadAndStoreCover").mockImplementation(
      async (url: string) => `sha-${url.replace(/[^a-z0-9]/gi, "_")}`,
    );
    vi.spyOn(services, "fetchExternalText").mockImplementation(async (url: string) => {
      if (url.includes("get-media-decks")) return SAMPLE_JITEN_SEARCH_JSON;
      if (url.includes("/900/detail")) return SAMPLE_JITEN_DETAIL_JSON;
      throw new Error(`Unexpected URL: ${url}`);
    });

    const series = await services.createSeries({ title: "無職転生" });
    const vol1 = await services.createWork({
      title: "無職転生 1",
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

    const snap = await services.getLibrarySnapshot();
    const onSynced = vi.fn();
    const onClose = vi.fn();

    render(
      <SeriesJitenModal
        services={services}
        open={true}
        series={series}
        allWorks={snap.works}
        onClose={onClose}
        onSynced={onSynced}
      />,
    );

    // Auto-searches series title -> select the Jiten deck hit
    const hitBtn = await screen.findByRole("button", { name: /無職転生/i });
    fireEvent.click(hitBtn);

    // Alignment matrix renders with Vol. 1 matched and Vols. 2-3 defaulting to skip
    const vol1Select = (await screen.findByLabelText(
      "Target volume for Vol. 1",
    )) as HTMLSelectElement;
    const vol2Select = screen.getByLabelText(
      "Target volume for Vol. 2",
    ) as HTMLSelectElement;
    expect(vol1Select.value).toBe(`work:${vol1.work.uid}`);
    expect(vol2Select.value).toBe("skip");

    // Toggle scaffolding "Not Started" volume cards for the 2 unowned volumes
    const scaffoldToggle = screen.getByLabelText(
      /Create “Not Started” volume cards for 2 unowned Jiten volumes/i,
    );
    fireEvent.click(scaffoldToggle);
    expect(vol2Select.value).toBe("create");

    fireEvent.click(screen.getByRole("button", { name: /Apply Jiten Mapping/i }));

    await waitFor(() => {
      expect(onSynced).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    const afterSnap = await services.getLibrarySnapshot();
    const seriesMembers = afterSnap.works.filter((w) => w.seriesUid === series.uid);
    expect(seriesMembers).toHaveLength(3);
    const enrichedVol1 = await services.getWorkDetail(vol1.work.uid);
    expect(enrichedVol1.work.characterCountTarget).toBe(110000);
    expect(enrichedVol1.work.extraData["Jiten Difficulty"]).toBe("3.6");
  });

  it("auto-scopes DiffMergeModal to the matching Jiten volume when enriching an individual volume Work", async () => {
    const services = createMockServices();
    vi.spyOn(services, "previewCover").mockResolvedValue(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    vi.spyOn(services, "downloadAndStoreCover").mockResolvedValue("sha-vol2-cover");
    vi.spyOn(services, "fetchExternalText").mockImplementation(async (url: string) => {
      if (url.includes("/900/detail")) return SAMPLE_JITEN_DETAIL_JSON;
      return SAMPLE_JITEN_SEARCH_JSON;
    });

    const vol2 = await services.createWork({
      title: "無職転生 第2巻",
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
      title: "無職転生 第2巻",
      characterCount: 0,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });
    const vol2Detail = await services.getWorkDetail(vol2.work.uid);

    const onApplied = vi.fn();
    render(
      <DiffMergeModal
        services={services}
        existingDetail={vol2Detail}
        onApplied={onApplied}
        onClose={vi.fn()}
      />,
    );

    // Search input pre-fills with the series stem ("無職転生") rather than the volume suffix
    const searchInput = screen.getByPlaceholderText(
      /Search title across recommended providers or paste any provider URL/i,
    ) as HTMLInputElement;
    expect(searchInput.value).toBe("無職転生");

    fireEvent.change(searchInput, {
      target: { value: "https://jiten.moe/decks/media/900" },
    });
    fireEvent.submit(searchInput.closest("form")!);

    // Target Jiten Volume selector auto-selects sortIndex "2" (無職転生 2)
    const scopeSelect = (await screen.findByLabelText(
      "Target Jiten Volume",
    )) as HTMLSelectElement;
    expect(scopeSelect.value).toBe("2");

    // Apply selected fields and verify Volume 2 received sub-deck #902's stats (not series total 340,000 or 3 child units)
    fireEvent.click(screen.getByRole("button", { name: /Apply Selected/i }));

    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });

    const updatedVol2 = await services.getWorkDetail(vol2.work.uid);
    expect(updatedVol2.units).toHaveLength(1);
    expect(updatedVol2.units[0].characterCount).toBe(115000);
    expect(updatedVol2.work.characterCountTarget).toBe(115000);
    expect(updatedVol2.work.extraData["Source (Jiten)"]).toBe(
      "https://jiten.moe/decks/media/902",
    );
    expect(updatedVol2.work.extraData["Jiten Difficulty"]).toBe("3.9");
  });
});
