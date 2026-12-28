import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EpubImportModal } from "../reader/EpubImportModal";
import { createMockServices } from "../services/mock";
import type {
  BookshelfWork,
  DownloadSyncedMediaResult,
  EpubImportPreview,
  ImportedEpubResult,
  ImportEpubTargetInput,
  SyncTransferProgress,
} from "../services/types";
import { BookshelfView } from "./BookshelfView";

afterEach(() => {
  cleanup();
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
});

function makePreview(overrides: Partial<EpubImportPreview>): EpubImportPreview {
  return {
    fileName: "book.epub",
    sizeBytes: 120_000,
    sha256: "sha-default",
    rawTitle: "Book 1",
    cleanedTitle: "Book 1",
    strippedTags: [],
    author: "Author",
    publisher: null,
    language: "ja",
    bookId: "book-id",
    totalChars: 80_000,
    chapterCount: 10,
    direction: "rtl",
    suggestedWorkTitle: "Book",
    suggestedUnitTitle: "Book 1",
    suggestedNumberLabel: "1",
    suggestedUnitKind: "volume",
    matchedWorkUid: null,
    matchedWorkTitle: null,
    coverPreviewDataUrl: null,
    ...overrides,
  };
}

function makeImportedResult(
  workUid: string,
  workTitle: string,
  unitUid: string,
  numberLabel: string,
  unitTitle: string,
): ImportedEpubResult {
  const now = Date.now();
  return {
    work: {
      work: {
        uid: workUid,
        title: workTitle,
        variant: "",
        category: "Reading",
        subcategory: "Light Novel",
        status: "Active",
        trackingStatus: "Ongoing",
        language: "Japanese",
        description: "",
        coverBlobSha256: null,
        characterCountTarget: 0,
        unitCountTarget: 0,
        extraData: {},
        createdAt: now,
        updatedAt: now,
        updatedByDeviceId: "test-device",
      },
      tags: [],
      units: [],
      seriesUnits: [],
    },
    unit: {
      uid: unitUid,
      workUid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel,
      title: unitTitle,
      characterCount: 80_000,
      pageCount: 0,
      durationSeconds: 0,
      coverBlobSha256: null,
      trackingStatus: "Ongoing",
      mediaAssetUri: `managed://${unitUid}.epub`,
      mediaAssetSha256: unitUid,
      readerProgressJson: "{}",
      createdAt: now,
      updatedAt: now,
      updatedByDeviceId: "test-device",
    },
    mediaAsset: {
      unitUid,
      workUid,
      sourceKind: "managed",
      mediaAssetUri: `managed://${unitUid}.epub`,
      mediaAssetSha256: unitUid,
      assetKind: "epub",
      mimeType: "application/epub+zip",
      fileName: `${unitUid}.epub`,
      sizeBytes: 120_000,
      exists: true,
    },
    manifest: {
      unitUid,
      bookId: unitUid,
      title: unitTitle,
      rawTitle: unitTitle,
      strippedTags: [],
      direction: "rtl",
      totalChars: 80_000,
      spine: [],
      toc: [],
      stylesheetHrefs: [],
    },
    createdWork: false,
    createdUnit: true,
  };
}

describe("BookshelfView", () => {
  it("lists only bound active Reading works without telemetry stats, drills into Volumes, opens Reader, and launches EPUB import", async () => {
    const services = createMockServices();
    const onTitleChange = vi.fn();
    const onOpenReader = vi.fn();

    render(
      <BookshelfView
        services={services}
        onTitleChange={onTitleChange}
        onOpenReader={onOpenReader}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上")).toBeTruthy();
      expect(screen.getByText("よつばと!")).toBeTruthy();
    });

    // Non-Reading works never appear on the Reading bookshelf
    expect(screen.queryByText("葬送のフリーレン")).toBeNull();
    expect(screen.queryByText("ゆる言語学ラジオ")).toBeNull();
    expect(screen.queryByText("STEINS;GATE")).toBeNull();
    expect(screen.queryByText("ペルソナ5 ザ・ロイヤル")).toBeNull();

    // Shelf root stays 100% stat-free and sets Hyprland-safe title
    expect(onTitleChange).toHaveBeenCalledWith("Bookshelf");
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
    expect(screen.queryByRole("button", { name: /Log Session/i })).toBeNull();

    // Percentage-only progress on grid cards (never Ch. X or p. X / Y)
    expect(document.body.textContent).not.toMatch(/\bCh\.\s*\d+/i);
    expect(document.body.textContent).not.toMatch(/\bp\.\s*\d+\s*\/\s*\d+/i);

    // Format filter isolates Manga vs Novels
    fireEvent.click(screen.getByRole("button", { name: "Manga" }));
    await waitFor(() => {
      expect(screen.queryByText("本好きの下剋上")).toBeNull();
      expect(screen.getByText("よつばと!")).toBeTruthy();
    });
    // Two "All" buttons exist (format + bookmark filters); click format group's "All"
    const formatAll = screen
      .getByRole("group", { name: "Format filter" })
      .querySelector("button")!;
    fireEvent.click(formatAll);
    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上")).toBeTruthy();
    });

    // Multi-volume series cards show "Read Series" CTA
    const bookwormCard = screen.getByText("本好きの下剋上").closest(".group") as HTMLElement;
    expect(within(bookwormCard).getByText("Read Series")).toBeTruthy();
    expect(screen.queryByText("Open Bookshelf")).toBeNull();

    // Open multi-volume series view
    fireEvent.click(screen.getByText("本好きの下剋上"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Volumes" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Relink Folder" })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: /Bind File/i }).length).toBeGreaterThan(0);
    });
    expect(onTitleChange).toHaveBeenCalledWith("本好きの下剋上");
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
    expect(screen.queryByRole("button", { name: /Log Session/i })).toBeNull();

    // Volume rows display percentage-only progress (42%, never Ch. 5 · 42%)
    expect(screen.getByText("42%")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\bCh\.\s*\d+/i);
    expect(document.body.textContent).not.toMatch(/\bp\.\s*\d+\s*\/\s*\d+/i);

    // Launching Read calls onOpenReader with bound unit
    const readBtns = screen
      .getAllByRole("button", { name: /^Read/i })
      .filter((btn) => !(btn as HTMLButtonElement).disabled);
    fireEvent.click(readBtns[0]);
    expect(onOpenReader).toHaveBeenCalledTimes(1);
    expect(onOpenReader).toHaveBeenCalledWith("work-bookworm", expect.any(String));

    // Import Novel modal opens from the Bookworm series header
    fireEvent.click(screen.getByRole("button", { name: "Import Novel" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Import Novel/i })).toBeTruthy();
    });
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
  });

  it("displays percentage-only progress for novels and manga even if legacy Ch. X or p. X / Y labels arrive from storage", async () => {
    const services = createMockServices();
    const legacyBookshelf: BookshelfWork[] = [
      {
        kind: "work",
        seriesUid: null,
        uid: "work-single-novel",
        title: "無職転生 1",
        variant: "",
        subcategory: "Light Novel",
        description: "",
        coverBlobSha256: null,
        updatedAt: 2000,
        lastReadAt: 2000,
        resumeUnitUid: "u-novel-1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 42,
        bookmarkSummary: "Ch. 4 · 42%",
        isFinished: false,
        boundUnitCount: 1,
        units: [
          {
            uid: "u-novel-1",
            workUid: "work-single-novel",
            workTitle: "無職転生 1",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "無職転生 1",
            coverBlobSha256: null,
            mediaAssetUri: "managed://novel1.epub",
            mediaAssetSha256: "sha-n1",
            surface: "epub",
            assetBadge: "EPUB",
            percentComplete: 42,
            progressLabel: "Ch. 4 · 42%",
            lastOpenedAt: 2000,
            isBound: true,
            isFinished: false,
          },
        ],
      },
      {
        kind: "work",
        seriesUid: null,
        uid: "work-single-manga",
        title: "よつばと! 1",
        variant: "",
        subcategory: "Manga",
        description: "",
        coverBlobSha256: null,
        updatedAt: 1000,
        lastReadAt: 1000,
        resumeUnitUid: "u-manga-1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 0,
        bookmarkSummary: "p. 45 / 180",
        isFinished: false,
        boundUnitCount: 1,
        units: [
          {
            uid: "u-manga-1",
            workUid: "work-single-manga",
            workTitle: "よつばと! 1",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "よつばと! 1",
            coverBlobSha256: null,
            mediaAssetUri: "managed://yotsuba1.cbz",
            mediaAssetSha256: "sha-m1",
            surface: "manga",
            assetBadge: "CBZ",
            percentComplete: 0,
            progressLabel: "p. 45 / 180",
            lastOpenedAt: 1000,
            isBound: true,
            isFinished: false,
          },
        ],
      },
    ];

    vi.spyOn(services, "getReadingBookshelf").mockResolvedValue(legacyBookshelf);

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("無職転生 1")).toBeTruthy();
      expect(screen.getByText("よつばと! 1")).toBeTruthy();
    });

    expect(screen.getByText("42%")).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\bCh\.\s*\d+/i);
    expect(document.body.textContent).not.toMatch(/\bp\.\s*\d+\s*\/\s*\d+/i);
  });

  it("exposes separate Import Novel and Import Manga buttons in the bookshelf toolbar", async () => {
    const services = createMockServices();
    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Import Novel" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Import Novel/i })).toBeTruthy();
    });
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
    fireEvent.click(screen.getByRole("button", { name: "Close import modal" }));

    fireEvent.click(screen.getByRole("button", { name: "Import Manga" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Import Manga/i })).toBeTruthy();
      expect(screen.getByText(/popup dictionary/i)).toBeTruthy();
    });
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
  });

  it("shows synced digital books without local URI with a 'Bind file' badge and opens bind modal, while excluding manually tracked physical books", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();

    // Create a manually tracked physical book (no URI, no SHA-256, no reader progress)
    const physical = await services.createWork({
      title: "紙の文庫本",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 100_000,
      unitCountTarget: 1,
      extraData: {},
      tagUids: [],
    });
    await services.upsertUnit({
      workUid: physical.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "紙の文庫本 1",
      characterCount: 100_000,
      pageCount: 250,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });

    // Create a synced digital book (has reader progress from another device, but no local mediaAssetUri)
    const syncedDigital = await services.createWork({
      title: "同期された電子書籍",
      variant: "",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 90_000,
      unitCountTarget: 1,
      extraData: {},
      tagUids: [],
    });
    const syncedUnit = await services.upsertUnit({
      workUid: syncedDigital.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "同期された電子書籍 1",
      characterCount: 90_000,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });
    await services.saveUnitReaderProgress({
      unitUid: syncedUnit.uid,
      progress: {
        schemaVersion: 1,
        activeSurface: "epub",
        percentComplete: 35,
        epub: {
          bookmark: { chapterIndex: 2, progress: 0.35, characterCount: 31_500 },
          highlights: [],
        },
        updatedAt: Date.now(),
        lastOpenedAt: Date.now(),
      },
    });

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("同期された電子書籍")).toBeTruthy();
    });

    // Manually tracked physical book stays excluded from Bookshelf
    expect(screen.queryByText("紙の文庫本")).toBeNull();

    // Synced-but-unbound digital book displays 'Bind file' cover badge and hover CTA
    const bindBadges = screen.getAllByText("Bind file");
    expect(bindBadges.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Clicking the card opens MediaAssetBindModal instead of launching the reader
    fireEvent.click(screen.getByText("同期された電子書籍"));
    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: /Bind unit media asset/i }),
      ).toBeTruthy();
    });
    expect(onOpenReader).not.toHaveBeenCalled();
  });

  it("hydrates and persists bookshelf preferences via portable UI prefs without clobbering sibling keys", async () => {
    const services = createMockServices();
    await services.savePortableUiPrefs({
      themeMode: "kyaru-light",
      bookshelfPrefs: {
        formatFilter: "manga",
        progressFilter: "all",
        sortBy: "title",
        gridZoom: 115,
      },
    });

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
      />,
    );

    // Hydrates manga filter & 115% zoom from portable UI prefs
    await waitFor(() => {
      expect(screen.getByText("115%")).toBeTruthy();
      expect(screen.getByText("よつばと!")).toBeTruthy();
      expect(screen.queryByText("本好きの下剋上")).toBeNull();
    });

    // Changing zoom saves merged bookshelfPrefs while preserving themeMode
    fireEvent.click(screen.getByRole("button", { name: "Zoom in covers" }));
    await waitFor(async () => {
      const saved = await services.getPortableUiPrefs();
      expect(saved.themeMode).toBe("kyaru-light");
      expect(saved.bookshelfPrefs).toEqual(
        expect.objectContaining({
          formatFilter: "manga",
          sortBy: "title",
          gridZoom: 130,
        }),
      );
    });
  });

  it("displays unboxed Cloud size with tabular-nums on cloud-available single-book cards, shows live download progress, and opens the reader on completion", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();
    const onShelfMutated = vi.fn();

    const cloudSize = Math.round(4.2 * 1024 * 1024);
    let isDownloaded = false;

    vi.spyOn(services, "getReadingBookshelf").mockImplementation(async () => [
      {
        kind: "work",
        seriesUid: null,
        uid: "work-cloud-manga",
        title: "クラウド漫画 1",
        variant: "",
        subcategory: "Manga",
        description: "",
        coverBlobSha256: null,
        updatedAt: 3000,
        lastReadAt: 3000,
        resumeUnitUid: "unit-cloud-1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 0,
        bookmarkSummary: "Unread",
        isFinished: false,
        boundUnitCount: isDownloaded ? 1 : 0,
        units: [
          {
            uid: "unit-cloud-1",
            workUid: "work-cloud-manga",
            workTitle: "クラウド漫画 1",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "クラウド漫画 1",
            coverBlobSha256: null,
            mediaAssetUri: isDownloaded ? "managed://abc123.cbz" : null,
            mediaAssetSha256: "abc123",
            surface: "manga",
            assetBadge: isDownloaded ? "CBZ · Managed" : null,
            percentComplete: 0,
            progressLabel: "Unread",
            lastOpenedAt: null,
            isBound: isDownloaded,
            isFinished: false,
            cloudAvailable: !isDownloaded,
            cloudSizeBytes: isDownloaded ? null : cloudSize,
            cloudMokuroSha256: isDownloaded ? null : "mokuro-abc123",
          },
        ],
      },
    ]);

    let progressCb: ((p: SyncTransferProgress) => void) | null = null;
    vi.spyOn(services, "subscribeMediaDownloadProgress").mockImplementation(
      async (cb) => {
        progressCb = cb;
        return () => {
          progressCb = null;
        };
      },
    );

    let resolveDownload!: (res: DownloadSyncedMediaResult) => void;
    const downloadSpy = vi
      .spyOn(services, "downloadSyncedUnitMedia")
      .mockImplementation(
        () =>
          new Promise<DownloadSyncedMediaResult>((resolve) => {
            resolveDownload = resolve;
          }),
      );

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
        onShelfMutated={onShelfMutated}
      />,
    );

    const cloudIndicator = await screen.findByText("Cloud · 4.2 MB");
    expect(cloudIndicator.closest("span")?.parentElement?.className).toContain(
      "tabular-nums",
    );
    expect(screen.queryByText("Bind file")).toBeNull();
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Clicking the card starts on-demand download
    fireEvent.click(screen.getByText("クラウド漫画 1"));

    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith("unit-cloud-1");
      expect(progressCb).not.toBeNull();
    });

    // Emit live progress tick and verify tabular-nums progress display
    await act(async () => {
      progressCb?.({
        unitUid: "unit-cloud-1",
        sha256: "abc123",
        bytesTransferred: Math.round(2.1 * 1024 * 1024),
        totalBytes: cloudSize,
      });
    });

    const progressMatches = await screen.findAllByText("Downloading · 2.1 / 4.2 MB");
    expect(progressMatches.length).toBeGreaterThanOrEqual(1);
    expect(
      progressMatches.some(
        (el) => el.closest("span")?.parentElement?.className.includes("tabular-nums"),
      ),
    ).toBe(true);

    // Complete download -> refreshes bookshelf and opens reader
    isDownloaded = true;
    await act(async () => {
      resolveDownload({
        unitUid: "unit-cloud-1",
        mediaAssetUri: "managed://abc123.cbz",
        mediaAssetSha256: "abc123",
        mokuroAssetUri: "managed://mokuro-abc123.mokuro",
        bytesDownloaded: cloudSize,
      });
    });

    await waitFor(() => {
      expect(onShelfMutated).toHaveBeenCalledTimes(1);
      expect(onOpenReader).toHaveBeenCalledWith("work-cloud-manga", "unit-cloud-1");
    });
  });

  it("shows unboxed Cloud indicator and Download & Read button on series drill-down volume rows while keeping Bind File available", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();

    const cloudSize = Math.round(6.5 * 1024 * 1024);
    let vol2Downloaded = false;

    vi.spyOn(services, "getReadingBookshelf").mockImplementation(async () => [
      {
        kind: "work",
        seriesUid: null,
        uid: "work-series-cloud",
        title: "クラウド連載",
        variant: "",
        subcategory: "Manga",
        description: "",
        coverBlobSha256: null,
        updatedAt: 3000,
        lastReadAt: 3000,
        resumeUnitUid: "u-series-1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 50,
        bookmarkSummary: "Vol. 1 · 100%",
        isFinished: false,
        boundUnitCount: vol2Downloaded ? 2 : 1,
        units: [
          {
            uid: "u-series-1",
            workUid: "work-series-cloud",
            workTitle: "クラウド連載",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "クラウド連載 1",
            coverBlobSha256: null,
            mediaAssetUri: "managed://v1.cbz",
            mediaAssetSha256: "sha-v1",
            surface: "manga",
            assetBadge: "CBZ · Managed",
            percentComplete: 100,
            progressLabel: "Finished",
            lastOpenedAt: 3000,
            isBound: true,
            isFinished: true,
            cloudAvailable: false,
            cloudSizeBytes: null,
            cloudMokuroSha256: null,
          },
          {
            uid: "u-series-2",
            workUid: "work-series-cloud",
            workTitle: "クラウド連載",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 2,
            numberLabel: "2",
            title: "クラウド連載 2",
            coverBlobSha256: null,
            mediaAssetUri: vol2Downloaded ? "managed://v2.cbz" : null,
            mediaAssetSha256: "sha-v2",
            surface: "manga",
            assetBadge: vol2Downloaded ? "CBZ · Managed" : null,
            percentComplete: 0,
            progressLabel: "Unread",
            lastOpenedAt: null,
            isBound: vol2Downloaded,
            isFinished: false,
            cloudAvailable: !vol2Downloaded,
            cloudSizeBytes: vol2Downloaded ? null : cloudSize,
            cloudMokuroSha256: vol2Downloaded ? null : "mokuro-v2",
          },
        ],
      },
    ]);

    const downloadSpy = vi
      .spyOn(services, "downloadSyncedUnitMedia")
      .mockImplementation(async (unitUid) => {
        vol2Downloaded = true;
        return {
          unitUid,
          mediaAssetUri: "managed://v2.cbz",
          mediaAssetSha256: "sha-v2",
          mokuroAssetUri: "managed://mokuro-v2.mokuro",
          bytesDownloaded: cloudSize,
        };
      });

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
      />,
    );

    fireEvent.click(await screen.findByText("クラウド連載"));

    expect(await screen.findByText("Cloud · 6.5 MB")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Bind File/i })).toHaveLength(2);

    fireEvent.click(
      screen.getByRole("button", { name: /Download & Read/i }),
    );
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith("u-series-2");
      expect(onOpenReader).toHaveBeenCalledWith("work-series-cloud", "u-series-2");
    });
  });

  it("relinks a series folder directly via native pickLocalFolder on desktop and links local files in-place via pickLocalFile in MediaAssetBindModal", async () => {
    const services = createMockServices();
    const pickFolderSpy = vi
      .spyOn(services, "pickLocalFolder")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/mnt/books/bookworm");
    const relinkSpy = vi
      .spyOn(services, "relinkWorkMediaFolder")
      .mockResolvedValue({
        workUid: "work-bookworm",
        folderPath: "/mnt/books/bookworm",
        matchedCount: 2,
        skippedCount: 0,
        unmatchedUnitUids: [],
        matches: [],
      });
    const pickFileSpy = vi
      .spyOn(services, "pickLocalFile")
      .mockResolvedValue("/mnt/books/bookworm/vol2.epub");
    const bindLocalSpy = vi.spyOn(services, "bindUnitLocalMedia");

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByText("本好きの下剋上"));
    const relinkBtn = await screen.findByRole("button", {
      name: "Relink Folder",
    });

    // Cancel picker -> no manual input shown and no relink invoked
    fireEvent.click(relinkBtn);
    await waitFor(() => {
      expect(pickFolderSpy).toHaveBeenCalledWith(
        "Select Bookshelf Folder to Relink",
      );
    });
    expect(
      screen.queryByPlaceholderText(/\/path\/to\/bookshelf\/folder/i),
    ).toBeNull();
    expect(relinkSpy).not.toHaveBeenCalled();

    // Pick folder -> relinks immediately and shows status banner
    fireEvent.click(relinkBtn);
    await waitFor(() => {
      expect(relinkSpy).toHaveBeenCalledWith(
        "work-bookworm",
        "/mnt/books/bookworm",
      );
      expect(
        screen.getByText(/Matched 2 unit\(s\), skipped 0, unmatched 0\./i),
      ).toBeTruthy();
    });

    // Open Bind File modal -> Link Local File In-Place uses pickLocalFile with Reading filters
    fireEvent.click(screen.getAllByRole("button", { name: /Bind File/i })[0]);
    const linkLocalBtn = await screen.findByRole("button", {
      name: /Link Local File In-Place/i,
    });
    fireEvent.click(linkLocalBtn);

    await waitFor(() => {
      expect(pickFileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: expect.arrayContaining([
            expect.objectContaining({
              extensions: expect.arrayContaining(["epub", "cbz", "zip"]),
            }),
          ]),
        }),
      );
      expect(bindLocalSpy).toHaveBeenCalledWith(
        expect.any(String),
        "/mnt/books/bookworm/vol2.epub",
      );
    });
  });
});

describe("EpubImportModal Bookshelf grouping", () => {
  it("defaults similarly-named EPUBs to 1 Work per Volume linked under a shared Series and supports toggling to Single Work", async () => {
    const services = createMockServices();
    const onImported = vi.fn();
    const createSeriesSpy = vi.spyOn(services, "createSeries");

    const previewByFile: Record<string, EpubImportPreview> = {
      "mushoku_1.epub": makePreview({
        fileName: "mushoku_1.epub",
        sha256: "sha-mushoku-1",
        rawTitle: "無職転生 第一巻",
        cleanedTitle: "無職転生 第一巻",
        suggestedWorkTitle: "無職転生 第一巻",
        suggestedUnitTitle: "無職転生 第一巻",
        suggestedNumberLabel: "1",
      }),
      "mushoku_2.epub": makePreview({
        fileName: "mushoku_2.epub",
        sha256: "sha-mushoku-2",
        rawTitle: "無職転生 第二巻",
        cleanedTitle: "無職転生 第二巻",
        suggestedWorkTitle: "無職転生 第二巻",
        suggestedUnitTitle: "無職転生 第二巻",
        suggestedNumberLabel: "1",
      }),
    };

    vi.spyOn(services, "inspectUploadedEpubFile").mockImplementation(
      async (file: File) => {
        const preview = previewByFile[file.name];
        if (!preview) throw new Error(`Unexpected file: ${file.name}`);
        return preview;
      },
    );

    const capturedTargets: Array<{ fileName: string; target: ImportEpubTargetInput }> = [];
    vi.spyOn(services, "importUploadedEpubFile").mockImplementation(
      async (file: File, target?: ImportEpubTargetInput) => {
        capturedTargets.push({ fileName: file.name, target: target ?? {} });
        const resolvedWorkUid = target?.workUid ?? `work-mushoku-${capturedTargets.length}`;
        const resolvedWorkTitle = target?.workTitle ?? "無職転生";
        return makeImportedResult(
          resolvedWorkUid,
          resolvedWorkTitle,
          `unit-${capturedTargets.length}`,
          target?.numberLabel ?? String(capturedTargets.length),
          target?.unitTitle ?? file.name,
        );
      },
    );

    const { container } = render(
      <EpubImportModal
        services={services}
        existingWorks={[]}
        mode="novel"
        onImported={onImported}
        onClose={vi.fn()}
      />,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File(["epub-1"], "mushoku_1.epub", { type: "application/epub+zip" });
    const f2 = new File(["epub-2"], "mushoku_2.epub", { type: "application/epub+zip" });
    fireEvent.change(fileInput, { target: { files: [f1, f2] } });

    // Grouping card auto-detects similar series and pre-checks grouping
    expect(
      await screen.findByText(
        /These 2 books look like part of the same series — Group them\?/i,
      ),
    ).toBeTruthy();

    const groupToggle = screen.getByLabelText(
      /Group into Series/i,
    ) as HTMLInputElement;
    expect(groupToggle.checked).toBe(true);

    // Series Title is pre-filled with the derived series stem and editable
    const nameInput = screen.getByLabelText(/Series Title/i) as HTMLInputElement;
    expect(nameInput.value).toBe("無職転生");
    fireEvent.change(nameInput, {
      target: { value: "無職転生 異世界行ったら本気だす" },
    });

    // Per-item cards show the unified Series badge and hide redundant Target Bookshelf selects
    expect(
      screen.getAllByText(/→ Series: 無職転生 異世界行ったら本気だす/).length,
    ).toBe(2);
    expect(screen.queryByLabelText(/Target Bookshelf/i)).toBeNull();

    // Run grouped import (default: 1 Work per Volume — Linked Series)
    fireEvent.click(
      screen.getByRole("button", { name: /Import 2 Books/i }),
    );

    await waitFor(() => {
      expect(capturedTargets).toHaveLength(2);
      expect(onImported).toHaveBeenCalledTimes(1);
    });

    // Creates 1 shared Series, then imports each volume as its own Work linked via seriesUid
    expect(createSeriesSpy).toHaveBeenCalledWith({
      title: "無職転生 異世界行ったら本気だす",
    });
    const sharedSeriesUid = capturedTargets[0].target.seriesUid;
    expect(sharedSeriesUid).toBeTruthy();
    expect(capturedTargets[0]).toEqual({
      fileName: "mushoku_1.epub",
      target: expect.objectContaining({
        workUid: null,
        workTitle: "無職転生 第一巻",
        subcategory: "Light Novel",
        numberLabel: "1",
        seriesUid: sharedSeriesUid,
        seriesOrder: 1,
        seriesLabel: "Vol. 1",
      }),
    });
    expect(capturedTargets[1]).toEqual({
      fileName: "mushoku_2.epub",
      target: expect.objectContaining({
        workUid: null,
        workTitle: "無職転生 第二巻",
        subcategory: "Light Novel",
        numberLabel: "2",
        seriesUid: sharedSeriesUid,
        seriesOrder: 2,
        seriesLabel: "Vol. 2",
      }),
    });
  });

  it("leaves grouping unchecked by default for unrelated EPUBs while allowing manual opt-in", async () => {
    const services = createMockServices();
    const previewByFile: Record<string, EpubImportPreview> = {
      "ningen.epub": makePreview({
        fileName: "ningen.epub",
        sha256: "sha-ningen",
        rawTitle: "人間失格",
        cleanedTitle: "人間失格",
        suggestedWorkTitle: "人間失格",
        suggestedUnitTitle: "人間失格",
        suggestedNumberLabel: "1",
      }),
      "melos.epub": makePreview({
        fileName: "melos.epub",
        sha256: "sha-melos",
        rawTitle: "走れメロス",
        cleanedTitle: "走れメロス",
        suggestedWorkTitle: "走れメロス",
        suggestedUnitTitle: "走れメロス",
        suggestedNumberLabel: "1",
      }),
    };

    vi.spyOn(services, "inspectUploadedEpubFile").mockImplementation(
      async (file: File) => previewByFile[file.name],
    );

    const { container } = render(
      <EpubImportModal
        services={services}
        existingWorks={[]}
        mode="novel"
        onImported={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File(["a"], "ningen.epub", { type: "application/epub+zip" }),
          new File(["b"], "melos.epub", { type: "application/epub+zip" }),
        ],
      },
    });

    const groupToggle = (await screen.findByLabelText(
      /Group into Series/i,
    )) as HTMLInputElement;
    expect(groupToggle.checked).toBe(false);

    // User can still manually opt in to group unrelated books
    fireEvent.click(groupToggle);
    expect(groupToggle.checked).toBe(true);
    const nameInput = screen.getByLabelText(/Series Title/i) as HTMLInputElement;
    expect(nameInput.value).toBe("人間失格");
  });

  it("shows All / On Device chip and unboxed Host · Name label for Host-available books, downloading and opening ReaderShell on tap while staying stat-free", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();
    const shelfWorks: BookshelfWork[] = [
      {
        kind: "work",
        seriesUid: null,
        uid: "work-local-book",
        title: "ローカル小説",
        variant: "",
        subcategory: "Light Novel",
        description: "",
        coverBlobSha256: null,
        updatedAt: 2000,
        lastReadAt: 2000,
        resumeUnitUid: "u-local-1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 25,
        bookmarkSummary: "25%",
        isFinished: false,
        boundUnitCount: 1,
        units: [
          {
            uid: "u-local-1",
            workUid: "work-local-book",
            workTitle: "ローカル小説",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "ローカル小説 1",
            coverBlobSha256: null,
            mediaAssetUri: "managed://local.epub",
            mediaAssetSha256: "sha-local",
            surface: "epub",
            assetBadge: "EPUB",
            percentComplete: 25,
            progressLabel: "25%",
            lastOpenedAt: 2000,
            isBound: true,
            isFinished: false,
          },
        ],
      },
      {
        kind: "work",
        seriesUid: null,
        uid: "work-host-manga",
        title: "ホスト漫画",
        variant: "",
        subcategory: "Manga",
        description: "",
        coverBlobSha256: null,
        updatedAt: 1500,
        lastReadAt: 1500,
        resumeUnitUid: "u-host-m1",
        resumeUnitLabel: "Vol. 1",
        overallPercentComplete: 0,
        bookmarkSummary: "Unread",
        isFinished: false,
        boundUnitCount: 0,
        units: [
          {
            uid: "u-host-m1",
            workUid: "work-host-manga",
            workTitle: "ホスト漫画",
            seriesOrder: null,
            seriesLabel: "",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "ホスト漫画 1",
            coverBlobSha256: null,
            mediaAssetUri: null,
            mediaAssetSha256: "sha-host-m1",
            surface: "manga",
            assetBadge: "CBZ",
            percentComplete: 0,
            progressLabel: "Unread",
            lastOpenedAt: null,
            isBound: false,
            isFinished: false,
            connectHostAvailable: true,
            connectHostName: "Meiya PC",
            cloudSizeBytes: 42 * 1024 * 1024,
          },
        ],
      },
    ];
    vi.spyOn(services, "getReadingBookshelf").mockResolvedValue(shelfWorks);
    const dlSpy = vi
      .spyOn(services, "downloadSyncedUnitMedia")
      .mockResolvedValue({
        unitUid: "u-host-m1",
        mediaAssetUri: "managed://sha-host-m1.cbz",
        mediaAssetSha256: "sha-host-m1",
        mokuroAssetUri: null,
        bytesDownloaded: 42 * 1024 * 1024,
      });

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("ローカル小説")).toBeTruthy();
      expect(screen.getByText("ホスト漫画")).toBeTruthy();
      expect(screen.getByText(/Host · Meiya PC · 42\.0 MB/i)).toBeTruthy();
    });

    // Shelf stays 100% stat-free
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Filter to On Device hides remote-only Host book
    const storageGroup = screen.getByRole("group", {
      name: "Bookshelf storage filter",
    });
    const onDeviceBtn = storageGroup.querySelectorAll("button")[1];
    fireEvent.click(onDeviceBtn);
    await waitFor(() => {
      expect(screen.getByText("ローカル小説")).toBeTruthy();
      expect(screen.queryByText("ホスト漫画")).toBeNull();
    });

    // Back to All and tap the Host book -> downloads via downloadSyncedUnitMedia and opens ReaderShell
    fireEvent.click(storageGroup.querySelectorAll("button")[0]);
    await waitFor(() => {
      expect(screen.getByText("ホスト漫画")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("ホスト漫画"));
    await waitFor(() => {
      expect(dlSpy).toHaveBeenCalledWith("u-host-m1");
      expect(onOpenReader).toHaveBeenCalledWith("work-host-manga", "u-host-m1");
    });
  });
});

describe("BookshelfView series linking (non-destructive Option S1)", () => {
  it("enters selection mode, non-destructively links 3 separately imported EPUB books into a new series via SeriesLinkModal, and routes Read via each volume's own workUid", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();
    const onShelfMutated = vi.fn();

    const seedImportedBook = async (
      title: string,
      fileName: string,
      coverSha: string,
    ) => {
      const created = await services.createWork({
        title,
        variant: "",
        category: "Reading",
        subcategory: "Light Novel",
        status: "Active",
        trackingStatus: "Ongoing",
        language: "Japanese",
        description: "",
        coverBlobSha256: coverSha,
        characterCountTarget: 90_000,
        unitCountTarget: 1,
        extraData: {},
        tagUids: [],
      });
      const unit = await services.upsertUnit({
        workUid: created.work.uid,
        unitKind: "volume",
        sortIndex: 1,
        numberLabel: "1",
        title,
        characterCount: 90_000,
        pageCount: 0,
        durationSeconds: 0,
        coverBlobSha256: coverSha,
        trackingStatus: "Ongoing",
      });
      await services.uploadUnitMediaFile(
        unit.uid,
        fileName,
        new TextEncoder().encode(`epub-bytes-${fileName}`),
      );
      return { workUid: created.work.uid, unitUid: unit.uid };
    };

    const b1 = await seedImportedBook("無職転生 1", "mushoku_1.epub", "c1".repeat(32));
    const b2 = await seedImportedBook("無職転生 2", "mushoku_2.epub", "c2".repeat(32));
    const b3 = await seedImportedBook("無職転生 3", "mushoku_3.epub", "c3".repeat(32));

    const assignSeriesSpy = vi.spyOn(services, "assignWorksToSeries");
    const mergeWorksSpy = vi.spyOn(services, "mergeWorks");

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
        onShelfMutated={onShelfMutated}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("無職転生 1")).toBeTruthy();
      expect(screen.getByText("無職転生 2")).toBeTruthy();
      expect(screen.getByText("無職転生 3")).toBeTruthy();
    });

    // Enter selection mode
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const selectionBar = await screen.findByRole("region", {
      name: "Selection actions",
    });
    expect(within(selectionBar).getByText("0 selected")).toBeTruthy();
    const linkBtn = within(selectionBar).getByRole("button", {
      name: "Link to Series",
    }) as HTMLButtonElement;
    expect(linkBtn.disabled).toBe(true);

    // Click the 3 imported books to select them (must NOT launch reader)
    fireEvent.click(screen.getByText("無職転生 2"));
    fireEvent.click(screen.getByText("無職転生 1"));
    fireEvent.click(screen.getByText("無職転生 3"));

    expect(onOpenReader).not.toHaveBeenCalled();
    expect(within(selectionBar).getByText("3 selected")).toBeTruthy();
    expect(linkBtn.disabled).toBe(false);

    // Open shared non-destructive SeriesLinkModal
    fireEvent.click(linkBtn);
    const dialog = await screen.findByRole("dialog", { name: "Assign to Series" });

    // Auto-suggested series title strips volume numbers
    const nameInput = within(dialog).getByLabelText(/Series Title/i) as HTMLInputElement;
    expect(nameInput.value).toBe("無職転生");

    // Modal stays 100% stat-free
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Confirm New Series creation
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create & Link Series" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Assign to Series" })).toBeNull();
      expect(screen.getByRole("status").textContent).toContain(
        'Linked 3 books into "無職転生"',
      );
    });

    // Non-destructive: assignWorksToSeries called, mergeWorks NEVER called!
    expect(mergeWorksSpy).not.toHaveBeenCalled();
    expect(assignSeriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        newSeriesTitle: "無職転生",
        members: expect.arrayContaining([
          expect.objectContaining({ workUid: b1.workUid }),
          expect.objectContaining({ workUid: b2.workUid }),
          expect.objectContaining({ workUid: b3.workUid }),
        ]),
      }),
    );
    expect(onShelfMutated).toHaveBeenCalledTimes(1);

    // Shelf now shows one unified "無職転生" series card with all 3 books preserved
    await waitFor(() => {
      const seriesHeading = screen.getByText("無職転生");
      expect(seriesHeading).toBeTruthy();
      const seriesCard = seriesHeading.closest(".group") as HTMLElement;
      expect(within(seriesCard).getByText("3 books")).toBeTruthy();
      expect(screen.queryByText("無職転生 1")).toBeNull();
      expect(screen.queryByText("無職転生 2")).toBeNull();
      expect(screen.queryByText("無職転生 3")).toBeNull();
    });

    // Clicking the new series card opens the Volumes view with all 3 bound volumes launchable
    fireEvent.click(screen.getByText("無職転生"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Volumes" })).toBeTruthy();
      expect(screen.getByText("3 volumes")).toBeTruthy();
      expect(screen.getByText("無職転生 1")).toBeTruthy();
      expect(screen.getByText("無職転生 2")).toBeTruthy();
      expect(screen.getByText("無職転生 3")).toBeTruthy();
    });

    // Clicking Vol. 2 passes b2.workUid (NOT series.uid or b1.workUid!)
    fireEvent.click(screen.getByRole("button", { name: "Read 無職転生 2" }));
    expect(onOpenReader).toHaveBeenCalledWith(b2.workUid, b2.unitUid);
  });

  it("renders per-volume covers in Grid & List views, renders typographic spine fallback when a volume has no cover, routes Read/Bind via unit.workUid, and stays 100% stat-free", async () => {
    const services = createMockServices();
    const onOpenReader = vi.fn();

    const loadCoverSpy = vi
      .spyOn(services, "loadCoverUrl")
      .mockImplementation(async (sha) => `data:image/png;base64,COVER_${sha}`);

    const seriesShelf: BookshelfWork[] = [
      {
        kind: "series",
        seriesUid: "series-ascendance",
        uid: "series-ascendance",
        title: "本好きの下剋上 シリーズ",
        variant: "",
        subcategory: "Light Novel",
        description: "Multi-work linked series",
        coverBlobSha256: "sha-vol1",
        updatedAt: 5000,
        lastReadAt: 5000,
        resumeUnitUid: "u-vol-2",
        resumeUnitLabel: "Vol. 2",
        overallPercentComplete: 50,
        bookmarkSummary: "Vol. 2 · 42%",
        isFinished: false,
        boundUnitCount: 2,
        units: [
          {
            uid: "u-vol-1",
            workUid: "work-vol-1",
            workTitle: "本好きの下剋上 第一部 1",
            seriesOrder: 1,
            seriesLabel: "Vol. 1",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "1",
            title: "本好きの下剋上 第一部 1",
            coverBlobSha256: "sha-vol1",
            mediaAssetUri: "managed://vol1.epub",
            mediaAssetSha256: "m-vol1",
            surface: "epub",
            assetBadge: "EPUB",
            percentComplete: 100,
            progressLabel: "Finished",
            lastOpenedAt: 4000,
            isBound: true,
            isFinished: true,
          },
          {
            uid: "u-vol-2",
            workUid: "work-vol-2",
            workTitle: "本好きの下剋上 第一部 2",
            seriesOrder: 2,
            seriesLabel: "Vol. 2",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "2",
            title: "本好きの下剋上 第一部 2",
            coverBlobSha256: "sha-vol2",
            mediaAssetUri: "managed://vol2.epub",
            mediaAssetSha256: "m-vol2",
            surface: "epub",
            assetBadge: "EPUB",
            percentComplete: 42,
            progressLabel: "42%",
            lastOpenedAt: 5000,
            isBound: true,
            isFinished: false,
          },
          {
            uid: "u-vol-3",
            workUid: "work-vol-3",
            workTitle: "本好きの下剋上 第一部 3",
            seriesOrder: 3,
            seriesLabel: "Vol. 3",
            unitKind: "volume",
            sortIndex: 1,
            numberLabel: "3",
            title: "本好きの下剋上 第一部 3",
            coverBlobSha256: null,
            mediaAssetUri: null,
            mediaAssetSha256: null,
            surface: "epub",
            assetBadge: null,
            percentComplete: 0,
            progressLabel: "Unread",
            lastOpenedAt: null,
            isBound: false,
            isFinished: false,
          },
        ],
      },
    ];

    vi.spyOn(services, "getReadingBookshelf").mockResolvedValue(seriesShelf);

    const { container } = render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={onOpenReader}
      />,
    );

    fireEvent.click(await screen.findByText("本好きの下剋上 シリーズ"));

    // Defaults to Compact Cover Grid view
    await waitFor(() => {
      expect(container.querySelector('[data-volume-view="grid"]')).toBeTruthy();
    });

    // Individual volume covers load for Vol. 1 and Vol. 2
    await waitFor(() => {
      expect(loadCoverSpy).toHaveBeenCalledWith("sha-vol1");
      expect(loadCoverSpy).toHaveBeenCalledWith("sha-vol2");
    });

    // Vol. 3 (coverBlobSha256 = null) renders typographic spine fallback instead of repeating Vol. 1 at 100% opacity
    const vol3Tile = container.querySelector('[data-volume-unit-uid="u-vol-3"]') as HTMLElement;
    expect(vol3Tile).toBeTruthy();
    expect(vol3Tile.querySelector('[data-volume-spine-fallback="true"]')).toBeTruthy();

    // Clicking Read on Vol. 2 passes work-vol-2 (unit.workUid, NOT series-ascendance)
    fireEvent.click(screen.getByRole("button", { name: "Read 本好きの下剋上 第一部 2" }));
    expect(onOpenReader).toHaveBeenCalledWith("work-vol-2", "u-vol-2");

    // Clicking Bind File on Vol. 3 opens MediaAssetBindModal targeting work-vol-3
    fireEvent.click(screen.getByRole("button", { name: "Bind File 本好きの下剋上 第一部 3" }));
    expect(
      await screen.findByRole("button", { name: /Link Local File In-Place/i }),
    ).toBeTruthy();
    // Close bind modal
    fireEvent.click(
      screen.getByRole("button", { name: "Close media asset binding" }),
    );

    // Grid view stays 100% stat-free
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Switch to List view -> renders cover thumbnails and spine fallback, stays stat-free
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    await waitFor(() => {
      expect(container.querySelector('[data-volume-view="list"]')).toBeTruthy();
    });
    const vol3Row = container.querySelector('[data-volume-unit-uid="u-vol-3"]') as HTMLElement;
    expect(vol3Row.querySelector('[data-volume-spine-fallback="true"]')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);

    // Clicking Read on Vol. 1 in List view passes work-vol-1
    const vol1Row = container.querySelector('[data-volume-unit-uid="u-vol-1"]') as HTMLElement;
    fireEvent.click(within(vol1Row).getByRole("button", { name: "Read" }));
    expect(onOpenReader).toHaveBeenCalledWith("work-vol-1", "u-vol-1");
  });

  it("renames a series inline from the card menu with Enter/Escape while preserving all work metadata and tags", async () => {
    const services = createMockServices();
    const onShelfMutated = vi.fn();
    const beforeDetail = await services.getWorkDetail("work-bookworm");
    const updateWorkSpy = vi.spyOn(services, "updateWork");

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
        onShelfMutated={onShelfMutated}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上")).toBeTruthy();
    });

    // Open card menu -> Rename Series, then press Escape to cancel
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for 本好きの下剋上" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Rename Series" }),
    );

    const cancelInput = screen.getByLabelText("Series title") as HTMLInputElement;
    expect(cancelInput.value).toBe("本好きの下剋上");
    fireEvent.change(cancelInput, { target: { value: "仮タイトル" } });
    fireEvent.keyDown(cancelInput, { key: "Escape" });

    expect(screen.queryByLabelText("Series title")).toBeNull();
    expect(screen.getByText("本好きの下剋上")).toBeTruthy();
    expect(updateWorkSpy).not.toHaveBeenCalled();

    // Re-open Rename Series -> save trimmed title via Enter
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for 本好きの下剋上" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Rename Series" }),
    );

    const renameInput = screen.getByLabelText("Series title") as HTMLInputElement;
    fireEvent.change(renameInput, {
      target: { value: "  本好きの下剋上 第一部  " },
    });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上 第一部")).toBeTruthy();
    });
    expect(screen.queryByText("本好きの下剋上")).toBeNull();
    expect(onShelfMutated).toHaveBeenCalledTimes(1);

    expect(updateWorkSpy).toHaveBeenCalledTimes(1);
    expect(updateWorkSpy).toHaveBeenCalledWith({
      uid: beforeDetail.work.uid,
      title: "本好きの下剋上 第一部",
      variant: beforeDetail.work.variant,
      category: beforeDetail.work.category,
      subcategory: beforeDetail.work.subcategory,
      status: beforeDetail.work.status,
      trackingStatus: beforeDetail.work.trackingStatus,
      language: beforeDetail.work.language,
      description: beforeDetail.work.description,
      coverBlobSha256: beforeDetail.work.coverBlobSha256,
      characterCountTarget: beforeDetail.work.characterCountTarget,
      unitCountTarget: beforeDetail.work.unitCountTarget,
      extraData: beforeDetail.work.extraData,
      tagUids: beforeDetail.tags.map((t) => t.uid),
    });

    const afterDetail = await services.getWorkDetail("work-bookworm");
    expect(afterDetail.work.title).toBe("本好きの下剋上 第一部");
    expect(afterDetail.work.description).toBe(beforeDetail.work.description);
    expect(afterDetail.work.coverBlobSha256).toBe(
      beforeDetail.work.coverBlobSha256,
    );
    expect(afterDetail.tags.map((t) => t.uid)).toEqual(
      beforeDetail.tags.map((t) => t.uid),
    );
  });

  it("deletes a work's files from the card menu while keeping the Work row (and its statistics) for Stats", async () => {
    const services = createMockServices();
    const deleteWorkSpy = vi.spyOn(services, "deleteWork");
    const deleteUnitSpy = vi.spyOn(services, "deleteUnit");
    const beforeDetail = await services.getWorkDetail("work-bookworm");
    expect(beforeDetail.units.length).toBeGreaterThan(0);

    render(
      <BookshelfView
        services={services}
        onTitleChange={vi.fn()}
        onOpenReader={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("本好きの下剋上")).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for 本好きの下剋上" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete this work?")).toBeTruthy();
    expect(
      within(dialog).getByText(/statistics and history will be kept in Stats/i),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /Delete Locally/i }));

    await waitFor(() => {
      expect(screen.queryByText("本好きの下剋上")).toBeNull();
    });
    expect(deleteWorkSpy).not.toHaveBeenCalled();
    expect(deleteUnitSpy).toHaveBeenCalled();
    const afterDetail = await services.getWorkDetail("work-bookworm");
    expect(afterDetail.work.uid).toBe(beforeDetail.work.uid);
    expect(afterDetail.units).toHaveLength(0);
  });

  it("renames a series from inside the opened series header without exiting the series view and surfaces empty or duplicate title errors", async () => {
    const services = createMockServices();
    const onTitleChange = vi.fn();
    const onShelfMutated = vi.fn();

    // Seed another shelf series sharing work-bookworm's variant ("第一部")
    const sameVariantSeries = await services.createWork({
      title: "転生したらスライムだった件",
      variant: "第一部",
      category: "Reading",
      subcategory: "Light Novel",
      status: "Active",
      trackingStatus: "Ongoing",
      language: "Japanese",
      description: "",
      characterCountTarget: 90_000,
      unitCountTarget: 1,
      extraData: {},
      tagUids: [],
    });
    const sameVariantUnit = await services.upsertUnit({
      workUid: sameVariantSeries.work.uid,
      unitKind: "volume",
      sortIndex: 1,
      numberLabel: "1",
      title: "転生したらスライムだった件 1",
      characterCount: 90_000,
      pageCount: 0,
      durationSeconds: 0,
      trackingStatus: "Ongoing",
    });
    await services.uploadUnitMediaFile(
      sameVariantUnit.uid,
      "tensura_1.epub",
      new TextEncoder().encode("epub-bytes-tensura-1"),
    );

    const updateWorkSpy = vi.spyOn(services, "updateWork");

    render(
      <BookshelfView
        services={services}
        onTitleChange={onTitleChange}
        onOpenReader={vi.fn()}
        onShelfMutated={onShelfMutated}
      />,
    );

    fireEvent.click(await screen.findByText("本好きの下剋上"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Volumes" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Rename series" }));
    const input = screen.getByLabelText("Series title") as HTMLInputElement;
    expect(input.value).toBe("本好きの下剋上");

    // Empty / whitespace-only validation
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toMatch(/cannot be empty/i);
    expect(updateWorkSpy).not.toHaveBeenCalled();

    // Duplicate (title, variant) conflict against another series with the same variant
    fireEvent.change(input, { target: { value: "転生したらスライムだった件" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/already exists/i);
    });
    expect(updateWorkSpy).not.toHaveBeenCalled();

    // Backend duplicate (title, variant) rejection surfaces cleanly without leaving the series
    updateWorkSpy.mockRejectedValueOnce(
      new Error("Work with title 'STEINS;GATE' and variant '第一部' already exists"),
    );
    fireEvent.change(input, { target: { value: "STEINS;GATE" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Work with title 'STEINS;GATE' and variant '第一部' already exists",
      );
    });
    expect(screen.getByRole("heading", { name: "Volumes" })).toBeTruthy();

    // Valid rename updates header & window title in place while staying inside the open series view
    fireEvent.change(input, {
      target: { value: "本好きの下剋上 司書になるためには" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: "本好きの下剋上 司書になるためには",
        }),
      ).toBeTruthy();
    });
    expect(screen.getByRole("heading", { name: "Volumes" })).toBeTruthy();
    expect(onTitleChange).toHaveBeenCalledWith(
      "本好きの下剋上 司書になるためには",
    );
    expect(onShelfMutated).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toMatch(/\b(chars|cph|pph|lookup)\b/i);
  });
});
