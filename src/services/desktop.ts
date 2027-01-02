import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  AppServices,
  ApplyMetadataImportInput,
  AssignWorksToSeriesInput,
  BookshelfWork,
  BreakEventInput,
  ConnectDictLookupRequestEvent,
  ConnectStatus,
  ContinueImmersionEntry,
  CreateSeriesInput,
  CreateTagInput,
  CreateWorkInput,
  DashboardRangeRequest,
  DashboardRangeResponse,
  DashboardSnapshot,
  DesktopFileDropHandler,
  DownloadSyncedMediaResult,
  PendingPairingRequest,
  EpubBookManifest,
  EpubChapterContent,
  EpubImportPreview,
  EpubSearchMatch,
  HeartbeatEventInput,
  ImportedEpubResult,
  ImportedMangaResult,
  ImportEpubTargetInput,
  ImportMangaTargetInput,
  ImportScannedVideoShowsResult,
  LibrarySnapshot,
  LibrarySnapshotRequest,
  LibraryUiPreferences,
  LiveStatsSnapshot,
  LookupEventInput,
  MangaImportPreview,
  MangaSearchMatch,
  MangaVolumeManifest,
  ManualSessionInput,
  MediaAssetInfo,
  MergeWorksInput,
  MergeWorksResult,
  MiningEventInput,
  ReadingEventInput,
  RelinkWorkAssetsResult,
  SaveUnitReaderProgressInput,
  ScannedVideoFolderResult,
  Series,
  SeriesSummary,
  SessionSummary,
  SplitWorkUnitsIntoSeriesInput,
  SplitWorkUnitsIntoSeriesResult,
  SyncTransferProgress,
  Tag,
  TelemetryConfig,
  TelemetryConfigResponse,
  NativeVideoState,
  TorrentJobSnapshot,
  Unit,
  UnlinkWorksFromSeriesInput,
  UpdateSeriesInput,
  UpdateWorkInput,
  UpsertUnitInput,
  WebnovelProgressEvent,
  WorkDetail,
  WorkTelemetrySummary,
} from "./types";
import { formatWindowTitle } from "./windowTitle";

const MAX_COVER_CACHE_ENTRIES = 256;
const coverObjectUrlCache = new Map<string, string>();
const inFlightCoverLoads = new Map<string, Promise<string | null>>();

function dataUrlToObjectUrl(dataUrl: string): string | null {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  if (!mimeMatch) return null;
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeMatch[1] });
  return URL.createObjectURL(blob);
}

export function clearDesktopCoverCache(): void {
  for (const url of coverObjectUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  coverObjectUrlCache.clear();
  inFlightCoverLoads.clear();
}

function buildKyaruMediaUrl(...segments: string[]): string {
  // Tauri v2's convertFileSrc percent-encodes the entire path argument (turning "/" into "%2F"),
  // which breaks multi-segment custom protocol routes like /epub/<uid>/<asset>.
  // Derive the platform-specific protocol origin (kyaru-media://localhost on Linux/macOS,
  // http://kyaru-media.localhost on Windows/Android) via an empty path and join segments cleanly.
  const origin = convertFileSrc("", "kyaru-media").replace(/\/+$/, "");
  const encoded = segments
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join("/");
  return encoded ? `${origin}/${encoded}` : origin;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

export function createDesktopServices(): AppServices {
  return {
    getLibrarySnapshot(req?: LibrarySnapshotRequest): Promise<LibrarySnapshot> {
      return invoke<LibrarySnapshot>("get_library_snapshot", { req: req ?? {} });
    },
    getLibraryPreferences(): Promise<LibraryUiPreferences> {
      return invoke<LibraryUiPreferences>("get_library_ui_prefs_cmd");
    },
    saveLibraryPreferences(prefs: LibraryUiPreferences): Promise<LibraryUiPreferences> {
      return invoke<LibraryUiPreferences>("save_library_ui_prefs_cmd", { prefs });
    },
    getWorkDetail(workUid: string): Promise<WorkDetail> {
      return invoke<WorkDetail>("get_work_detail", { workUid });
    },
    createWork(input: CreateWorkInput): Promise<WorkDetail> {
      return invoke<WorkDetail>("create_work", { input });
    },
    updateWork(input: UpdateWorkInput): Promise<WorkDetail> {
      return invoke<WorkDetail>("update_work", { input });
    },
    applyMetadataImport(input: ApplyMetadataImportInput): Promise<WorkDetail> {
      return invoke<WorkDetail>("apply_metadata_import", { input });
    },
    deleteWork(workUid: string, options?: { localOnly?: boolean }): Promise<void> {
      const args: Record<string, unknown> = { workUid };
      if (options?.localOnly !== undefined) args.localOnly = options.localOnly;
      return invoke<void>("delete_work", args);
    },
    mergeWorks(input: MergeWorksInput): Promise<MergeWorksResult> {
      return invoke<MergeWorksResult>("merge_works", { input });
    },
    listSeries(): Promise<SeriesSummary[]> {
      return invoke<SeriesSummary[]>("list_series");
    },
    getSeries(seriesUid: string): Promise<Series> {
      return invoke<Series>("get_series", { seriesUid });
    },
    createSeries(input: CreateSeriesInput): Promise<Series> {
      return invoke<Series>("create_series", { input });
    },
    updateSeries(input: UpdateSeriesInput): Promise<Series> {
      return invoke<Series>("update_series", { input });
    },
    deleteSeries(seriesUid: string): Promise<void> {
      return invoke<void>("delete_series", { seriesUid });
    },
    assignWorksToSeries(input: AssignWorksToSeriesInput): Promise<Series> {
      return invoke<Series>("assign_works_to_series", { input });
    },
    unlinkWorksFromSeries(input: UnlinkWorksFromSeriesInput): Promise<number> {
      return invoke<number>("unlink_works_from_series", { input });
    },
    splitWorkUnitsIntoSeries(
      input: SplitWorkUnitsIntoSeriesInput,
    ): Promise<SplitWorkUnitsIntoSeriesResult> {
      return invoke<SplitWorkUnitsIntoSeriesResult>(
        "split_work_units_into_series",
        { input },
      );
    },
    upsertUnit(input: UpsertUnitInput): Promise<Unit> {
      return invoke<Unit>("upsert_unit", { input });
    },
    deleteUnit(unitUid: string, options?: { localOnly?: boolean }): Promise<void> {
      const args: Record<string, unknown> = { unitUid };
      if (options?.localOnly !== undefined) args.localOnly = options.localOnly;
      return invoke<void>("delete_unit", args);
    },
    listTags(): Promise<Tag[]> {
      return invoke<Tag[]>("list_tags");
    },
    createTag(input: CreateTagInput): Promise<Tag> {
      return invoke<Tag>("create_tag", { input });
    },
    deleteTag(tagUid: string): Promise<void> {
      return invoke<void>("delete_tag", { tagUid });
    },
    setWorkTags(workUid: string, tagUids: string[]): Promise<void> {
      return invoke<void>("set_work_tags", { workUid, tagUids });
    },
    getDashboardSnapshot(filter): Promise<DashboardSnapshot> {
      return invoke<DashboardSnapshot>("get_dashboard_snapshot_cmd", {
        filter: filter ?? null,
      });
    },
    getDashboardRange(req: DashboardRangeRequest): Promise<DashboardRangeResponse> {
      return invoke<DashboardRangeResponse>("get_dashboard_range_cmd", { req });
    },
    getWorkTelemetry(workUid: string): Promise<WorkTelemetrySummary> {
      return invoke<WorkTelemetrySummary>("get_work_telemetry_cmd", { workUid });
    },
    listWorkSessions(workUid: string, limit?: number): Promise<SessionSummary[]> {
      return invoke<SessionSummary[]>("list_work_sessions_cmd", {
        workUid,
        limit: limit ?? null,
      });
    },
    getLiveStats(): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("get_live_stats_cmd");
    },
    async subscribeLiveStats(
      cb: (snap: LiveStatsSnapshot) => void,
    ): Promise<() => void> {
      return listen<LiveStatsSnapshot>("kyaru://live-stats", (event) => {
        cb(event.payload);
      });
    },
    logManualSession(input: ManualSessionInput): Promise<SessionSummary> {
      return invoke<SessionSummary>("log_manual_session_cmd", { input });
    },
    deleteSession(sessionUid: string): Promise<void> {
      return invoke<void>("delete_session_cmd", { sessionUid });
    },
    getTelemetryConfig(): Promise<TelemetryConfigResponse> {
      return invoke<TelemetryConfigResponse>("get_telemetry_config_cmd");
    },
    updateTelemetryConfig(
      input: TelemetryConfig,
    ): Promise<TelemetryConfigResponse> {
      return invoke<TelemetryConfigResponse>("update_telemetry_config_cmd", {
        input,
      });
    },
    getPortableUiPrefs(): Promise<Record<string, unknown>> {
      return invoke<Record<string, unknown>>("get_portable_ui_prefs");
    },
    savePortableUiPrefs(
      prefs: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      return invoke<Record<string, unknown>>("save_portable_ui_prefs", { prefs });
    },
    async subscribeDataChanged(cb: () => void): Promise<() => void> {
      const [unlistenSync, unlistenNlp] = await Promise.all([
        listen("kyaru://sync-completed", () => {
          clearDesktopCoverCache();
          cb();
        }),
        listen("kyaru://nlp-updated", () => {
          cb();
        }),
      ]);
      return () => {
        unlistenSync();
        unlistenNlp();
      };
    },
    fetchExternalText(
      url: string,
      method: "GET" | "POST",
      body?: string,
      headers?: Record<string, string>,
    ): Promise<string> {
      return invoke<string>("fetch_external_text", {
        url,
        method,
        body: body ?? null,
        headers: headers ?? null,
      });
    },
    downloadAndStoreCover(
      url: string,
      headers?: Record<string, string>,
    ): Promise<string> {
      return invoke<string>("download_and_store_cover", {
        url,
        headers: headers ?? null,
      });
    },
    uploadCoverBytes(bytes: Uint8Array): Promise<string> {
      return invoke<string>("upload_cover_bytes_cmd", bytes);
    },
    previewCover(
      url: string,
      headers?: Record<string, string>,
    ): Promise<string> {
      return invoke<string>("preview_cover", {
        url,
        headers: headers ?? null,
      });
    },
    async loadCoverUrl(sha256: string): Promise<string | null> {
      const cached = coverObjectUrlCache.get(sha256);
      if (cached) {
        coverObjectUrlCache.delete(sha256);
        coverObjectUrlCache.set(sha256, cached);
        return cached;
      }

      const existingLoad = inFlightCoverLoads.get(sha256);
      if (existingLoad) {
        return existingLoad;
      }

      const promise = (async () => {
        try {
          const dataUrl = await invoke<string | null>("load_cover_url", { sha256 });
          if (!dataUrl) return null;
          const objectUrl = dataUrlToObjectUrl(dataUrl) ?? dataUrl;
          if (coverObjectUrlCache.size >= MAX_COVER_CACHE_ENTRIES) {
            const oldestKey = coverObjectUrlCache.keys().next().value;
            if (oldestKey !== undefined) {
              const evicted = coverObjectUrlCache.get(oldestKey);
              coverObjectUrlCache.delete(oldestKey);
              if (evicted?.startsWith("blob:")) {
                URL.revokeObjectURL(evicted);
              }
            }
          }
          coverObjectUrlCache.set(sha256, objectUrl);
          return objectUrl;
        } finally {
          inFlightCoverLoads.delete(sha256);
        }
      })();

      inFlightCoverLoads.set(sha256, promise);
      return promise;
    },
    async setWindowTitle(viewLabel?: string): Promise<void> {
      const formatted = formatWindowTitle(viewLabel);
      try {
        await getCurrentWindow().setTitle(formatted);
      } catch {
        if (typeof document !== "undefined") {
          document.title = formatted;
        }
      }
    },
    async isWindowFullscreen(): Promise<boolean> {
      try {
        return await getCurrentWindow().isFullscreen();
      } catch {
        return typeof document !== "undefined" && Boolean(document.fullscreenElement);
      }
    },
    async setWindowFullscreen(fullscreen: boolean): Promise<boolean> {
      try {
        await getCurrentWindow().setFullscreen(fullscreen);
        return fullscreen;
      } catch {
        if (typeof document !== "undefined") {
          try {
            if (fullscreen && !document.fullscreenElement) {
              await document.documentElement.requestFullscreen?.();
            } else if (!fullscreen && document.fullscreenElement) {
              await document.exitFullscreen?.();
            }
          } catch {
            // Fall back to viewport-filling fullscreen layout
          }
        }
        return fullscreen;
      }
    },
    getLinguisticsSnapshot(req) {
      return invoke("get_linguistics_snapshot_cmd", { req: req ?? {} });
    },
    getKanjiDetail(character, workUid) {
      return invoke("get_kanji_detail_cmd", {
        character,
        workUid: workUid ?? null,
      });
    },
    runNlpBackfill() {
      return invoke("run_nlp_backfill_cmd", {});
    },
    getAnkiConfig() {
      return invoke("get_anki_config_cmd");
    },
    updateAnkiConfig(input) {
      return invoke("update_anki_config_cmd", { input });
    },
    syncAnkiMirror() {
      return invoke("sync_anki_mirror_cmd");
    },
    inspectAnkiConnect(input) {
      return invoke("inspect_anki_connect_cmd", { input: input ?? null });
    },
    listGoals() {
      return invoke("list_goals_cmd");
    },
    createGoal(input) {
      return invoke("create_goal_cmd", { input });
    },
    updateGoal(uid, input) {
      return invoke("update_goal_cmd", { uid, input });
    },
    deleteGoal(uid) {
      return invoke("delete_goal_cmd", { uid });
    },
    getSystemThemePalette() {
      return invoke("get_system_theme_palette_cmd");
    },
    searchSentences(req) {
      return invoke("search_sentences_cmd", { req: req ?? {} });
    },
    getSentenceContext(uid, radius, familiarityMinOccurrences) {
      return invoke("get_sentence_context_cmd", {
        uid,
        radius: radius ?? 2,
        familiarityMinOccurrences: familiarityMinOccurrences ?? null,
      });
    },
    getComprehensionSummary(req) {
      return invoke("get_comprehension_summary_cmd", { req: req ?? {} });
    },
    previewSentenceCleanup(req) {
      return invoke("preview_sentence_cleanup_cmd", { req });
    },
    bulkModifySentences(req) {
      return invoke("bulk_modify_sentences_cmd", { req });
    },
    exportSentences(req) {
      return invoke("export_sentences_cmd", { req });
    },
    previewGsmImport(input) {
      return invoke("preview_gsm_import_cmd", {
        dbPath: input.dbPath ?? null,
        dbBase64: input.dbBase64 ?? null,
      });
    },
    applyGsmImport(req) {
      return invoke("apply_gsm_import_cmd", { req });
    },
    exportFullBackup() {
      return invoke("export_full_backup_cmd");
    },
    async importFullBackup(zipBase64) {
      const res = await invoke<Awaited<ReturnType<AppServices["importFullBackup"]>>>(
        "import_full_backup_cmd",
        { zipBase64 },
      );
      clearDesktopCoverCache();
      return res;
    },
    scanDataDuplicates() {
      return invoke("scan_data_duplicates_cmd");
    },
    applyDataDeduplication(options) {
      return invoke("apply_data_deduplication_cmd", { options: options ?? null });
    },
    exportMediaCsv() {
      return invoke("export_media_csv_cmd");
    },
    analyzeMediaCsv(csvContent) {
      return invoke("analyze_media_csv_cmd", { csvContent });
    },
    applyMediaCsv(req) {
      return invoke("apply_media_csv_cmd", { req });
    },
    analyzeActivityCsv(csvContent) {
      return invoke("analyze_activity_csv_cmd", { csvContent });
    },
    applyActivityCsv(req) {
      return invoke("apply_activity_csv_cmd", { req });
    },
    getSyncStatus() {
      return invoke("get_sync_status_cmd");
    },
    updateSyncConfig(config) {
      return invoke("update_sync_config_cmd", { config });
    },
    testSyncConnection(config) {
      return invoke("test_sync_connection_cmd", { config: config ?? null });
    },
    async runSync() {
      const res = await invoke<Awaited<ReturnType<AppServices["runSync"]>>>(
        "run_sync_cmd",
      );
      clearDesktopCoverCache();
      return res;
    },
    async replaceLocalFromRemote() {
      const res = await invoke<Awaited<ReturnType<AppServices["replaceLocalFromRemote"]>>>(
        "replace_local_from_remote_cmd",
      );
      clearDesktopCoverCache();
      return res;
    },
    forcePublishLocal() {
      return invoke("force_publish_local_cmd");
    },
    updateGoogleDriveOAuthConfig(config) {
      return invoke("update_google_drive_oauth_config_cmd", { config });
    },
    startGoogleDriveAuth() {
      return invoke("start_google_drive_auth_cmd");
    },
    cancelGoogleDriveAuth() {
      return invoke("cancel_google_drive_auth_cmd");
    },
    disconnectGoogleDrive() {
      return invoke("disconnect_google_drive_cmd");
    },
    downloadSyncedUnitMedia(unitUid: string): Promise<DownloadSyncedMediaResult> {
      return invoke<DownloadSyncedMediaResult>("download_synced_unit_media_cmd", {
        unitUid,
      });
    },
    async subscribeMediaDownloadProgress(cb) {
      return listen<SyncTransferProgress>(
        "kyaru://media-download-progress",
        (event) => {
          cb(event.payload);
        },
      );
    },
    inspectUnitMediaAsset(unitUid: string): Promise<MediaAssetInfo> {
      return invoke<MediaAssetInfo>("inspect_unit_media_asset_cmd", { unitUid });
    },
    bindUnitLocalMedia(
      unitUid: string,
      localPath: string,
    ): Promise<MediaAssetInfo> {
      return invoke<MediaAssetInfo>("bind_unit_local_media_cmd", {
        unitUid,
        localPath,
      });
    },
    bindUnitStreamMedia(
      unitUid: string,
      streamUrl: string,
    ): Promise<MediaAssetInfo> {
      return invoke<MediaAssetInfo>("bind_unit_stream_media_cmd", {
        unitUid,
        streamUrl,
      });
    },
    uploadUnitMediaFile(
      unitUid: string,
      fileName: string,
      bytes: Uint8Array,
    ): Promise<MediaAssetInfo> {
      return invoke<MediaAssetInfo>("upload_unit_media_bytes_cmd", bytes, {
        headers: {
          "x-unit-uid": unitUid,
          "x-file-name": encodeURIComponent(fileName),
        },
      });
    },
    unbindUnitMedia(unitUid: string): Promise<Unit> {
      return invoke<Unit>("unbind_unit_media_cmd", { unitUid });
    },
    relinkWorkMediaFolder(
      workUid: string,
      folderPath: string,
    ): Promise<RelinkWorkAssetsResult> {
      return invoke<RelinkWorkAssetsResult>("relink_work_media_folder_cmd", {
        workUid,
        folderPath,
      });
    },
    saveUnitReaderProgress(input: SaveUnitReaderProgressInput): Promise<Unit> {
      return invoke<Unit>("save_unit_reader_progress_cmd", { input });
    },
    listContinueImmersion(limit?: number): Promise<ContinueImmersionEntry[]> {
      return invoke<ContinueImmersionEntry[]>("list_continue_immersion_cmd", {
        limit: limit ?? null,
      });
    },
    getReadingBookshelf(): Promise<BookshelfWork[]> {
      return invoke<BookshelfWork[]>("get_reading_bookshelf_cmd");
    },
    resolveUnitMediaStreamUrl(
      unitUid: string,
      mediaAssetUri: string | null,
    ): string | null {
      const trimmed = mediaAssetUri?.trim();
      if (!trimmed) return null;
      if (/^https?:\/\//i.test(trimmed)) {
        return trimmed;
      }
      return buildKyaruMediaUrl("unit", unitUid);
    },
    async subscribeFileDrop(
      onDrop: DesktopFileDropHandler,
    ): Promise<() => void> {
      try {
        return await getCurrentWebview().onDragDropEvent((event) => {
          if (event.payload.type === "drop" && event.payload.paths.length > 0) {
            onDrop(event.payload.paths);
          }
        });
      } catch {
        return () => {};
      }
    },
    ingestReadingEvents(
      events: ReadingEventInput[],
    ): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("ingest_reading_events_cmd", { events });
    },
    ingestHeartbeat(
      heartbeat: HeartbeatEventInput,
    ): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("ingest_heartbeat_cmd", { heartbeat });
    },
    ingestBreakEvent(event: BreakEventInput): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("ingest_break_event_cmd", { event });
    },
    ingestLookupEvent(event: LookupEventInput): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("ingest_lookup_event_cmd", { event });
    },
    ingestMiningEvent(event: MiningEventInput): Promise<LiveStatsSnapshot> {
      return invoke<LiveStatsSnapshot>("ingest_mining_event_cmd", { event });
    },
    openUnitEpub(unitUid: string): Promise<EpubBookManifest> {
      const assetBase = buildKyaruMediaUrl("epub", unitUid);
      return invoke<EpubBookManifest>("open_unit_epub_cmd", {
        unitUid,
        assetBase,
      });
    },
    loadUnitEpubChapter(
      unitUid: string,
      chapterIndex: number,
    ): Promise<EpubChapterContent> {
      const assetBase = buildKyaruMediaUrl("epub", unitUid);
      return invoke<EpubChapterContent>("load_unit_epub_chapter_cmd", {
        unitUid,
        chapterIndex,
        assetBase,
      });
    },
    searchUnitEpub(
      unitUid: string,
      query: string,
      limit?: number,
    ): Promise<EpubSearchMatch[]> {
      return invoke<EpubSearchMatch[]>("search_unit_epub_cmd", {
        unitUid,
        query,
        limit: limit ?? null,
      });
    },
    getUnitEpubResourceUrl(unitUid: string, epubPath: string): string {
      const pathSegments = epubPath.split("/").filter((s) => s.length > 0);
      return buildKyaruMediaUrl("epub", unitUid, ...pathSegments);
    },
    async inspectUploadedEpubFile(file: File): Promise<EpubImportPreview> {
      const bytes = new Uint8Array(await file.arrayBuffer());
      return invoke<EpubImportPreview>("inspect_uploaded_epub_cmd", bytes, {
        headers: {
          "x-file-name": encodeURIComponent(file.name),
        },
      });
    },
    inspectLocalEpubPath(localPath: string): Promise<EpubImportPreview> {
      return invoke<EpubImportPreview>("inspect_local_epub_cmd", { localPath });
    },
    async importUploadedEpubFile(
      file: File,
      target?: ImportEpubTargetInput,
    ): Promise<ImportedEpubResult> {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const headers: Record<string, string> = {
        "x-file-name": encodeURIComponent(file.name),
      };
      if (target) {
        headers["x-import-target"] = encodeURIComponent(JSON.stringify(target));
      }
      return invoke<ImportedEpubResult>("import_uploaded_epub_cmd", bytes, {
        headers,
      });
    },
    importLocalEpubPath(
      localPath: string,
      target?: ImportEpubTargetInput,
    ): Promise<ImportedEpubResult> {
      return invoke<ImportedEpubResult>("import_local_epub_cmd", {
        localPath,
        target: target ?? null,
      });
    },
    openUnitManga(unitUid: string): Promise<MangaVolumeManifest> {
      const pageBase = buildKyaruMediaUrl("manga", unitUid);
      return invoke<MangaVolumeManifest>("open_unit_manga_cmd", {
        unitUid,
        pageBase,
      });
    },
    getUnitMangaPageUrl(unitUid: string, pageIndex: number): string {
      return buildKyaruMediaUrl("manga", unitUid, String(pageIndex));
    },
    searchUnitManga(
      unitUid: string,
      query: string,
      limit?: number,
    ): Promise<MangaSearchMatch[]> {
      return invoke<MangaSearchMatch[]>("search_unit_manga_cmd", {
        unitUid,
        query,
        limit: limit ?? null,
      });
    },
    async attachUnitUploadedMokuro(
      unitUid: string,
      file: File,
    ): Promise<MangaVolumeManifest> {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const pageBase = buildKyaruMediaUrl("manga", unitUid);
      return invoke<MangaVolumeManifest>("attach_unit_uploaded_mokuro_cmd", bytes, {
        headers: {
          "x-unit-uid": unitUid,
          "x-file-name": encodeURIComponent(file.name),
          "x-page-base": encodeURIComponent(pageBase),
        },
      });
    },
    attachUnitLocalMokuro(
      unitUid: string,
      localPath: string,
    ): Promise<MangaVolumeManifest> {
      const pageBase = buildKyaruMediaUrl("manga", unitUid);
      return invoke<MangaVolumeManifest>("attach_unit_local_mokuro_cmd", {
        unitUid,
        localPath,
        pageBase,
      });
    },
    detachUnitMokuro(unitUid: string): Promise<MangaVolumeManifest> {
      const pageBase = buildKyaruMediaUrl("manga", unitUid);
      return invoke<MangaVolumeManifest>("detach_unit_mokuro_cmd", {
        unitUid,
        pageBase,
      });
    },
    async inspectUploadedMangaFile(file: File): Promise<MangaImportPreview> {
      const bytes = new Uint8Array(await file.arrayBuffer());
      return invoke<MangaImportPreview>("inspect_uploaded_manga_cmd", bytes, {
        headers: {
          "x-file-name": encodeURIComponent(file.name),
        },
      });
    },
    inspectLocalMangaPath(localPath: string): Promise<MangaImportPreview> {
      return invoke<MangaImportPreview>("inspect_local_manga_cmd", { localPath });
    },
    async importUploadedMangaFile(
      file: File,
      target?: ImportMangaTargetInput,
    ): Promise<ImportedMangaResult> {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const headers: Record<string, string> = {
        "x-file-name": encodeURIComponent(file.name),
      };
      if (target) {
        headers["x-import-target"] = encodeURIComponent(JSON.stringify(target));
      }
      return invoke<ImportedMangaResult>("import_uploaded_manga_cmd", bytes, {
        headers,
      });
    },
    importLocalMangaPath(
      localPath: string,
      target?: ImportMangaTargetInput,
    ): Promise<ImportedMangaResult> {
      return invoke<ImportedMangaResult>("import_local_manga_cmd", {
        localPath,
        target: target ?? null,
      });
    },
    fetchMokuroCatalog(baseUrl?: string) {
      return invoke("fetch_mokuro_catalog_cmd", {
        baseUrl: baseUrl ?? null,
      });
    },
    fetchMokuroSeriesDetail(seriesTitle: string, baseUrl?: string) {
      return invoke("fetch_mokuro_series_detail_cmd", {
        seriesTitle,
        baseUrl: baseUrl ?? null,
      });
    },
    resolveMokuroCatalogUrl(url: string, baseUrl?: string) {
      return invoke("resolve_mokuro_catalog_url_cmd", {
        url,
        baseUrl: baseUrl ?? null,
      });
    },
    importMokuroCatalogVolume(input) {
      return invoke("import_mokuro_catalog_volume_cmd", { input });
    },
    getDictionaryConfig() {
      return invoke("get_dictionary_config_cmd");
    },
    updateDictionaryConfig(config) {
      return invoke("update_dictionary_config_cmd", { config });
    },
    testDictionaryConnection(endpoint?: string) {
      return invoke("test_dictionary_connection_cmd", {
        endpoint: endpoint ?? null,
      });
    },
    lookupDictionaryTerms(req) {
      return invoke("lookup_dictionary_terms_cmd", { req });
    },
    mineDictionaryEntry(input) {
      return invoke("mine_dictionary_entry_cmd", { input });
    },
    listWatchShelf() {
      return invoke("list_watch_shelf_cmd");
    },
    getUnitSubtitles(unitUid) {
      return invoke("get_unit_subtitles_cmd", { unitUid });
    },
    attachUnitSubtitleBytes(unitUid, fileName, bytes) {
      return invoke("attach_unit_subtitle_bytes_cmd", {
        unitUid,
        fileName,
        bytes,
      });
    },
    loadUnitSecondarySubtitles(unitUid) {
      return invoke("load_unit_secondary_subtitles_cmd", { unitUid });
    },
    attachUnitSecondarySubtitle(unitUid, fileName, bytes) {
      return invoke("attach_unit_secondary_subtitle_cmd", {
        unitUid,
        fileName,
        bytesBase64: uint8ArrayToBase64(bytes),
      });
    },
    clearUnitSecondarySubtitles(unitUid) {
      return invoke("clear_unit_secondary_subtitles_cmd", { unitUid });
    },
    importLocalVideo(req) {
      return invoke("import_local_video_cmd", { req });
    },
    openExternalUrl(url) {
      return invoke<void>("open_external_url", { url });
    },
    pickLocalFolder(title) {
      return invoke<string | null>("pick_local_folder", {
        title: title ?? null,
      });
    },
    pickLocalFile(options) {
      return invoke<string | null>("pick_local_file", {
        options: options ?? null,
      });
    },
    scanLocalVideoFolder(input) {
      return invoke<ScannedVideoFolderResult>("scan_local_video_folder", {
        input,
      });
    },
    importScannedVideoShows(input) {
      return invoke<ImportScannedVideoShowsResult>(
        "import_scanned_video_shows",
        { input },
      );
    },
    checkYtdlpStatus() {
      return invoke("check_ytdlp_status_cmd");
    },
    getYtdlpCookieConfig() {
      return invoke("get_ytdlp_cookie_config_cmd");
    },
    updateYtdlpCookieConfig(config) {
      return invoke("update_ytdlp_cookie_config_cmd", { config });
    },
    inspectYoutubeUrl(url) {
      return invoke("inspect_youtube_url_cmd", { url });
    },
    importYoutubeVideo(req) {
      return invoke("import_youtube_video_cmd", { req });
    },
    resolveUnitVideoStream(
      unitUid,
      quality,
      startSeconds,
      maxHeight,
      forceRefresh,
    ) {
      const args: Record<string, unknown> = { unitUid };
      if (quality !== undefined) args.quality = quality;
      if (startSeconds !== undefined) args.startSeconds = startSeconds;
      if (maxHeight !== undefined && maxHeight !== null) {
        args.maxHeight = maxHeight;
      }
      if (forceRefresh) args.forceRefresh = true;
      return invoke("resolve_unit_video_stream_cmd", args);
    },
    initYoutubeChat(urlOrId) {
      return invoke("init_youtube_chat_cmd", { urlOrId });
    },
    pollYoutubeChat(input) {
      return invoke("poll_youtube_chat_cmd", { input });
    },
    kind: "desktop",
    torrentsSupported: true,
    searchNyaa(input) {
      return invoke("search_nyaa_cmd", { input });
    },
    inspectTorrent(input) {
      return invoke("inspect_torrent_cmd", { input });
    },
    importTorrent(input) {
      return invoke("import_torrent_cmd", { input });
    },
    listTorrents() {
      return invoke("list_torrents_cmd");
    },
    pauseTorrent(infoHash) {
      return invoke("pause_torrent_cmd", { infoHash });
    },
    resumeTorrent(infoHash) {
      return invoke("resume_torrent_cmd", { infoHash });
    },
    removeTorrent(infoHash, deleteFiles) {
      return invoke("remove_torrent_cmd", { infoHash, deleteFiles });
    },
    getTorrentSettings() {
      return invoke("get_torrent_settings_cmd");
    },
    updateTorrentSettings(settings) {
      return invoke("update_torrent_settings_cmd", { settings });
    },
    async subscribeTorrents(cb) {
      return listen<TorrentJobSnapshot[]>("kyaru://torrents", (event) => {
        cb(event.payload);
      });
    },
    getVideoBackendCapabilities() {
      return invoke("get_video_backend_capabilities_cmd");
    },
    nativeVideoMount(rect) {
      return invoke("native_video_mount_cmd", { rect });
    },
    nativeVideoSetRect(rect) {
      return invoke("native_video_set_rect_cmd", { rect });
    },
    nativeVideoLoad(unitUid, maxHeight, forceRefresh) {
      const args: Record<string, unknown> = { unitUid };
      if (maxHeight !== undefined && maxHeight !== null) {
        args.maxHeight = maxHeight;
      }
      if (forceRefresh) args.forceRefresh = true;
      return invoke("native_video_load_cmd", args);
    },
    nativeVideoCommand(command) {
      return invoke("native_video_command_cmd", { command });
    },
    nativeVideoUnmount() {
      return invoke("native_video_unmount_cmd");
    },
    async subscribeNativeVideoState(cb) {
      return listen<NativeVideoState>("kyaru://native-video-state", (event) => {
        cb(event.payload);
      });
    },
    extractEmbeddedUnitSubtitle(unitUid, trackIndex) {
      return invoke("extract_embedded_unit_subtitle_cmd", {
        unitUid,
        trackIndex,
      });
    },
    captureNativeVideoFrame(maxWidth) {
      return invoke("capture_native_video_frame_cmd", {
        maxWidth: maxWidth ?? null,
      });
    },
    annotateSubtitleCues(req) {
      return invoke("annotate_subtitle_cues_cmd", { req });
    },
    getWatchMiningSettings() {
      return invoke("get_watch_mining_settings_cmd");
    },
    updateWatchMiningSettings(settings) {
      return invoke("update_watch_mining_settings_cmd", { settings });
    },
    extractCueAudio(req) {
      return invoke("extract_cue_audio_cmd", { req });
    },
    captureCueAvif(req) {
      return invoke("capture_cue_avif_cmd", { req });
    },
    updateLastAnkiCard(input) {
      return invoke("update_last_anki_card_cmd", { input });
    },
    browseAnkiNote(noteId) {
      return invoke("browse_anki_note_cmd", { noteId });
    },
    getEmbeddedHachidoriStatus() {
      return invoke("get_embedded_hachidori_status_cmd");
    },
    installEmbeddedHachidori() {
      return invoke("install_embedded_hachidori_cmd");
    },
    importEmbeddedHachidoriZip(fileName, bytes) {
      return invoke("import_embedded_hachidori_zip_cmd", { fileName, bytes });
    },
    uninstallEmbeddedHachidori() {
      return invoke("uninstall_embedded_hachidori_cmd");
    },
    getHoshiAndroidConfig() {
      return invoke("get_hoshi_android_config_cmd");
    },
    updateHoshiAndroidConfig(update) {
      return invoke("update_hoshi_android_config_cmd", { update });
    },
    previewHoshiAndroidSync(request = {}) {
      return invoke("preview_hoshi_android_sync_cmd", {
        request: { ...request, dryRun: true },
      });
    },
    runHoshiAndroidSync(request = {}) {
      return invoke("run_hoshi_android_sync_cmd", {
        request: { ...request, dryRun: false },
      });
    },
    importHoshiAndroidArchive(input) {
      return invoke("import_hoshi_android_archive_cmd", { input });
    },
    exportHoshiAndroidArchive(input = {}) {
      return invoke("export_hoshi_android_archive_cmd", { input });
    },
    inspectWebnovelUrl(url) {
      return invoke("inspect_webnovel_url_cmd", { url });
    },
    downloadWebnovel(request) {
      return invoke("download_webnovel_cmd", { request });
    },
    checkWebnovelUpdates(workUid) {
      return invoke("check_webnovel_updates_cmd", { workUid });
    },
    updateWebnovel(request) {
      return invoke("update_webnovel_cmd", { request });
    },
    cancelWebnovelJob(jobId) {
      return invoke("cancel_webnovel_job_cmd", { jobId });
    },
    async subscribeWebnovelProgress(cb) {
      return listen<WebnovelProgressEvent>("kyaru://webnovel-progress", (event) => {
        cb(event.payload);
      });
    },
    listMediaServers() {
      return invoke("list_media_servers_cmd");
    },
    saveMediaServer(input) {
      return invoke("save_media_server_cmd", { input });
    },
    deleteMediaServer(serverUid) {
      return invoke("delete_media_server_cmd", { serverUid });
    },
    testMediaServer(serverUid) {
      return invoke("test_media_server_cmd", { serverUid });
    },
    signInJellyfinServer(input) {
      return invoke("sign_in_jellyfin_server_cmd", { input });
    },
    listJellyfinUsers(input) {
      return invoke("list_jellyfin_users_cmd", { input });
    },
    startPlexPinAuth() {
      return invoke("start_plex_pin_auth_cmd");
    },
    pollPlexPinAuth(pinId) {
      return invoke("poll_plex_pin_auth_cmd", { pinId });
    },
    completePlexPinServer(input) {
      return invoke("complete_plex_pin_server_cmd", { input });
    },
    listMediaServerLibraries(serverUid) {
      return invoke("list_media_server_libraries_cmd", { serverUid });
    },
    listMediaServerSeries(serverUid, libraryId, searchQuery) {
      return invoke("list_media_server_series_cmd", {
        serverUid,
        libraryId,
        searchQuery: searchQuery ?? null,
      });
    },
    getMediaServerSeriesDetail(serverUid, seriesId) {
      return invoke("get_media_server_series_detail_cmd", {
        serverUid,
        seriesId,
      });
    },
    getMediaServerPosterUrl(serverUid, itemId) {
      return invoke("get_media_server_poster_url_cmd", { serverUid, itemId });
    },
    importMediaServerSeries(input) {
      return invoke("import_media_server_series_cmd", { input });
    },
    refreshMediaServerWork(workUid) {
      return invoke("refresh_media_server_work_cmd", { workUid });
    },
    prepareMediaServerPlayback(unitUid) {
      return invoke("prepare_media_server_playback_cmd", { unitUid });
    },
    fetchMediaServerSubtitle(input) {
      return invoke("fetch_media_server_subtitle_cmd", { input });
    },
    reportMediaServerProgress(input) {
      return invoke("report_media_server_progress_cmd", { input });
    },
    getJimakuConfig() {
      return invoke("get_jimaku_config_cmd");
    },
    saveJimakuConfig(input) {
      return invoke("save_jimaku_config_cmd", { input });
    },
    testJimakuConnection(input) {
      return invoke("test_jimaku_connection_cmd", { input: input ?? null });
    },
    searchJimakuEntries(input) {
      return invoke("search_jimaku_entries_cmd", { input });
    },
    listJimakuEntryFiles(entryId, episode, nameFilter) {
      return invoke("list_jimaku_entry_files_cmd", {
        entryId,
        episode: episode ?? null,
        nameFilter: nameFilter ?? null,
      });
    },
    inspectJimakuArchive(input) {
      return invoke("inspect_jimaku_archive_cmd", { input });
    },
    downloadJimakuSubtitle(input) {
      return invoke("download_jimaku_subtitle_cmd", { input });
    },
    getMpvPluginsOverview() {
      return invoke("get_mpv_plugins_overview_cmd");
    },
    updateMpvPluginsConfig(input) {
      return invoke("update_mpv_plugins_config_cmd", { input });
    },
    installMpvPlugin(pluginId) {
      return invoke("install_mpv_plugin_cmd", { pluginId });
    },
    setMpvPluginEnabled(pluginId, enabled) {
      return invoke("set_mpv_plugin_enabled_cmd", { pluginId, enabled });
    },
    uninstallMpvPlugin(pluginId) {
      return invoke("uninstall_mpv_plugin_cmd", { pluginId });
    },
    getMpvScriptOpt(name) {
      return invoke("get_mpv_script_opt_cmd", { name });
    },
    saveMpvScriptOpt(input) {
      return invoke("save_mpv_script_opt_cmd", { input });
    },
    getConnectStatus() {
      return invoke("get_connect_status_cmd");
    },
    updateConnectConfig(input) {
      return invoke("update_connect_config_cmd", { input });
    },
    createConnectPairingTicket() {
      return invoke("create_connect_pairing_ticket_cmd");
    },
    respondConnectPairingRequest(input) {
      return invoke("respond_connect_pairing_request_cmd", { input });
    },
    revokeConnectClient(deviceId) {
      return invoke("revoke_connect_client_cmd", { deviceId });
    },
    regenerateConnectHostCert() {
      return invoke("regenerate_connect_host_cert_cmd");
    },
    discoverConnectLanHosts() {
      return invoke("discover_connect_lan_hosts_cmd");
    },
    pairConnectWithUri(input) {
      return invoke("pair_connect_with_uri_cmd", { input });
    },
    requestConnectPairing(input) {
      return invoke("request_connect_pairing_cmd", { input });
    },
    pollConnectPairing(hostUrl, requestId) {
      return invoke("poll_connect_pairing_cmd", { hostUrl, requestId });
    },
    completeConnectPinPairing(input) {
      return invoke("complete_connect_pin_pairing_cmd", { input });
    },
    switchConnectHost(hostId) {
      return invoke("switch_connect_host_cmd", { hostId });
    },
    removeConnectHost(hostId) {
      return invoke("remove_connect_host_cmd", { hostId });
    },
    runConnectSyncNow(reason) {
      return invoke("run_connect_sync_now_cmd", { reason: reason ?? null });
    },
    refreshConnectWatchShelf() {
      return invoke("refresh_connect_watch_shelf_cmd");
    },
    downloadConnectVideo(unitUid) {
      return invoke("download_connect_video_cmd", { unitUid });
    },
    lookupConnectHostDictionary(text, scanLength) {
      return invoke("lookup_connect_host_dictionary_cmd", {
        text,
        scanLength: scanLength ?? null,
      });
    },
    respondConnectDictionaryLookup(input) {
      return invoke("respond_connect_dictionary_lookup_cmd", { input });
    },
    subscribeConnectPairingRequests(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<PendingPairingRequest>("kyaru://connect-pair-request", (event) => {
        if (active) cb(event.payload);
      }).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribeConnectStatus(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<ConnectStatus>("kyaru://connect-status-changed", (event) => {
        if (active) cb(event.payload);
      }).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribeConnectDictLookupRequests(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<ConnectDictLookupRequestEvent>(
        "kyaru://connect-dict-lookup-req",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    listPlayShelf() {
      return invoke("list_play_shelf_cmd");
    },
    savePlayGameProfile(input) {
      return invoke("save_play_game_profile_cmd", { input });
    },
    deletePlayGameProfile(workUid) {
      return invoke("delete_play_game_profile_cmd", { workUid });
    },
    getPlayEnginesOverview() {
      return invoke("get_play_engines_overview_cmd");
    },
    installPlayEngine(packageId) {
      return invoke("install_play_engine_cmd", { packageId });
    },
    uninstallPlayEngine(packageId) {
      return invoke("uninstall_play_engine_cmd", { packageId });
    },
    cancelPlayEngineInstall() {
      return invoke("cancel_play_engine_install_cmd");
    },
    listRunningGameProcesses() {
      return invoke("list_running_game_processes_cmd");
    },
    searchPlayAgentScripts(query, processHint, limit) {
      return invoke("search_play_agent_scripts_cmd", {
        query: query ?? null,
        processHint: processHint ?? null,
        limit: limit ?? null,
      });
    },
    getPlaySessionSnapshot() {
      return invoke("get_play_session_snapshot_cmd");
    },
    startPlayHookSession(input) {
      return invoke("start_play_hook_session_cmd", { input });
    },
    stopPlayHookSession() {
      return invoke("stop_play_hook_session_cmd");
    },
    selectPlayHookThread(threadKey) {
      return invoke("select_play_hook_thread_cmd", { threadKey });
    },
    insertPlayManualHcode(code) {
      return invoke("insert_play_manual_hcode_cmd", { code });
    },
    ingestPlayHookText(text, threadKey) {
      return invoke("ingest_play_hook_text_cmd", {
        text,
        threadKey: threadKey ?? null,
      });
    },
    listPlayCaptureSources() {
      return invoke("list_play_capture_sources_cmd");
    },
    getPlayCaptureStatus() {
      return invoke("get_play_capture_status_cmd");
    },
    requestPlayCapturePermission() {
      return invoke("request_play_capture_permission_cmd");
    },
    capturePlaySourceFrame(request) {
      return invoke("capture_play_source_frame_cmd", { request });
    },
    getPlayCapturePreviewMeta() {
      return invoke("get_play_capture_preview_meta_cmd");
    },
    getPlayCapturePreviewUrl(cacheBust) {
      const base = buildKyaruMediaUrl("play", "capture", "preview");
      return cacheBust != null ? `${base}?t=${cacheBust}` : base;
    },
    getPlayCaptureThumbnailUrl(sourceId, cacheBust) {
      const base = buildKyaruMediaUrl("play", "capture", "thumb", sourceId);
      return cacheBust != null ? `${base}?t=${cacheBust}` : base;
    },
    probePlayHookTargets(sourceIds) {
      return invoke("probe_play_hook_targets_cmd", { sourceIds });
    },
    listPlayHookProcesses(sourceId) {
      return invoke("list_play_hook_processes_cmd", {
        sourceId: sourceId ?? null,
      });
    },
    setPlayCustomHookProcess(windowApp, targetProgram) {
      return invoke("set_play_custom_hook_process_cmd", {
        windowApp,
        targetProgram: targetProgram ?? null,
      });
    },
    startPlayHookFromSource(sourceId, workUid, engineOverride) {
      return invoke("start_play_hook_from_source_cmd", {
        sourceId,
        workUid: workUid ?? null,
        engineOverride: engineOverride ?? null,
      });
    },
    selectPlayHookThreadOptional(threadKey) {
      return invoke("select_play_hook_thread_optional_cmd", {
        threadKey: threadKey ?? null,
      });
    },
    getPlayTextReplacements() {
      return invoke("get_play_text_replacements_cmd");
    },
    savePlayTextReplacements(rules) {
      return invoke("save_play_text_replacements_cmd", { rules });
    },
    getPlayTexthookerSettings() {
      return invoke("get_play_texthooker_settings_cmd");
    },
    savePlayTexthookerSettings(settings) {
      return invoke("save_play_texthooker_settings_cmd", { settings });
    },
    autoPickPlayHookThread(lines) {
      return invoke("auto_pick_play_hook_thread_cmd", { lines });
    },
    ingestPlayOcrObservation(lines) {
      return invoke("ingest_play_ocr_observation_cmd", { lines });
    },
    getPlayOcrOverview() {
      return invoke("get_play_ocr_overview_cmd");
    },
    listPlayOcrModels() {
      return invoke("list_play_ocr_models_cmd");
    },
    getPlayOcrModelStatus(engine) {
      return invoke("get_play_ocr_model_status_cmd", { engine });
    },
    startPlayOcrModelDownload(engine) {
      return invoke("start_play_ocr_model_download_cmd", { engine });
    },
    pausePlayOcrModelDownload(engine) {
      return invoke("pause_play_ocr_model_download_cmd", { engine });
    },
    cancelPlayOcrModelDownload(engine) {
      return invoke("cancel_play_ocr_model_download_cmd", { engine });
    },
    deletePlayOcrModel(engine) {
      return invoke("delete_play_ocr_model_cmd", { engine });
    },
    savePlayOcrSettings(settings) {
      return invoke("save_play_ocr_settings_cmd", { settings });
    },
    setPlaySourceCrop(sourceKey, crop) {
      return invoke("set_play_source_crop_cmd", { sourceKey, crop });
    },
    scanPlayOcr(sourceId, force) {
      return invoke("scan_play_ocr_cmd", {
        sourceId,
        force: force ?? false,
      });
    },
    setPlayAutoOcr(enabled, sourceId) {
      return invoke("set_play_auto_ocr_cmd", {
        enabled,
        sourceId: sourceId ?? null,
      });
    },
    getPlayOverlayState() {
      return invoke("get_play_overlay_state_cmd");
    },
    updatePlayOverlayConfig(patch) {
      return invoke("update_play_overlay_config_cmd", { patch });
    },
    togglePlayOverlay(visible) {
      return invoke("toggle_play_overlay_cmd", { visible: visible ?? null });
    },
    alignPlayOverlayOcr(lines) {
      return invoke("align_play_overlay_ocr_cmd", { lines });
    },
    setPlayOverlayHitRegions(rects, allowClickThrough) {
      return invoke("set_play_overlay_hit_regions_cmd", {
        rects,
        allowClickThrough,
      });
    },
    listPlayLineSnapshots(limit) {
      return invoke("list_play_line_snapshots_cmd", { limit: limit ?? null });
    },
    minePlayLine(input) {
      return invoke("mine_play_line_cmd", { input });
    },
    setPlayLookupPause(paused) {
      return invoke("set_play_lookup_pause_cmd", { paused });
    },
    getPlayPauseStatus() {
      return invoke("get_play_pause_status_cmd");
    },
    setPlayPauseReason(reason, active) {
      return invoke("set_play_pause_reason_cmd", { reason, active });
    },
    togglePlayPause(reason) {
      return invoke("toggle_play_pause_cmd", { reason: reason ?? null });
    },
    resumePausedGame() {
      return invoke("resume_paused_game_cmd");
    },
    setPlayAutoOcrHoverPaused(paused) {
      return invoke<void>("set_play_auto_ocr_hover_paused_cmd", { paused });
    },
    getPlayOverlayVocabMarks(workUid) {
      return invoke("get_play_overlay_vocab_marks_cmd", {
        workUid: workUid ?? null,
      });
    },
    openPlayTexthookerSettings(appKey) {
      return invoke<void>("open_play_texthooker_settings_cmd", {
        appKey: appKey ?? null,
      });
    },
    getPlayGamepadStatus() {
      return invoke("get_play_gamepad_status_cmd");
    },
    showKyaruMainWindow() {
      return invoke<void>("show_kyaru_main_window_cmd");
    },
    listRemotePlayCatalog() {
      return invoke("list_remote_play_catalog_cmd");
    },
    getRemotePlayStatus() {
      return invoke("get_remote_play_status_cmd");
    },
    startRemotePlaySession(input) {
      return invoke("start_remote_play_session_cmd", { input });
    },
    stopRemotePlaySession() {
      return invoke("stop_remote_play_session_cmd");
    },
    sendRemotePlayInput(event) {
      return invoke("send_remote_play_input_cmd", { event });
    },
    fallbackRemotePlayToTlsWs(reason) {
      return invoke("fallback_remote_play_to_tls_ws_cmd", { reason });
    },
    getDesktopQolSettings() {
      return invoke("get_desktop_qol_settings_cmd");
    },
    saveDesktopQolSettings(settings) {
      return invoke("save_desktop_qol_settings_cmd", { settings });
    },
    setDiscordActivity(activity) {
      return invoke("set_discord_activity_cmd", { activity });
    },
    previewPlayLaunchCommand(workUid) {
      return invoke("preview_play_launch_command_cmd", { workUid });
    },
    launchPlayGame(workUid, autoHook) {
      return invoke("launch_play_game_cmd", {
        workUid,
        autoHook: autoHook ?? true,
      });
    },
    stopPlayLaunchedGame(workUid) {
      return invoke("stop_play_launched_game_cmd", { workUid });
    },
    listPlayRunningGames() {
      return invoke("list_play_running_games_cmd");
    },
    getPlayLaunchLogs(workUid) {
      return invoke("get_play_launch_logs_cmd", { workUid });
    },
    clearPlayLaunchLogs(workUid) {
      return invoke("clear_play_launch_logs_cmd", { workUid });
    },
    listPlayEnvPresets() {
      return invoke("list_play_env_presets_cmd");
    },
    savePlayCustomEnvPreset(key, value, description, scope) {
      return invoke("save_play_custom_env_preset_cmd", {
        key,
        value,
        description,
        scope,
      });
    },
    deletePlayCustomEnvPreset(key) {
      return invoke("delete_play_custom_env_preset_cmd", { key });
    },
    getPlaySystemDependencies() {
      return invoke("get_play_system_dependencies_cmd");
    },
    getPlayRuntimeSettings() {
      return invoke("get_play_runtime_settings_cmd");
    },
    getPlayResolvedRuntimePaths() {
      return invoke("get_play_resolved_runtime_paths_cmd");
    },
    savePlayRuntimeSettings(settings) {
      return invoke("save_play_runtime_settings_cmd", { settings });
    },
    listPlayInstalledRunners() {
      return invoke("list_play_installed_runners_cmd");
    },
    fetchPlayRunnerReleases(source) {
      return invoke("fetch_play_runner_releases_cmd", { source });
    },
    downloadPlayRunner(req) {
      return invoke("download_play_runner_cmd", { req });
    },
    deletePlayRunner(runnerPath) {
      return invoke("delete_play_runner_cmd", { runnerPath });
    },
    cancelPlayRuntimeTask(taskId) {
      return invoke("cancel_play_runtime_task_cmd", { taskId });
    },
    getPlayCodecCatalog() {
      return invoke("get_play_codec_catalog_cmd");
    },
    getPlayWinetrickPresets() {
      return invoke("get_play_winetrick_presets_cmd");
    },
    listPlayPrefixes() {
      return invoke("list_play_prefixes_cmd");
    },
    createPlayPrefix(req) {
      return invoke("create_play_prefix_cmd", { req });
    },
    editPlayPrefix(req) {
      return invoke("edit_play_prefix_cmd", { req });
    },
    renamePlayPrefix(oldName, newName) {
      return invoke("rename_play_prefix_cmd", { oldName, newName });
    },
    deletePlayPrefix(name, deleteFiles) {
      return invoke("delete_play_prefix_cmd", { name, deleteFiles });
    },
    runPlayPrefixUtility(prefixName, utility) {
      return invoke("run_play_prefix_utility_cmd", { prefixName, utility });
    },
    openPlayPrefixTerminal(prefixName) {
      return invoke("open_play_prefix_terminal_cmd", { prefixName });
    },
    getPlayEmulatorsSettings() {
      return invoke("get_play_emulators_settings_cmd");
    },
    savePlayEmulatorsSettings(settings) {
      return invoke("save_play_emulators_settings_cmd", { settings });
    },
    getPlayPc98BiosStatus(systemPath) {
      return invoke("get_play_pc98_bios_status_cmd", {
        systemPath: systemPath ?? null,
      });
    },
    detectPlayGameRegistryKeys(workUid, prefixName) {
      return invoke("detect_play_game_registry_keys_cmd", {
        workUid,
        prefixName: prefixName ?? null,
      });
    },
    migratePlayGamePrefix(req) {
      return invoke("migrate_play_game_prefix_cmd", { req });
    },
    exportPlayGameConfig(workUid, destPath, format, includePrefix) {
      return invoke("export_play_game_config_cmd", {
        workUid,
        destPath,
        format,
        includePrefix,
      });
    },
    inspectPlayConfigFile(filePath) {
      return invoke("inspect_play_config_file_cmd", { filePath });
    },
    importPlayGameConfig(req) {
      return invoke("import_play_game_config_cmd", { req });
    },
    getPlayGameSavedataConfig(workUid) {
      return invoke("get_play_game_savedata_config_cmd", { workUid });
    },
    savePlayGameSavedataConfig(workUid, config) {
      return invoke("save_play_game_savedata_config_cmd", { workUid, config });
    },
    autoDetectPlayGameSavedata(workUid) {
      return invoke("auto_detect_play_game_savedata_cmd", { workUid });
    },
    syncPlayGameSavedata(workUid, resolution) {
      return invoke("sync_play_game_savedata_cmd", {
        workUid,
        resolution: resolution ?? "defer",
      });
    },
    resetPlayGameSyncManifest(workUid) {
      return invoke("reset_play_game_sync_manifest_cmd", { workUid });
    },
    subscribePlayLaunchLogs(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").GameLaunchLogEvent>(
        "kyaru://play-launch-log",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayRuntimeTasks(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").RuntimeTaskEvent>(
        "kyaru://play-runtime-task",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlaySession(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").PlaySessionSnapshot>(
        "kyaru://play-session-state",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayLines(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").PlayLineEvent>(
        "kyaru://play-line",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayOverlay(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").OverlayStateSnapshot>(
        "kyaru://play-overlay-state",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayOpenTexthookerSettings(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<{ appKey?: string | null }>(
        "kyaru:open-texthooker-settings",
        (event) => {
          if (active) cb(event.payload?.appKey ?? null);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayOverlayPointer(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").OverlayPointerEvent>(
        "kyaru://play-overlay-pointer",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayGamepad(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").PlayGamepadEvent>(
        "kyaru://play-gamepad-event",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayEngineProgress(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").EngineDownloadProgressEvent>(
        "kyaru://play-engine-progress",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
    subscribePlayOcrModelProgress(cb) {
      let active = true;
      let unlisten: (() => void) | null = null;
      void listen<import("./types").OcrModelStatus>(
        "kyaru://play-ocr-model-progress",
        (event) => {
          if (active) cb(event.payload);
        },
      ).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
      return () => {
        active = false;
        unlisten?.();
      };
    },
  };
}
