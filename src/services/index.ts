import { createDesktopServices } from "./desktop";
import { createMockServices } from "./mock";
import type { AppServices } from "./types";
import { createWebServices } from "./web";

export type { AppServices } from "./types";

let cachedServices: AppServices | null = null;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function createAutoWebServices(options?: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): AppServices {
  const baseUrl = options?.baseUrl ?? "";
  const fetchFn = options?.fetchImpl ?? fetch;

  let resolvedPromise: Promise<AppServices> | null = null;
  let resolvedBackend: AppServices | null = null;
  const resolveBackend = (): Promise<AppServices> => {
    if (!resolvedPromise) {
      resolvedPromise = (async () => {
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller
          ? setTimeout(() => controller.abort(), 800)
          : null;
        try {
          const res = await fetchFn(`${baseUrl}/api/v1/theme/system`, {
            headers: {
              accept: "application/json",
              "x-kyaru-api": "1",
            },
            signal: controller?.signal,
          });
          const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
          if (res.ok && contentType.includes("application/json")) {
            resolvedBackend = createWebServices(baseUrl);
            rememberAutoBackend(resolvedBackend);
            return resolvedBackend;
          }
        } catch {
          // Backend unreachable or blocked; fall back to standalone mock services.
        } finally {
          if (timer !== null) {
            clearTimeout(timer);
          }
        }
        resolvedBackend = createMockServices();
        rememberAutoBackend(resolvedBackend);
        return resolvedBackend;
      })();
    }
    return resolvedPromise;
  };

  return {
    getLibrarySnapshot: (req) => resolveBackend().then((s) => s.getLibrarySnapshot(req)),
    getLibraryPreferences: () =>
      resolveBackend().then((s) => s.getLibraryPreferences()),
    saveLibraryPreferences: (prefs) =>
      resolveBackend().then((s) => s.saveLibraryPreferences(prefs)),
    getWorkDetail: (workUid) => resolveBackend().then((s) => s.getWorkDetail(workUid)),
    createWork: (input) => resolveBackend().then((s) => s.createWork(input)),
    updateWork: (input) => resolveBackend().then((s) => s.updateWork(input)),
    applyMetadataImport: (input) =>
      resolveBackend().then((s) => s.applyMetadataImport(input)),
    deleteWork: (workUid, options) =>
      resolveBackend().then((s) => s.deleteWork(workUid, options)),
    mergeWorks: (input) => resolveBackend().then((s) => s.mergeWorks(input)),
    listSeries: () => resolveBackend().then((s) => s.listSeries()),
    getSeries: (seriesUid) => resolveBackend().then((s) => s.getSeries(seriesUid)),
    createSeries: (input) => resolveBackend().then((s) => s.createSeries(input)),
    updateSeries: (input) => resolveBackend().then((s) => s.updateSeries(input)),
    deleteSeries: (seriesUid) =>
      resolveBackend().then((s) => s.deleteSeries(seriesUid)),
    assignWorksToSeries: (input) =>
      resolveBackend().then((s) => s.assignWorksToSeries(input)),
    unlinkWorksFromSeries: (input) =>
      resolveBackend().then((s) => s.unlinkWorksFromSeries(input)),
    splitWorkUnitsIntoSeries: (input) =>
      resolveBackend().then((s) => s.splitWorkUnitsIntoSeries(input)),
    upsertUnit: (input) => resolveBackend().then((s) => s.upsertUnit(input)),
    deleteUnit: (unitUid, options) =>
      resolveBackend().then((s) => s.deleteUnit(unitUid, options)),
    listTags: () => resolveBackend().then((s) => s.listTags()),
    createTag: (input) => resolveBackend().then((s) => s.createTag(input)),
    deleteTag: (tagUid) => resolveBackend().then((s) => s.deleteTag(tagUid)),
    setWorkTags: (workUid, tagUids) =>
      resolveBackend().then((s) => s.setWorkTags(workUid, tagUids)),
    getDashboardSnapshot: (filter) =>
      resolveBackend().then((s) => s.getDashboardSnapshot(filter)),
    getDashboardRange: (req) => resolveBackend().then((s) => s.getDashboardRange(req)),
    getWorkTelemetry: (workUid) =>
      resolveBackend().then((s) => s.getWorkTelemetry(workUid)),
    listWorkSessions: (workUid, limit) =>
      resolveBackend().then((s) => s.listWorkSessions(workUid, limit)),
    getLiveStats: () => resolveBackend().then((s) => s.getLiveStats()),
    subscribeLiveStats: (cb) => resolveBackend().then((s) => s.subscribeLiveStats(cb)),
    logManualSession: (input) => resolveBackend().then((s) => s.logManualSession(input)),
    deleteSession: (sessionUid) =>
      resolveBackend().then((s) => s.deleteSession(sessionUid)),
    getTelemetryConfig: () => resolveBackend().then((s) => s.getTelemetryConfig()),
    updateTelemetryConfig: (input) =>
      resolveBackend().then((s) => s.updateTelemetryConfig(input)),
    getPortableUiPrefs: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPortableUiPrefs();
      }),
    savePortableUiPrefs: (prefs) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.savePortableUiPrefs(prefs);
      }),
    subscribeDataChanged: (cb) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeDataChanged(cb);
      }),
    fetchExternalText: (url, method, body, headers) =>
      resolveBackend().then((s) => s.fetchExternalText(url, method, body, headers)),
    downloadAndStoreCover: (url, headers) =>
      resolveBackend().then((s) => s.downloadAndStoreCover(url, headers)),
    uploadCoverBytes: (bytes) =>
      resolveBackend().then((s) => s.uploadCoverBytes(bytes)),
    previewCover: (url, headers) =>
      resolveBackend().then((s) => s.previewCover(url, headers)),
    loadCoverUrl: (sha256) => resolveBackend().then((s) => s.loadCoverUrl(sha256)),
    setWindowTitle: (viewLabel) =>
      resolveBackend().then((s) => s.setWindowTitle(viewLabel)),
    isWindowFullscreen: () =>
      resolveBackend().then((s) => s.isWindowFullscreen()),
    setWindowFullscreen: (fullscreen) =>
      resolveBackend().then((s) => s.setWindowFullscreen(fullscreen)),
    getLinguisticsSnapshot: (req) =>
      resolveBackend().then((s) => s.getLinguisticsSnapshot(req)),
    getKanjiDetail: (character, workUid) =>
      resolveBackend().then((s) => s.getKanjiDetail(character, workUid)),
    runNlpBackfill: () => resolveBackend().then((s) => s.runNlpBackfill()),
    getAnkiConfig: () => resolveBackend().then((s) => s.getAnkiConfig()),
    updateAnkiConfig: (input) => resolveBackend().then((s) => s.updateAnkiConfig(input)),
    syncAnkiMirror: () => resolveBackend().then((s) => s.syncAnkiMirror()),
    inspectAnkiConnect: (input) => resolveBackend().then((s) => s.inspectAnkiConnect(input)),
    listGoals: () => resolveBackend().then((s) => s.listGoals()),
    createGoal: (input) => resolveBackend().then((s) => s.createGoal(input)),
    updateGoal: (uid, input) => resolveBackend().then((s) => s.updateGoal(uid, input)),
    deleteGoal: (uid) => resolveBackend().then((s) => s.deleteGoal(uid)),
    getSystemThemePalette: () =>
      resolveBackend().then((s) => s.getSystemThemePalette()),
    searchSentences: (req) => resolveBackend().then((s) => s.searchSentences(req)),
    getSentenceContext: (uid, radius, familiarityMinOccurrences) =>
      resolveBackend().then((s) =>
        s.getSentenceContext(uid, radius, familiarityMinOccurrences),
      ),
    getComprehensionSummary: (req) =>
      resolveBackend().then((s) => s.getComprehensionSummary(req)),
    previewSentenceCleanup: (req) =>
      resolveBackend().then((s) => s.previewSentenceCleanup(req)),
    bulkModifySentences: (req) =>
      resolveBackend().then((s) => s.bulkModifySentences(req)),
    exportSentences: (req) => resolveBackend().then((s) => s.exportSentences(req)),
    previewGsmImport: (req) => resolveBackend().then((s) => s.previewGsmImport(req)),
    applyGsmImport: (req) => resolveBackend().then((s) => s.applyGsmImport(req)),
    exportFullBackup: () => resolveBackend().then((s) => s.exportFullBackup()),
    importFullBackup: (zipBase64) =>
      resolveBackend().then((s) => s.importFullBackup(zipBase64)),
    scanDataDuplicates: () =>
      resolveBackend().then((s) => s.scanDataDuplicates()),
    applyDataDeduplication: (options) =>
      resolveBackend().then((s) => s.applyDataDeduplication(options)),
    exportMediaCsv: () => resolveBackend().then((s) => s.exportMediaCsv()),
    analyzeMediaCsv: (csvContent) =>
      resolveBackend().then((s) => s.analyzeMediaCsv(csvContent)),
    applyMediaCsv: (req) => resolveBackend().then((s) => s.applyMediaCsv(req)),
    analyzeActivityCsv: (csvContent) =>
      resolveBackend().then((s) => s.analyzeActivityCsv(csvContent)),
    applyActivityCsv: (req) =>
      resolveBackend().then((s) => s.applyActivityCsv(req)),
    getSyncStatus: () => resolveBackend().then((s) => s.getSyncStatus()),
    updateSyncConfig: (config) =>
      resolveBackend().then((s) => s.updateSyncConfig(config)),
    testSyncConnection: (config) =>
      resolveBackend().then((s) => s.testSyncConnection(config)),
    runSync: () => resolveBackend().then((s) => s.runSync()),
    replaceLocalFromRemote: () =>
      resolveBackend().then((s) => s.replaceLocalFromRemote()),
    forcePublishLocal: () => resolveBackend().then((s) => s.forcePublishLocal()),
    updateGoogleDriveOAuthConfig: (config) =>
      resolveBackend().then((s) => s.updateGoogleDriveOAuthConfig(config)),
    startGoogleDriveAuth: () =>
      resolveBackend().then((s) => s.startGoogleDriveAuth()),
    cancelGoogleDriveAuth: () =>
      resolveBackend().then((s) => s.cancelGoogleDriveAuth()),
    disconnectGoogleDrive: () =>
      resolveBackend().then((s) => s.disconnectGoogleDrive()),
    downloadSyncedUnitMedia: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.downloadSyncedUnitMedia(unitUid);
      }),
    subscribeMediaDownloadProgress: (cb) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeMediaDownloadProgress(cb);
      }),
    inspectUnitMediaAsset: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectUnitMediaAsset(unitUid);
      }),
    bindUnitLocalMedia: (unitUid, localPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.bindUnitLocalMedia(unitUid, localPath);
      }),
    bindUnitStreamMedia: (unitUid, streamUrl) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.bindUnitStreamMedia(unitUid, streamUrl);
      }),
    uploadUnitMediaFile: (unitUid, fileName, bytes) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.uploadUnitMediaFile(unitUid, fileName, bytes);
      }),
    unbindUnitMedia: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.unbindUnitMedia(unitUid);
      }),
    relinkWorkMediaFolder: (workUid, folderPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.relinkWorkMediaFolder(workUid, folderPath);
      }),
    saveUnitReaderProgress: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.saveUnitReaderProgress(input);
      }),
    listContinueImmersion: (limit) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listContinueImmersion(limit);
      }),
    getReadingBookshelf: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getReadingBookshelf();
      }),
    resolveUnitMediaStreamUrl: (unitUid, mediaAssetUri) => {
      if (lastAutoResolvedBackend) {
        return lastAutoResolvedBackend.resolveUnitMediaStreamUrl(
          unitUid,
          mediaAssetUri,
        );
      }
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
      });
      const trimmed = mediaAssetUri?.trim();
      if (!trimmed) return null;
      if (/^(https?|blob|data):/i.test(trimmed)) return trimmed;
      return `/api/v1/units/${encodeURIComponent(unitUid)}/media`;
    },
    subscribeFileDrop: (onDrop) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeFileDrop(onDrop);
      }),
    ingestReadingEvents: (events) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestReadingEvents(events);
      }),
    ingestHeartbeat: (heartbeat) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestHeartbeat(heartbeat);
      }),
    ingestBreakEvent: (event) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestBreakEvent(event);
      }),
    ingestLookupEvent: (event) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestLookupEvent(event);
      }),
    ingestMiningEvent: (event) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestMiningEvent(event);
      }),
    openUnitEpub: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.openUnitEpub(unitUid);
      }),
    loadUnitEpubChapter: (unitUid, chapterIndex) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.loadUnitEpubChapter(unitUid, chapterIndex);
      }),
    searchUnitEpub: (unitUid, query, limit) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.searchUnitEpub(unitUid, query, limit);
      }),
    getUnitEpubResourceUrl: (unitUid, epubPath) => {
      if (lastAutoResolvedBackend) {
        return lastAutoResolvedBackend.getUnitEpubResourceUrl(unitUid, epubPath);
      }
      const encodedPath = epubPath
        .split("/")
        .filter((s) => s.length > 0)
        .map((s) => encodeURIComponent(s))
        .join("/");
      return `/api/v1/units/${encodeURIComponent(unitUid)}/epub/assets/${encodedPath}`;
    },
    inspectUploadedEpubFile: (file) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectUploadedEpubFile(file);
      }),
    inspectLocalEpubPath: (localPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectLocalEpubPath(localPath);
      }),
    importUploadedEpubFile: (file, target) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importUploadedEpubFile(file, target);
      }),
    importLocalEpubPath: (localPath, target) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importLocalEpubPath(localPath, target);
      }),
    openUnitManga: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.openUnitManga(unitUid);
      }),
    getUnitMangaPageUrl: (unitUid, pageIndex) => {
      if (lastAutoResolvedBackend) {
        return lastAutoResolvedBackend.getUnitMangaPageUrl(unitUid, pageIndex);
      }
      return `/api/v1/units/${encodeURIComponent(unitUid)}/manga/pages/${pageIndex}`;
    },
    searchUnitManga: (unitUid, query, limit) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.searchUnitManga(unitUid, query, limit);
      }),
    attachUnitUploadedMokuro: (unitUid, file) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.attachUnitUploadedMokuro(unitUid, file);
      }),
    attachUnitLocalMokuro: (unitUid, localPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.attachUnitLocalMokuro(unitUid, localPath);
      }),
    detachUnitMokuro: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.detachUnitMokuro(unitUid);
      }),
    inspectUploadedMangaFile: (file) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectUploadedMangaFile(file);
      }),
    inspectLocalMangaPath: (localPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectLocalMangaPath(localPath);
      }),
    importUploadedMangaFile: (file, target) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importUploadedMangaFile(file, target);
      }),
    importLocalMangaPath: (localPath, target) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importLocalMangaPath(localPath, target);
      }),
    fetchMokuroCatalog: (baseUrl) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.fetchMokuroCatalog(baseUrl);
      }),
    fetchMokuroSeriesDetail: (seriesTitle, baseUrl) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.fetchMokuroSeriesDetail(seriesTitle, baseUrl);
      }),
    resolveMokuroCatalogUrl: (url, baseUrl) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.resolveMokuroCatalogUrl(url, baseUrl);
      }),
    importMokuroCatalogVolume: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importMokuroCatalogVolume(input);
      }),
    getDictionaryConfig: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getDictionaryConfig();
      }),
    updateDictionaryConfig: (config) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateDictionaryConfig(config);
      }),
    testDictionaryConnection: (endpoint) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.testDictionaryConnection(endpoint);
      }),
    lookupDictionaryTerms: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.lookupDictionaryTerms(req);
      }),
    mineDictionaryEntry: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.mineDictionaryEntry(input);
      }),
    listWatchShelf: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listWatchShelf();
      }),
    getUnitSubtitles: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getUnitSubtitles(unitUid);
      }),
    attachUnitSubtitleBytes: (unitUid, fileName, bytes) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.attachUnitSubtitleBytes(unitUid, fileName, bytes);
      }),
    loadUnitSecondarySubtitles: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.loadUnitSecondarySubtitles(unitUid);
      }),
    attachUnitSecondarySubtitle: (unitUid, fileName, bytes) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.attachUnitSecondarySubtitle(unitUid, fileName, bytes);
      }),
    clearUnitSecondarySubtitles: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.clearUnitSecondarySubtitles(unitUid);
      }),
    importLocalVideo: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importLocalVideo(req);
      }),
    openExternalUrl: (url) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.openExternalUrl(url);
      }),
    pickLocalFolder: (title) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pickLocalFolder(title);
      }),
    pickLocalFile: (options) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pickLocalFile(options);
      }),
    scanLocalVideoFolder: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.scanLocalVideoFolder(input);
      }),
    importScannedVideoShows: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importScannedVideoShows(input);
      }),
    checkYtdlpStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.checkYtdlpStatus();
      }),
    getYtdlpCookieConfig: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getYtdlpCookieConfig();
      }),
    updateYtdlpCookieConfig: (config) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateYtdlpCookieConfig(config);
      }),
    inspectYoutubeUrl: (url) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectYoutubeUrl(url);
      }),
    importYoutubeVideo: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importYoutubeVideo(req);
      }),
    resolveUnitVideoStream: (
      unitUid,
      quality,
      startSeconds,
      maxHeight,
      forceRefresh,
    ) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.resolveUnitVideoStream(
          unitUid,
          quality,
          startSeconds,
          maxHeight,
          forceRefresh,
        );
      }),
    initYoutubeChat: (urlOrId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.initYoutubeChat(urlOrId);
      }),
    pollYoutubeChat: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pollYoutubeChat(input);
      }),
    get kind() {
      return resolvedBackend?.kind ?? "web";
    },
    // Delegate to the resolved backend: false for live web_server, true for standalone mock preview.
    get torrentsSupported() {
      return resolvedBackend?.torrentsSupported ?? false;
    },
    searchNyaa: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.searchNyaa(input);
      }),
    inspectTorrent: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectTorrent(input);
      }),
    importTorrent: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importTorrent(input);
      }),
    listTorrents: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listTorrents();
      }),
    pauseTorrent: (infoHash) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pauseTorrent(infoHash);
      }),
    resumeTorrent: (infoHash) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.resumeTorrent(infoHash);
      }),
    removeTorrent: (infoHash, deleteFiles) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.removeTorrent(infoHash, deleteFiles);
      }),
    getTorrentSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getTorrentSettings();
      }),
    updateTorrentSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateTorrentSettings(settings);
      }),
    subscribeTorrents: (cb) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeTorrents(cb);
      }),
    getVideoBackendCapabilities: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getVideoBackendCapabilities();
      }),
    nativeVideoMount: (rect) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.nativeVideoMount(rect);
      }),
    nativeVideoSetRect: (rect) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.nativeVideoSetRect(rect);
      }),
    nativeVideoLoad: (unitUid, maxHeight, forceRefresh) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.nativeVideoLoad(unitUid, maxHeight, forceRefresh);
      }),
    nativeVideoCommand: (command) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.nativeVideoCommand(command);
      }),
    nativeVideoUnmount: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.nativeVideoUnmount();
      }),
    subscribeNativeVideoState: (cb) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeNativeVideoState(cb);
      }),
    extractEmbeddedUnitSubtitle: (unitUid, trackIndex) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.extractEmbeddedUnitSubtitle(unitUid, trackIndex);
      }),
    captureNativeVideoFrame: (maxWidth) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.captureNativeVideoFrame(maxWidth);
      }),
    annotateSubtitleCues: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.annotateSubtitleCues(req);
      }),
    getWatchMiningSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getWatchMiningSettings();
      }),
    updateWatchMiningSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateWatchMiningSettings(settings);
      }),
    extractCueAudio: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.extractCueAudio(req);
      }),
    captureCueAvif: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.captureCueAvif(req);
      }),
    updateLastAnkiCard: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateLastAnkiCard(input);
      }),
    browseAnkiNote: (noteId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.browseAnkiNote(noteId);
      }),
    getEmbeddedHachidoriStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getEmbeddedHachidoriStatus();
      }),
    installEmbeddedHachidori: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.installEmbeddedHachidori();
      }),
    importEmbeddedHachidoriZip: (fileName, bytes) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importEmbeddedHachidoriZip(fileName, bytes);
      }),
    uninstallEmbeddedHachidori: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.uninstallEmbeddedHachidori();
      }),
    getHoshiAndroidConfig: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getHoshiAndroidConfig();
      }),
    updateHoshiAndroidConfig: (update) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateHoshiAndroidConfig(update);
      }),
    previewHoshiAndroidSync: (request) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.previewHoshiAndroidSync(request);
      }),
    runHoshiAndroidSync: (request) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.runHoshiAndroidSync(request);
      }),
    importHoshiAndroidArchive: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importHoshiAndroidArchive(input);
      }),
    exportHoshiAndroidArchive: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.exportHoshiAndroidArchive(input);
      }),
    inspectWebnovelUrl: (url) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectWebnovelUrl(url);
      }),
    downloadWebnovel: (request) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.downloadWebnovel(request);
      }),
    checkWebnovelUpdates: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.checkWebnovelUpdates(workUid);
      }),
    updateWebnovel: (request) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateWebnovel(request);
      }),
    cancelWebnovelJob: (jobId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.cancelWebnovelJob(jobId);
      }),
    subscribeWebnovelProgress: (cb) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.subscribeWebnovelProgress(cb);
      }),
    listMediaServers: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listMediaServers();
      }),
    saveMediaServer: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.saveMediaServer(input);
      }),
    deleteMediaServer: (serverUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.deleteMediaServer(serverUid);
      }),
    testMediaServer: (serverUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.testMediaServer(serverUid);
      }),
    signInJellyfinServer: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.signInJellyfinServer(input);
      }),
    listJellyfinUsers: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listJellyfinUsers(input);
      }),
    startPlexPinAuth: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.startPlexPinAuth();
      }),
    pollPlexPinAuth: (pinId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pollPlexPinAuth(pinId);
      }),
    completePlexPinServer: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.completePlexPinServer(input);
      }),
    listMediaServerLibraries: (serverUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listMediaServerLibraries(serverUid);
      }),
    listMediaServerSeries: (serverUid, libraryId, searchQuery) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listMediaServerSeries(serverUid, libraryId, searchQuery);
      }),
    getMediaServerSeriesDetail: (serverUid, seriesId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getMediaServerSeriesDetail(serverUid, seriesId);
      }),
    getMediaServerPosterUrl: (serverUid, itemId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getMediaServerPosterUrl(serverUid, itemId);
      }),
    importMediaServerSeries: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.importMediaServerSeries(input);
      }),
    refreshMediaServerWork: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.refreshMediaServerWork(workUid);
      }),
    prepareMediaServerPlayback: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.prepareMediaServerPlayback(unitUid);
      }),
    fetchMediaServerSubtitle: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.fetchMediaServerSubtitle(input);
      }),
    reportMediaServerProgress: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.reportMediaServerProgress(input);
      }),
    getJimakuConfig: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getJimakuConfig();
      }),
    saveJimakuConfig: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.saveJimakuConfig(input);
      }),
    testJimakuConnection: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.testJimakuConnection(input);
      }),
    searchJimakuEntries: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.searchJimakuEntries(input);
      }),
    listJimakuEntryFiles: (entryId, episode, nameFilter) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listJimakuEntryFiles(entryId, episode, nameFilter);
      }),
    inspectJimakuArchive: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.inspectJimakuArchive(input);
      }),
    downloadJimakuSubtitle: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.downloadJimakuSubtitle(input);
      }),
    getMpvPluginsOverview: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getMpvPluginsOverview();
      }),
    updateMpvPluginsConfig: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateMpvPluginsConfig(input);
      }),
    installMpvPlugin: (pluginId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.installMpvPlugin(pluginId);
      }),
    setMpvPluginEnabled: (pluginId, enabled) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setMpvPluginEnabled(pluginId, enabled);
      }),
    uninstallMpvPlugin: (pluginId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.uninstallMpvPlugin(pluginId);
      }),
    getMpvScriptOpt: (name) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getMpvScriptOpt(name);
      }),
    saveMpvScriptOpt: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.saveMpvScriptOpt(input);
      }),
    getConnectStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getConnectStatus();
      }),
    updateConnectConfig: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updateConnectConfig(input);
      }),
    createConnectPairingTicket: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.createConnectPairingTicket();
      }),
    respondConnectPairingRequest: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.respondConnectPairingRequest(input);
      }),
    revokeConnectClient: (deviceId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.revokeConnectClient(deviceId);
      }),
    regenerateConnectHostCert: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.regenerateConnectHostCert();
      }),
    discoverConnectLanHosts: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.discoverConnectLanHosts();
      }),
    pairConnectWithUri: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pairConnectWithUri(input);
      }),
    requestConnectPairing: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.requestConnectPairing(input);
      }),
    pollConnectPairing: (hostUrl, requestId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pollConnectPairing(hostUrl, requestId);
      }),
    completeConnectPinPairing: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.completeConnectPinPairing(input);
      }),
    switchConnectHost: (hostId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.switchConnectHost(hostId);
      }),
    removeConnectHost: (hostId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.removeConnectHost(hostId);
      }),
    runConnectSyncNow: (reason) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.runConnectSyncNow(reason);
      }),
    refreshConnectWatchShelf: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.refreshConnectWatchShelf();
      }),
    downloadConnectVideo: (unitUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.downloadConnectVideo(unitUid);
      }),
    lookupConnectHostDictionary: (text, scanLength) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.lookupConnectHostDictionary(text, scanLength);
      }),
    respondConnectDictionaryLookup: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.respondConnectDictionaryLookup(input);
      }),
    subscribeConnectPairingRequests: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribeConnectPairingRequests?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribeConnectStatus: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribeConnectStatus?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribeConnectDictLookupRequests: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribeConnectDictLookupRequests?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    listPlayShelf: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayShelf();
      }),
    savePlayGameProfile: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.savePlayGameProfile(input);
      }),
    deletePlayGameProfile: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.deletePlayGameProfile(workUid);
      }),
    getPlayEnginesOverview: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayEnginesOverview();
      }),
    installPlayEngine: (packageId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.installPlayEngine(packageId);
      }),
    uninstallPlayEngine: (packageId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.uninstallPlayEngine(packageId);
      }),
    cancelPlayEngineInstall: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.cancelPlayEngineInstall();
      }),
    listRunningGameProcesses: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listRunningGameProcesses();
      }),
    searchPlayAgentScripts: (query, processHint, limit) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.searchPlayAgentScripts(query, processHint, limit);
      }),
    getPlaySessionSnapshot: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlaySessionSnapshot();
      }),
    startPlayHookSession: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.startPlayHookSession(input);
      }),
    stopPlayHookSession: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.stopPlayHookSession();
      }),
    selectPlayHookThread: (threadKey) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.selectPlayHookThread(threadKey);
      }),
    insertPlayManualHcode: (code) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.insertPlayManualHcode(code);
      }),
    ingestPlayHookText: (text, threadKey) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestPlayHookText(text, threadKey);
      }),
    listPlayCaptureSources: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayCaptureSources();
      }),
    getPlayCaptureStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayCaptureStatus();
      }),
    requestPlayCapturePermission: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.requestPlayCapturePermission();
      }),
    capturePlaySourceFrame: (request) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.capturePlaySourceFrame(request);
      }),
    getPlayCapturePreviewMeta: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayCapturePreviewMeta();
      }),
    getPlayCapturePreviewUrl: (cacheBust) => {
      if (lastAutoResolvedBackend) {
        return lastAutoResolvedBackend.getPlayCapturePreviewUrl(cacheBust);
      }
      return cacheBust != null
        ? `/api/v1/play/capture/preview?t=${cacheBust}`
        : "/api/v1/play/capture/preview";
    },
    getPlayCaptureThumbnailUrl: (sourceId, cacheBust) => {
      if (lastAutoResolvedBackend) {
        return lastAutoResolvedBackend.getPlayCaptureThumbnailUrl(
          sourceId,
          cacheBust,
        );
      }
      const base = `/api/v1/play/capture/thumb/${encodeURIComponent(sourceId)}`;
      return cacheBust != null ? `${base}?t=${cacheBust}` : base;
    },
    probePlayHookTargets: (sourceIds) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.probePlayHookTargets(sourceIds);
      }),
    listPlayHookProcesses: (sourceId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayHookProcesses(sourceId);
      }),
    setPlayCustomHookProcess: (windowApp, targetProgram) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayCustomHookProcess(windowApp, targetProgram);
      }),
    startPlayHookFromSource: (sourceId, workUid, engineOverride) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.startPlayHookFromSource(sourceId, workUid, engineOverride);
      }),
    selectPlayHookThreadOptional: (threadKey) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.selectPlayHookThreadOptional(threadKey);
      }),
    getPlayTextReplacements: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayTextReplacements();
      }),
    savePlayTextReplacements: (rules) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.savePlayTextReplacements(rules);
      }),
    getPlayTexthookerSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayTexthookerSettings();
      }),
    savePlayTexthookerSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.savePlayTexthookerSettings(settings);
      }),
    autoPickPlayHookThread: (lines) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.autoPickPlayHookThread(lines);
      }),
    ingestPlayOcrObservation: (lines) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.ingestPlayOcrObservation(lines);
      }),
    getPlayOcrOverview: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayOcrOverview();
      }),
    listPlayOcrModels: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayOcrModels();
      }),
    getPlayOcrModelStatus: (engine) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayOcrModelStatus(engine);
      }),
    startPlayOcrModelDownload: (engine) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.startPlayOcrModelDownload(engine);
      }),
    pausePlayOcrModelDownload: (engine) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.pausePlayOcrModelDownload(engine);
      }),
    cancelPlayOcrModelDownload: (engine) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.cancelPlayOcrModelDownload(engine);
      }),
    deletePlayOcrModel: (engine) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.deletePlayOcrModel(engine);
      }),
    savePlayOcrSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.savePlayOcrSettings(settings);
      }),
    setPlaySourceCrop: (sourceKey, crop) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlaySourceCrop(sourceKey, crop);
      }),
    scanPlayOcr: (sourceId, force) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.scanPlayOcr(sourceId, force);
      }),
    setPlayAutoOcr: (enabled, sourceId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayAutoOcr(enabled, sourceId);
      }),
    getPlayOverlayState: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayOverlayState();
      }),
    updatePlayOverlayConfig: (patch) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.updatePlayOverlayConfig(patch);
      }),
    togglePlayOverlay: (visible) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.togglePlayOverlay(visible);
      }),
    alignPlayOverlayOcr: (lines) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.alignPlayOverlayOcr(lines);
      }),
    setPlayOverlayHitRegions: (rects, allowClickThrough) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayOverlayHitRegions(rects, allowClickThrough);
      }),
    listPlayLineSnapshots: (limit) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayLineSnapshots(limit);
      }),
    minePlayLine: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.minePlayLine(input);
      }),
    setPlayLookupPause: (paused) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayLookupPause(paused);
      }),
    getPlayPauseStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayPauseStatus();
      }),
    setPlayPauseReason: (reason, active) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayPauseReason(reason, active);
      }),
    togglePlayPause: (reason) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.togglePlayPause(reason);
      }),
    resumePausedGame: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.resumePausedGame();
      }),
    setPlayAutoOcrHoverPaused: (paused) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setPlayAutoOcrHoverPaused
          ? s.setPlayAutoOcrHoverPaused(paused)
          : Promise.resolve();
      }),
    getPlayOverlayVocabMarks: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayOverlayVocabMarks(workUid);
      }),
    openPlayTexthookerSettings: (appKey) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.openPlayTexthookerSettings
          ? s.openPlayTexthookerSettings(appKey)
          : Promise.resolve();
      }),
    getPlayGamepadStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayGamepadStatus
          ? s.getPlayGamepadStatus()
          : Promise.resolve({
              supported: false,
              running: false,
              devices: [],
              activeFamily: "xbox" as const,
              pressedButtons: [],
              leftStick: { x: 0, y: 0 },
              rightStick: { x: 0, y: 0 },
              lastEventAtMs: null,
            });
      }),
    showKyaruMainWindow: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.showKyaruMainWindow
          ? s.showKyaruMainWindow()
          : Promise.resolve();
      }),
    listRemotePlayCatalog: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listRemotePlayCatalog();
      }),
    getRemotePlayStatus: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getRemotePlayStatus();
      }),
    startRemotePlaySession: (input) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.startRemotePlaySession(input);
      }),
    stopRemotePlaySession: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.stopRemotePlaySession();
      }),
    sendRemotePlayInput: (event) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.sendRemotePlayInput(event);
      }),
    fallbackRemotePlayToTlsWs: (reason) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.fallbackRemotePlayToTlsWs(reason);
      }),
    getDesktopQolSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getDesktopQolSettings
          ? s.getDesktopQolSettings()
          : {
              discord: { mode: "none", disableOnNsfw: true, showChars: true },
              blurNsfwCovers: false,
              minimizeToTrayOnClose: false,
            };
      }),
    saveDesktopQolSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.saveDesktopQolSettings
          ? s.saveDesktopQolSettings(settings)
          : settings;
      }),
    setDiscordActivity: (activity) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.setDiscordActivity ? s.setDiscordActivity(activity) : undefined;
      }),
    previewPlayLaunchCommand: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.previewPlayLaunchCommand) {
          throw new Error("Game launching is only available on Desktop.");
        }
        return s.previewPlayLaunchCommand(workUid);
      }),
    launchPlayGame: (workUid, autoHook) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.launchPlayGame) {
          throw new Error("Game launching is only available on Desktop.");
        }
        return s.launchPlayGame(workUid, autoHook);
      }),
    stopPlayLaunchedGame: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.stopPlayLaunchedGame ? s.stopPlayLaunchedGame(workUid) : false;
      }),
    listPlayRunningGames: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayRunningGames ? s.listPlayRunningGames() : [];
      }),
    getPlayLaunchLogs: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayLaunchLogs ? s.getPlayLaunchLogs(workUid) : [];
      }),
    clearPlayLaunchLogs: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.clearPlayLaunchLogs ? s.clearPlayLaunchLogs(workUid) : undefined;
      }),
    listPlayEnvPresets: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayEnvPresets ? s.listPlayEnvPresets() : [];
      }),
    savePlayCustomEnvPreset: (key, value, description, scope) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.savePlayCustomEnvPreset) {
          throw new Error("Env presets are only available on Desktop.");
        }
        return s.savePlayCustomEnvPreset(key, value, description, scope);
      }),
    deletePlayCustomEnvPreset: (key) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.deletePlayCustomEnvPreset) {
          throw new Error("Env presets are only available on Desktop.");
        }
        return s.deletePlayCustomEnvPreset(key);
      }),
    getPlaySystemDependencies: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlaySystemDependencies
          ? s.getPlaySystemDependencies()
          : { dependencies: [], isLinux: false, isHyprland: false };
      }),
    getPlayRuntimeSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayRuntimeSettings
          ? s.getPlayRuntimeSettings()
          : {
              wineRunnersDir: "",
              protonRunnersDir: "",
              prefixesDir: "",
              fontFolder: "",
              gamescopeDefaultParams: "",
            };
      }),
    getPlayResolvedRuntimePaths: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayResolvedRuntimePaths
          ? s.getPlayResolvedRuntimePaths()
          : {
              wineRunnersDir: "",
              protonRunnersDir: "",
              prefixesDir: "",
              codecsCacheDir: "",
              dxvkCacheDir: "",
              fontFolder: "",
            };
      }),
    savePlayRuntimeSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.savePlayRuntimeSettings) {
          throw new Error("Runtime settings are only available on Desktop.");
        }
        return s.savePlayRuntimeSettings(settings);
      }),
    listPlayInstalledRunners: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayInstalledRunners ? s.listPlayInstalledRunners() : [];
      }),
    fetchPlayRunnerReleases: (source) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.fetchPlayRunnerReleases) {
          throw new Error("Runner management is only available on Desktop.");
        }
        return s.fetchPlayRunnerReleases(source);
      }),
    downloadPlayRunner: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.downloadPlayRunner) {
          throw new Error("Runner downloads are only available on Desktop.");
        }
        return s.downloadPlayRunner(req);
      }),
    deletePlayRunner: (runnerPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.deletePlayRunner) {
          throw new Error("Runner management is only available on Desktop.");
        }
        return s.deletePlayRunner(runnerPath);
      }),
    cancelPlayRuntimeTask: (taskId) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.cancelPlayRuntimeTask ? s.cancelPlayRuntimeTask(taskId) : false;
      }),
    getPlayCodecCatalog: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayCodecCatalog ? s.getPlayCodecCatalog() : [];
      }),
    getPlayWinetrickPresets: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.getPlayWinetrickPresets ? s.getPlayWinetrickPresets() : [];
      }),
    listPlayPrefixes: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.listPlayPrefixes ? s.listPlayPrefixes() : [];
      }),
    createPlayPrefix: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.createPlayPrefix) {
          throw new Error("Prefix management is only available on Desktop.");
        }
        return s.createPlayPrefix(req);
      }),
    editPlayPrefix: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.editPlayPrefix) {
          throw new Error("Prefix management is only available on Desktop.");
        }
        return s.editPlayPrefix(req);
      }),
    renamePlayPrefix: (oldName, newName) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.renamePlayPrefix) {
          throw new Error("Prefix management is only available on Desktop.");
        }
        return s.renamePlayPrefix(oldName, newName);
      }),
    deletePlayPrefix: (name, deleteFiles) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.deletePlayPrefix) {
          throw new Error("Prefix management is only available on Desktop.");
        }
        return s.deletePlayPrefix(name, deleteFiles);
      }),
    runPlayPrefixUtility: (prefixName, utility) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.runPlayPrefixUtility) {
          throw new Error("Prefix utilities are only available on Desktop.");
        }
        return s.runPlayPrefixUtility(prefixName, utility);
      }),
    openPlayPrefixTerminal: (prefixName) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.openPlayPrefixTerminal) {
          throw new Error("Prefix terminal is only available on Desktop.");
        }
        return s.openPlayPrefixTerminal(prefixName);
      }),
    getPlayEmulatorsSettings: () =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.getPlayEmulatorsSettings) {
          throw new Error("Emulators are only available on Desktop.");
        }
        return s.getPlayEmulatorsSettings();
      }),
    savePlayEmulatorsSettings: (settings) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.savePlayEmulatorsSettings) {
          throw new Error("Emulators are only available on Desktop.");
        }
        return s.savePlayEmulatorsSettings(settings);
      }),
    getPlayPc98BiosStatus: (systemPath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.getPlayPc98BiosStatus) {
          throw new Error("PC-98 BIOS check is only available on Desktop.");
        }
        return s.getPlayPc98BiosStatus(systemPath);
      }),
    detectPlayGameRegistryKeys: (workUid, prefixName) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.detectPlayGameRegistryKeys
          ? s.detectPlayGameRegistryKeys(workUid, prefixName)
          : [];
      }),
    migratePlayGamePrefix: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.migratePlayGamePrefix) {
          throw new Error("Prefix migration is only available on Desktop.");
        }
        return s.migratePlayGamePrefix(req);
      }),
    exportPlayGameConfig: (workUid, destPath, format, includePrefix) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.exportPlayGameConfig) {
          throw new Error("Recipe export is only available on Desktop.");
        }
        return s.exportPlayGameConfig(workUid, destPath, format, includePrefix);
      }),
    inspectPlayConfigFile: (filePath) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.inspectPlayConfigFile) {
          throw new Error("Recipe import is only available on Desktop.");
        }
        return s.inspectPlayConfigFile(filePath);
      }),
    importPlayGameConfig: (req) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.importPlayGameConfig) {
          throw new Error("Recipe import is only available on Desktop.");
        }
        return s.importPlayGameConfig(req);
      }),
    getPlayGameSavedataConfig: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.getPlayGameSavedataConfig) {
          throw new Error("Savedata sync is only available on Desktop.");
        }
        return s.getPlayGameSavedataConfig(workUid);
      }),
    savePlayGameSavedataConfig: (workUid, config) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.savePlayGameSavedataConfig) {
          throw new Error("Savedata sync is only available on Desktop.");
        }
        return s.savePlayGameSavedataConfig(workUid, config);
      }),
    autoDetectPlayGameSavedata: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        return s.autoDetectPlayGameSavedata
          ? s.autoDetectPlayGameSavedata(workUid)
          : [];
      }),
    syncPlayGameSavedata: (workUid, resolution) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.syncPlayGameSavedata) {
          throw new Error("Savedata sync is only available on Desktop.");
        }
        return s.syncPlayGameSavedata(workUid, resolution);
      }),
    resetPlayGameSyncManifest: (workUid) =>
      resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!s.resetPlayGameSyncManifest) {
          throw new Error("Savedata sync is only available on Desktop.");
        }
        return s.resetPlayGameSyncManifest(workUid);
      }),
    subscribePlayLaunchLogs: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayLaunchLogs?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayRuntimeTasks: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayRuntimeTasks?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlaySession: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlaySession?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayLines: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayLines?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayOverlay: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayOverlay?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayOpenTexthookerSettings: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayOpenTexthookerSettings?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayOverlayPointer: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayOverlayPointer?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayGamepad: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayGamepad?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayEngineProgress: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayEngineProgress?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
    subscribePlayOcrModelProgress: (cb) => {
      let active = true;
      let unsub: (() => void) | null = null;
      void resolveBackend().then((s) => {
        rememberAutoBackend(s);
        if (!active) return;
        const fn = s.subscribePlayOcrModelProgress?.(cb);
        if (fn) {
          if (active) unsub = fn;
          else fn();
        }
      });
      return () => {
        active = false;
        unsub?.();
      };
    },
  };
}

let lastAutoResolvedBackend: AppServices | null = null;

function rememberAutoBackend(backend: AppServices): void {
  lastAutoResolvedBackend = backend;
}

export function initServices(): AppServices {
  if (cachedServices) {
    return cachedServices;
  }
  if (isTauriRuntime()) {
    cachedServices = createDesktopServices();
    return cachedServices;
  }

  const viteEnv =
    (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
  const mockParam =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("mock")
      : null;

  if (mockParam === "1" || viteEnv.VITE_USE_MOCK === "1") {
    cachedServices = createMockServices();
  } else if (mockParam === "0" || Boolean(viteEnv.VITE_API_BASE_URL)) {
    cachedServices = createWebServices(viteEnv.VITE_API_BASE_URL ?? "");
  } else {
    cachedServices = createAutoWebServices();
  }
  return cachedServices;
}
