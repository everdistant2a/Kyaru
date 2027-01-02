export type MediaCategory = "Watching" | "Listening" | "Reading" | "Playing";
export type WorkStatus = "Active" | "Archived";
export type TrackingStatus =
  | "Ongoing"
  | "Complete"
  | "Paused"
  | "Dropped"
  | "Not Started"
  | "Untracked";
export type UnitKind = "volume" | "chapter" | "episode" | "route" | "part";
export type TagNamespace = "genre" | "tag" | "custom";

export interface Work {
  uid: string;
  title: string;
  variant: string;
  category: MediaCategory;
  subcategory: string;
  status: WorkStatus;
  trackingStatus: TrackingStatus;
  language: string;
  description: string;
  coverBlobSha256: string | null;
  characterCountTarget: number;
  unitCountTarget: number;
  extraData: Record<string, string>;
  seriesUid?: string | null;
  seriesTitle?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
  createdAt: number;
  updatedAt: number;
  updatedByDeviceId: string;
}

export interface WorkSummary extends Omit<Work, "description"> {
  tagUids: string[];
  unitCount: number;
  completedUnitCount: number;
  totalUnitChars: number;
  firstActivityDate: string | null;
  lastActivityDate: string | null;
  loggedSeconds: number;
  loggedCharacters: number;
  sessionCount: number;
}

export type LibrarySortDirection = "asc" | "desc";

export type LibrarySortBuiltinField =
  | "title"
  | "updatedAt"
  | "createdAt"
  | "lastActivity"
  | "firstActivity"
  | "loggedSeconds"
  | "loggedCharacters"
  | "characterCountTarget"
  | "unitCount"
  | "trackingStatus"
  | "category"
  | "subcategory";

export type LibrarySortField =
  | { kind: "builtin"; field: LibrarySortBuiltinField }
  | { kind: "extraData"; key: string };

export interface LibrarySortStage {
  id: string;
  field: LibrarySortField;
  direction: LibrarySortDirection;
}

export interface LibrarySortConfig {
  keepArchivedLast: boolean;
  keepOngoingFirst: boolean;
  stages: LibrarySortStage[];
}

export interface LibraryUiPreferences {
  viewMode: "poster" | "grid" | "list";
  gridZoom: number;
  includeArchived: boolean;
  groupByCategory: boolean;
  sortConfig: LibrarySortConfig | null;
}

export interface CreateWorkInput {
  title: string;
  variant: string;
  category: MediaCategory;
  subcategory: string;
  status: WorkStatus;
  trackingStatus: TrackingStatus;
  language: string;
  description: string;
  coverBlobSha256?: string | null;
  characterCountTarget: number;
  unitCountTarget: number;
  extraData: Record<string, string>;
  tagUids: string[];
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface UpdateWorkInput {
  uid: string;
  title: string;
  variant: string;
  category: MediaCategory;
  subcategory: string;
  status: WorkStatus;
  trackingStatus: TrackingStatus;
  language: string;
  description: string;
  coverBlobSha256?: string | null;
  characterCountTarget: number;
  unitCountTarget: number;
  extraData: Record<string, string>;
  tagUids?: string[];
  expectedUpdatedAt?: number;
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface Unit {
  uid: string;
  workUid: string;
  unitKind: UnitKind;
  sortIndex: number;
  numberLabel: string;
  title: string;
  characterCount: number;
  pageCount: number;
  durationSeconds: number;
  coverBlobSha256: string | null;
  trackingStatus: TrackingStatus;
  mediaAssetUri: string | null;
  mediaAssetSha256: string | null;
  readerProgressJson: string;
  createdAt: number;
  updatedAt: number;
  updatedByDeviceId: string;
}

export interface UpsertUnitInput {
  uid?: string | null;
  workUid: string;
  unitKind: UnitKind;
  sortIndex: number;
  numberLabel: string;
  title: string;
  characterCount: number;
  pageCount: number;
  durationSeconds: number;
  coverBlobSha256?: string | null;
  trackingStatus: TrackingStatus;
}

export interface ScaffoldUnitInput {
  unitKind: UnitKind;
  sortIndex: number;
  numberLabel: string;
  title: string;
  characterCount: number;
  pageCount: number;
  durationSeconds: number;
  coverBlobSha256?: string | null;
}

export interface ApplyMetadataImportInput {
  workUid?: string | null;
  expectedUpdatedAt?: number;
  title?: string;
  variant?: string;
  category?: MediaCategory;
  subcategory?: string;
  language?: string;
  description?: string;
  coverBlobSha256?: string | null;
  characterCountTarget?: number;
  unitCountTarget?: number;
  extraDataPatch: Record<string, string>;
  addTags: CreateTagInput[];
  scaffoldUnits: ScaffoldUnitInput[];
}

export interface Tag {
  uid: string;
  namespace: TagNamespace;
  name: string;
  color: string;
  updatedAt: number;
  updatedByDeviceId: string;
}

export interface CreateTagInput {
  namespace: TagNamespace;
  name: string;
  color: string;
}

export interface Series {
  uid: string;
  title: string;
  variant: string;
  description: string;
  coverBlobSha256: string | null;
  unitCountTarget: number;
  extraData: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  updatedByDeviceId: string;
}

export interface SeriesSummary {
  uid: string;
  title: string;
  variant: string;
  description: string;
  coverBlobSha256: string | null;
  unitCountTarget: number;
  extraData: Record<string, string>;
  workCount: number;
  completedWorkCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSeriesInput {
  title: string;
  variant?: string;
  description?: string;
  coverBlobSha256?: string | null;
  unitCountTarget?: number;
  extraData?: Record<string, string>;
}

export interface UpdateSeriesInput {
  uid: string;
  title: string;
  variant?: string;
  description?: string;
  coverBlobSha256?: string | null;
  unitCountTarget?: number;
  extraData?: Record<string, string>;
  expectedUpdatedAt?: number | null;
}

export interface SeriesMemberAssignment {
  workUid: string;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface AssignWorksToSeriesInput {
  seriesUid?: string | null;
  newSeriesTitle?: string | null;
  newSeriesVariant?: string | null;
  newSeriesCoverBlobSha256?: string | null;
  members: SeriesMemberAssignment[];
}

export interface UnlinkWorksFromSeriesInput {
  workUids: string[];
}

export interface SplitWorkUnitsIntoSeriesInput {
  workUid: string;
  unitUids?: string[] | null;
  seriesTitle?: string | null;
  seriesVariant?: string | null;
}

export interface SplitWorkUnitsIntoSeriesResult {
  series: Series;
  createdWorks: WorkDetail[];
  sourceWorkDeleted: boolean;
  movedSessions: number;
  movedEvents: number;
}

export interface SeriesSiblingUnit {
  workUid: string;
  workTitle: string;
  seriesOrder: number | null;
  seriesLabel: string;
  workCoverBlobSha256: string | null;
  unit: Unit;
}

export interface LibrarySnapshotRequest {
  includeArchived?: boolean;
}

export interface LibrarySnapshot {
  works: WorkSummary[];
  tags: Tag[];
  series: SeriesSummary[];
}

export interface WorkDetail {
  work: Work;
  tags: Tag[];
  units: Unit[];
  seriesUnits: SeriesSiblingUnit[];
}

export interface MergeWorksInput {
  sourceWorkUid: string;
  targetWorkUid: string;
}

export interface MergeWorksResult {
  targetWork: WorkDetail;
  mergedSourceWorkUid: string;
  movedUnits: number;
  mergedUnits: number;
  movedSessions: number;
  movedMilestones: number;
  movedEvents: number;
  addedTags: number;
}

export type DatePrecision = "day" | "month" | "year";
export type RangeBucket = "day" | "week" | "month" | "year";
export type RangeGroupBy = "category" | "subcategory" | "tag" | "work";

export interface DashboardFilterRequest {
  category?: MediaCategory | null;
  subcategory?: string | null;
}

export type GsmSyncFrequency = "realtime" | "5m" | "15m" | "manual";

export interface TelemetryConfig {
  dayRolloverHour: number;
  timezoneId: string;
  sessionGapSeconds: number;
  adaptiveTolerance: number;
  maxLookupCreditSeconds: number;
  clampRepetitions: boolean;
  extraPunctuationRegex: string;
  httpApiEnabled: boolean;
  httpApiPort: number;
  httpApiAllowLan: boolean;
  httpApiScope: "automation" | "full" | string;
  epubStripPublisherTags: boolean;
  epubCustomStripPatterns: string[];
  gsmAutoSync: boolean;
  gsmSyncFrequency: GsmSyncFrequency;
  gsmExternalMedia: boolean;
  gsmSyncCovers: boolean;
  gsmImportedCsv: boolean;
}

export interface HttpServerStatus {
  running: boolean;
  bindAddr: string | null;
  scope: string;
  lastError: string | null;
}

export interface TelemetryConfigResponse {
  config: TelemetryConfig;
  httpServerStatus: HttpServerStatus;
}

export interface ManualSessionInput {
  workUid: string;
  unitUid?: string | null;
  category?: MediaCategory | null;
  date: string;
  datePrecision: DatePrecision;
  durationMinutes: number;
  charactersRead: number;
  pagesRead: number;
  cardsMined: number;
  notes: string;
}

export interface SessionSummary {
  uid: string;
  workUid: string;
  workTitle: string;
  workVariant: string;
  unitUid: string | null;
  unitLabel: string | null;
  source: string;
  category: MediaCategory;
  workCategory: MediaCategory;
  subcategory: string;
  anchorDate: string;
  datePrecision: DatePrecision;
  activeReadingSeconds: number;
  lookupSeconds: number;
  mediaDurationSeconds: number;
  charactersRead: number;
  pagesRead: number;
  lookupsCount: number;
  cardsMined: number;
  notes: string;
  isEventBacked: boolean;
  updatedAt: number;
}

export interface TodaySummary {
  logicalDate: string;
  watchingImmersionSeconds: number;
  watchingActiveSeconds: number;
  watchingMediaSeconds: number;
  watchingChars: number;
  watchingStudyRatio: number;
  listeningImmersionSeconds: number;
  listeningActiveSeconds: number;
  listeningMediaSeconds: number;
  listeningChars: number;
  listeningStudyRatio: number;
  readingImmersionSeconds: number;
  readingProseChars: number;
  readingProseActiveSeconds: number;
  readingProseCph: number;
  readingMangaChars: number;
  readingMangaPages: number;
  readingMangaActiveSeconds: number;
  readingMangaPph: number;
  readingMangaCph: number;
  playingImmersionSeconds: number;
  playingVnChars: number;
  playingVnActiveSeconds: number;
  playingVnCph: number;
  playingGameImmersionSeconds: number;
  activeReadingSeconds: number;
  lookupSeconds: number;
  totalImmersionSeconds: number;
  totalCharacters: number;
  totalPages: number;
  lookupsCount: number;
  cardsMined: number;
  sessionsCount: number;
}

export interface StreakSummary {
  currentStreakDays: number;
  longestStreakDays: number;
  activeDaysTotal: number;
}

export interface HeatmapCell {
  logicalDate: string;
  immersionSeconds: number;
  characters: number;
  cardsMined: number;
  lookupsCount: number;
}

export interface HourlyRhythmBin {
  hour: number;
  immersionSeconds: number;
  weightedCph: number;
}

export interface WeekdayRhythmBin {
  weekdayIndex: number;
  label: string;
  immersionSeconds: number;
  characters: number;
  activeDays: number;
}

export interface DashboardSnapshot {
  today: TodaySummary;
  allTimeImmersionSeconds: number;
  allTimeCharacters: number;
  allTimeCardsMined: number;
  streaks: StreakSummary;
  heatmap: HeatmapCell[];
  hourlyRhythm: HourlyRhythmBin[];
  weekdayRhythm: WeekdayRhythmBin[];
  recentSessions: SessionSummary[];
}

export interface DashboardRangeRequest {
  startDate: string;
  endDate: string;
  bucket: RangeBucket;
  groupBy: RangeGroupBy;
  category?: MediaCategory | null;
  subcategory?: string | null;
}

export interface RangeBucketSeriesPoint {
  key: string;
  label: string;
  immersionSeconds: number;
  characters: number;
}

export interface DashboardRangeBucket {
  bucketKey: string;
  label: string;
  totalImmersionSeconds: number;
  totalCharacters: number;
  series: RangeBucketSeriesPoint[];
}

export interface DashboardRangeResponse {
  buckets: DashboardRangeBucket[];
  seriesKeys: string[];
}

export interface UnitTelemetryRow {
  unitUid: string;
  charsRead: number;
  pagesRead: number;
  activeSeconds: number;
  lookupSeconds: number;
  mediaDurationSeconds: number;
  lookupsCount: number;
  cardsMined: number;
  cph: number;
  lookupsPer1kChars: number;
  lookupsPerActiveHour: number;
}

export interface WorkTelemetrySummary {
  workUid: string;
  category: MediaCategory;
  subcategory: string;
  totalCharsRead: number;
  totalPagesRead: number;
  totalActiveSeconds: number;
  totalLookupSeconds: number;
  totalMediaDurationSeconds: number;
  totalLookups: number;
  totalCardsMined: number;
  effectiveSpeedCph: number;
  effectiveSpeedPph: number;
  studyToRuntimeRatio: number;
  effectiveCharacterTarget: number;
  estimatedHoursRemaining: number | null;
  perUnit: UnitTelemetryRow[];
}

export interface LiveStatsSnapshot {
  logicalDate: string;
  activeSessionUid: string | null;
  activeWorkUid: string | null;
  activeWorkTitle: string | null;
  activeUnitUid: string | null;
  activeUnitLabel: string | null;
  activeCategory: MediaCategory | null;
  activeWorkCategory: MediaCategory | null;
  activeSubcategory: string | null;
  activeReadingSeconds: number;
  lookupSeconds: number;
  mediaDurationSeconds: number;
  charactersRead: number;
  pagesRead: number;
  lookupsCount: number;
  cardsMined: number;
  liveCph: number;
  livePph: number;
  todayTotalImmersionSeconds: number;
  todayTotalCharacters: number;
  todayCardsMined: number;
  todayLookupsCount: number;
  updatedAtMs: number;
}

export interface AppServices {
  getLibrarySnapshot(req?: LibrarySnapshotRequest): Promise<LibrarySnapshot>;
  getLibraryPreferences(): Promise<LibraryUiPreferences>;
  saveLibraryPreferences(prefs: LibraryUiPreferences): Promise<LibraryUiPreferences>;
  getWorkDetail(workUid: string): Promise<WorkDetail>;
  createWork(input: CreateWorkInput): Promise<WorkDetail>;
  updateWork(input: UpdateWorkInput): Promise<WorkDetail>;
  applyMetadataImport(input: ApplyMetadataImportInput): Promise<WorkDetail>;
  deleteWork(
    workUid: string,
    options?: { localOnly?: boolean },
  ): Promise<void>;
  mergeWorks(input: MergeWorksInput): Promise<MergeWorksResult>;
  listSeries(): Promise<SeriesSummary[]>;
  getSeries(seriesUid: string): Promise<Series>;
  createSeries(input: CreateSeriesInput): Promise<Series>;
  updateSeries(input: UpdateSeriesInput): Promise<Series>;
  deleteSeries(seriesUid: string): Promise<void>;
  assignWorksToSeries(input: AssignWorksToSeriesInput): Promise<Series>;
  unlinkWorksFromSeries(input: UnlinkWorksFromSeriesInput): Promise<number>;
  splitWorkUnitsIntoSeries(
    input: SplitWorkUnitsIntoSeriesInput,
  ): Promise<SplitWorkUnitsIntoSeriesResult>;
  upsertUnit(input: UpsertUnitInput): Promise<Unit>;
  deleteUnit(
    unitUid: string,
    options?: { localOnly?: boolean },
  ): Promise<void>;
  listTags(): Promise<Tag[]>;
  createTag(input: CreateTagInput): Promise<Tag>;
  deleteTag(tagUid: string): Promise<void>;
  setWorkTags(workUid: string, tagUids: string[]): Promise<void>;
  getDashboardSnapshot(filter?: DashboardFilterRequest): Promise<DashboardSnapshot>;
  getDashboardRange(req: DashboardRangeRequest): Promise<DashboardRangeResponse>;
  getWorkTelemetry(workUid: string): Promise<WorkTelemetrySummary>;
  listWorkSessions(workUid: string, limit?: number): Promise<SessionSummary[]>;
  getLiveStats(): Promise<LiveStatsSnapshot>;
  subscribeLiveStats(cb: (snap: LiveStatsSnapshot) => void): Promise<() => void>;
  logManualSession(input: ManualSessionInput): Promise<SessionSummary>;
  deleteSession(sessionUid: string): Promise<void>;
  getTelemetryConfig(): Promise<TelemetryConfigResponse>;
  updateTelemetryConfig(input: TelemetryConfig): Promise<TelemetryConfigResponse>;
  getPortableUiPrefs(): Promise<Record<string, unknown>>;
  savePortableUiPrefs(
    prefs: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  subscribeDataChanged(cb: () => void): Promise<() => void>;
  fetchExternalText(
    url: string,
    method: "GET" | "POST",
    body?: string,
    headers?: Record<string, string>,
  ): Promise<string>;
  downloadAndStoreCover(
    url: string,
    headers?: Record<string, string>,
  ): Promise<string>;
  uploadCoverBytes(bytes: Uint8Array): Promise<string>;
  previewCover(
    url: string,
    headers?: Record<string, string>,
  ): Promise<string>;
  loadCoverUrl(sha256: string): Promise<string | null>;
  setWindowTitle(viewLabel?: string): Promise<void>;
  isWindowFullscreen(): Promise<boolean>;
  setWindowFullscreen(fullscreen: boolean): Promise<boolean>;

  // Milestone 4 — NLP, Lookups, Anki & Goals
  getLinguisticsSnapshot(req?: LinguisticsQueryRequest): Promise<LinguisticsSnapshot>;
  getKanjiDetail(character: string, workUid?: string | null): Promise<KanjiDetailResponse>;
  runNlpBackfill(): Promise<NlpBackfillResult>;
  getAnkiConfig(): Promise<AnkiSyncConfig>;
  updateAnkiConfig(input: AnkiSyncConfig): Promise<AnkiSyncConfig>;
  syncAnkiMirror(): Promise<AnkiSyncResult>;
  inspectAnkiConnect(input?: AnkiConnectInspectInput): Promise<AnkiConnectInspectResult>;
  listGoals(): Promise<GoalWithProgress[]>;
  createGoal(input: GoalInput): Promise<GoalWithProgress[]>;
  updateGoal(uid: string, input: GoalInput): Promise<GoalWithProgress[]>;
  deleteGoal(uid: string): Promise<void>;
  getSystemThemePalette(): Promise<SystemThemePalette>;

  // Full-Sentence Corpus, Comprehension & GameSentenceMiner Import
  searchSentences(req?: SentenceSearchRequest): Promise<SentenceSearchResponse>;
  getSentenceContext(
    uid: string,
    radius?: number,
    familiarityMinOccurrences?: number | null,
  ): Promise<SentenceContextResponse>;
  getComprehensionSummary(
    req?: ComprehensionQueryRequest,
  ): Promise<ComprehensionSummary>;
  previewSentenceCleanup(
    req: SentenceCleanupPreviewRequest,
  ): Promise<SentenceCleanupPreviewResponse>;
  bulkModifySentences(
    req: BulkSentenceActionRequest,
  ): Promise<BulkSentenceActionResult>;
  exportSentences(req: SentenceExportRequest): Promise<SentenceExportResponse>;
  previewGsmImport(input: {
    dbPath?: string | null;
    dbBase64?: string | null;
  }): Promise<GsmImportPreview>;
  applyGsmImport(req: GsmImportApplyRequest): Promise<GsmImportResult>;
  exportFullBackup(): Promise<FullBackupExportResponse>;
  importFullBackup(zipBase64: string): Promise<FullBackupRestoreResult>;
  scanDataDuplicates(): Promise<DeduplicateScanResult>;
  applyDataDeduplication(
    options?: DeduplicateOptions,
  ): Promise<DeduplicateApplyResult>;
  exportMediaCsv(): Promise<CsvExportResponse>;
  analyzeMediaCsv(csvContent: string): Promise<MediaCsvAnalysis>;
  applyMediaCsv(req: MediaCsvApplyRequest): Promise<MediaCsvApplyResult>;
  analyzeActivityCsv(csvContent: string): Promise<ActivityCsvAnalysis>;
  applyActivityCsv(req: ActivityCsvApplyRequest): Promise<ActivityCsvApplyResult>;
  getSyncStatus(): Promise<SyncStatus>;
  updateSyncConfig(config: SyncConfigUpdate): Promise<SyncStatus>;
  testSyncConnection(config?: SyncConfigUpdate | null): Promise<SyncConnectionTestResult>;
  runSync(): Promise<SyncRunResult>;
  replaceLocalFromRemote(): Promise<SyncRunResult>;
  forcePublishLocal(): Promise<SyncRunResult>;
  updateGoogleDriveOAuthConfig(
    config: GoogleDriveOAuthConfigUpdate,
  ): Promise<SyncStatus>;
  startGoogleDriveAuth(): Promise<GoogleDriveAuthStartResult>;
  cancelGoogleDriveAuth(): Promise<SyncStatus>;
  disconnectGoogleDrive(): Promise<SyncStatus>;
  downloadSyncedUnitMedia(unitUid: string): Promise<DownloadSyncedMediaResult>;
  subscribeMediaDownloadProgress(
    cb: (progress: SyncTransferProgress) => void,
  ): Promise<() => void>;

  // Milestone 6 — Media Asset Binding, Hoshi Progress & Reader Telemetry
  inspectUnitMediaAsset(unitUid: string): Promise<MediaAssetInfo>;
  bindUnitLocalMedia(unitUid: string, localPath: string): Promise<MediaAssetInfo>;
  bindUnitStreamMedia(unitUid: string, streamUrl: string): Promise<MediaAssetInfo>;
  uploadUnitMediaFile(
    unitUid: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<MediaAssetInfo>;
  unbindUnitMedia(unitUid: string): Promise<Unit>;
  relinkWorkMediaFolder(
    workUid: string,
    folderPath: string,
  ): Promise<RelinkWorkAssetsResult>;
  saveUnitReaderProgress(input: SaveUnitReaderProgressInput): Promise<Unit>;
  listContinueImmersion(limit?: number): Promise<ContinueImmersionEntry[]>;
  getReadingBookshelf(): Promise<BookshelfWork[]>;
  resolveUnitMediaStreamUrl(
    unitUid: string,
    mediaAssetUri: string | null,
  ): string | null;
  subscribeFileDrop(onDrop: DesktopFileDropHandler): Promise<() => void>;
  ingestReadingEvents(events: ReadingEventInput[]): Promise<LiveStatsSnapshot>;
  ingestHeartbeat(heartbeat: HeartbeatEventInput): Promise<LiveStatsSnapshot>;
  ingestBreakEvent(event: BreakEventInput): Promise<LiveStatsSnapshot>;
  ingestLookupEvent(event: LookupEventInput): Promise<LiveStatsSnapshot>;
  ingestMiningEvent(event: MiningEventInput): Promise<LiveStatsSnapshot>;
  openUnitEpub(unitUid: string): Promise<EpubBookManifest>;
  loadUnitEpubChapter(unitUid: string, chapterIndex: number): Promise<EpubChapterContent>;
  searchUnitEpub(unitUid: string, query: string, limit?: number): Promise<EpubSearchMatch[]>;
  getUnitEpubResourceUrl(unitUid: string, epubPath: string): string;
  inspectUploadedEpubFile(file: File): Promise<EpubImportPreview>;
  inspectLocalEpubPath(localPath: string): Promise<EpubImportPreview>;
  importUploadedEpubFile(
    file: File,
    target?: ImportEpubTargetInput,
  ): Promise<ImportedEpubResult>;
  importLocalEpubPath(
    localPath: string,
    target?: ImportEpubTargetInput,
  ): Promise<ImportedEpubResult>;
  openUnitManga(unitUid: string): Promise<MangaVolumeManifest>;
  getUnitMangaPageUrl(unitUid: string, pageIndex: number): string;
  searchUnitManga(
    unitUid: string,
    query: string,
    limit?: number,
  ): Promise<MangaSearchMatch[]>;
  attachUnitUploadedMokuro(
    unitUid: string,
    file: File,
  ): Promise<MangaVolumeManifest>;
  attachUnitLocalMokuro(
    unitUid: string,
    localPath: string,
  ): Promise<MangaVolumeManifest>;
  detachUnitMokuro(unitUid: string): Promise<MangaVolumeManifest>;
  inspectUploadedMangaFile(file: File): Promise<MangaImportPreview>;
  inspectLocalMangaPath(localPath: string): Promise<MangaImportPreview>;
  importUploadedMangaFile(
    file: File,
    target?: ImportMangaTargetInput,
  ): Promise<ImportedMangaResult>;
  importLocalMangaPath(
    localPath: string,
    target?: ImportMangaTargetInput,
  ): Promise<ImportedMangaResult>;
  fetchMokuroCatalog(baseUrl?: string): Promise<MokuroCatalogIndex>;
  fetchMokuroSeriesDetail(
    seriesTitle: string,
    baseUrl?: string,
  ): Promise<MokuroCatalogSeriesDetail>;
  resolveMokuroCatalogUrl(
    url: string,
    baseUrl?: string,
  ): Promise<MokuroCatalogUrlResolution>;
  importMokuroCatalogVolume(
    input: ImportMokuroCatalogVolumeInput,
  ): Promise<ImportedMangaResult>;
  getDictionaryConfig(): Promise<DictionaryConfig>;
  updateDictionaryConfig(config: DictionaryConfig): Promise<DictionaryConfig>;
  testDictionaryConnection(endpoint?: string): Promise<DictionaryStatus>;
  lookupDictionaryTerms(
    req: DictionaryLookupRequest,
  ): Promise<DictionaryLookupResponse>;
  mineDictionaryEntry(
    input: DictionaryMineInput,
  ): Promise<DictionaryMineResult>;
  listWatchShelf(): Promise<WatchShelfWork[]>;
  getUnitSubtitles(unitUid: string): Promise<VideoSubtitleTrack>;
  attachUnitSubtitleBytes(
    unitUid: string,
    fileName: string,
    bytes: number[],
  ): Promise<VideoSubtitleTrack>;
  loadUnitSecondarySubtitles(unitUid: string): Promise<VideoSubtitleTrack | null>;
  attachUnitSecondarySubtitle(
    unitUid: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<VideoSubtitleTrack>;
  clearUnitSecondarySubtitles(unitUid: string): Promise<{ ok: boolean }>;
  importLocalVideo(req: LocalVideoImportRequest): Promise<YoutubeImportResult>;
  openExternalUrl(url: string): Promise<void>;
  pickLocalFolder(title?: string): Promise<string | null>;
  pickLocalFile(options?: PickLocalFileOptions): Promise<string | null>;
  scanLocalVideoFolder(
    input: ScanLocalVideoFolderInput,
  ): Promise<ScannedVideoFolderResult>;
  importScannedVideoShows(
    input: ImportScannedVideoShowsInput,
  ): Promise<ImportScannedVideoShowsResult>;
  checkYtdlpStatus(): Promise<YtdlpStatus>;
  getYtdlpCookieConfig(): Promise<YtdlpCookieConfig>;
  updateYtdlpCookieConfig(config: YtdlpCookieConfig): Promise<YtdlpCookieConfig>;
  inspectYoutubeUrl(url: string): Promise<YoutubeInspectResult>;
  importYoutubeVideo(req: YoutubeImportRequest): Promise<YoutubeImportResult>;
  resolveUnitVideoStream(
    unitUid: string,
    quality?: ConnectVideoQuality,
    startSeconds?: number,
    maxHeight?: number | null,
    forceRefresh?: boolean,
  ): Promise<ResolvedVideoStream>;
  initYoutubeChat(urlOrId: string): Promise<YoutubeChatSession>;
  pollYoutubeChat(input: PollYoutubeChatInput): Promise<PollYoutubeChatResult>;
  /** Runtime adapter discriminator (`"desktop"` Tauri IPC, `"web"` HTTP API, `"mock"` in-memory). */
  kind: "desktop" | "web" | "mock";
  /** Torrent downloads are desktop-only; the web adapter reports `torrentsSupported = false`. */
  torrentsSupported: boolean;
  searchNyaa(input: NyaaSearchInput): Promise<NyaaSearchResult[]>;
  inspectTorrent(input: InspectTorrentInput): Promise<TorrentInspectResult>;
  importTorrent(input: ImportTorrentInput): Promise<ImportTorrentResult>;
  listTorrents(): Promise<TorrentJobSnapshot[]>;
  pauseTorrent(infoHash: string): Promise<void>;
  resumeTorrent(infoHash: string): Promise<void>;
  removeTorrent(infoHash: string, deleteFiles: boolean): Promise<void>;
  getTorrentSettings(): Promise<TorrentSettings>;
  updateTorrentSettings(settings: TorrentSettings): Promise<TorrentSettings>;
  subscribeTorrents(cb: (jobs: TorrentJobSnapshot[]) => void): Promise<() => void>;
  // Single-window native libmpv GPU underlay (desktop; HTML5 fallback on Web)
  getVideoBackendCapabilities(): Promise<VideoBackendCapabilities>;
  nativeVideoMount(rect: NativeSurfaceRect): Promise<NativeVideoState>;
  nativeVideoSetRect(rect: NativeSurfaceRect): Promise<void>;
  nativeVideoLoad(
    unitUid: string,
    maxHeight?: number | null,
    forceRefresh?: boolean,
  ): Promise<NativeVideoLoadResult>;
  nativeVideoCommand(command: NativeVideoCommand): Promise<NativeVideoState>;
  nativeVideoUnmount(): Promise<void>;
  subscribeNativeVideoState(
    cb: (state: NativeVideoState) => void,
  ): Promise<() => void>;
  extractEmbeddedUnitSubtitle(
    unitUid: string,
    trackIndex: number,
  ): Promise<VideoSubtitleTrack>;
  captureNativeVideoFrame(maxWidth?: number): Promise<string>;
  // Watch player subtitle intelligence, cue media slicing & Update Last Card
  annotateSubtitleCues(
    req: AnnotateSubtitleCuesRequest,
  ): Promise<AnnotateSubtitleCuesResponse>;
  getWatchMiningSettings(): Promise<WatchMiningSettings>;
  updateWatchMiningSettings(
    settings: WatchMiningSettings,
  ): Promise<WatchMiningSettings>;
  extractCueAudio(req: {
    unitUid: string;
    startSeconds: number;
    endSeconds: number;
    audioStreamIndex?: number;
    format?: CueAudioFormat;
  }): Promise<ExtractedCueMedia>;
  captureCueAvif(req: {
    unitUid: string;
    startSeconds: number;
    endSeconds: number;
  }): Promise<ExtractedCueMedia>;
  updateLastAnkiCard(
    input: UpdateLastAnkiCardInput,
  ): Promise<UpdateLastAnkiCardResult>;
  browseAnkiNote(noteId: number): Promise<void>;
  // Embedded Hachidori (hoshidicts Wasm) runtime lifecycle
  getEmbeddedHachidoriStatus(): Promise<EmbeddedHachidoriStatus>;
  installEmbeddedHachidori(): Promise<EmbeddedHachidoriStatus>;
  importEmbeddedHachidoriZip(
    fileName: string,
    bytes: number[],
  ): Promise<EmbeddedHachidoriStatus>;
  uninstallEmbeddedHachidori(): Promise<EmbeddedHachidoriStatus>;
  // Hoshi-Reader-Android EPUB progress adapters (Drive, Local/Syncthing, .hoshi/.zip)
  getHoshiAndroidConfig(): Promise<HoshiAndroidConfig>;
  updateHoshiAndroidConfig(
    update: HoshiAndroidConfigUpdate,
  ): Promise<HoshiAndroidConfig>;
  previewHoshiAndroidSync(
    request?: HoshiAndroidRunRequest,
  ): Promise<HoshiAndroidSyncReport>;
  runHoshiAndroidSync(
    request?: HoshiAndroidRunRequest,
  ): Promise<HoshiAndroidSyncReport>;
  importHoshiAndroidArchive(
    input: ImportHoshiArchiveInput,
  ): Promise<HoshiAndroidSyncReport>;
  exportHoshiAndroidArchive(
    input?: ExportHoshiArchiveInput,
  ): Promise<ExportHoshiArchiveResult>;

  // Webnovel EPUB importer (Hameln & Shousetsuka ni Narou)
  inspectWebnovelUrl(url: string): Promise<WebnovelInspectResult>;
  downloadWebnovel(
    request: WebnovelDownloadRequest,
  ): Promise<WebnovelDownloadResult>;
  checkWebnovelUpdates(workUid: string): Promise<WebnovelCheckUpdateResult>;
  updateWebnovel(
    request: WebnovelUpdateRequest,
  ): Promise<WebnovelDownloadResult>;
  cancelWebnovelJob(jobId: string): Promise<boolean>;
  subscribeWebnovelProgress(
    cb: (event: WebnovelProgressEvent) => void,
  ): Promise<() => void>;

  // Self-Hosted Media Servers (Jellyfin & Plex)
  listMediaServers(): Promise<MediaServerSummary[]>;
  saveMediaServer(input: SaveMediaServerInput): Promise<MediaServerSummary>;
  deleteMediaServer(serverUid: string): Promise<void>;
  testMediaServer(serverUid: string): Promise<MediaServerTestResult>;
  signInJellyfinServer(
    input: JellyfinSignInInput,
  ): Promise<MediaServerSummary>;
  listJellyfinUsers(
    input: ListJellyfinUsersInput,
  ): Promise<JellyfinUserOption[]>;
  startPlexPinAuth(): Promise<PlexPinStartResult>;
  pollPlexPinAuth(pinId: number): Promise<PlexPinPollResult>;
  completePlexPinServer(
    input: CompletePlexPinServerInput,
  ): Promise<MediaServerSummary>;
  listMediaServerLibraries(serverUid: string): Promise<MediaServerLibrary[]>;
  listMediaServerSeries(
    serverUid: string,
    libraryId: string,
    searchQuery?: string | null,
  ): Promise<MediaServerSeries[]>;
  getMediaServerSeriesDetail(
    serverUid: string,
    seriesId: string,
  ): Promise<MediaServerSeriesDetail>;
  getMediaServerPosterUrl(serverUid: string, itemId: string): Promise<string>;
  importMediaServerSeries(
    input: ImportMediaServerSeriesInput,
  ): Promise<ImportMediaServerSeriesResult>;
  refreshMediaServerWork(
    workUid: string,
  ): Promise<RefreshMediaServerWorkResult>;
  prepareMediaServerPlayback(
    unitUid: string,
  ): Promise<MediaServerPlaybackContext>;
  fetchMediaServerSubtitle(
    input: FetchMediaServerSubtitleInput,
  ): Promise<VideoSubtitleTrack>;
  reportMediaServerProgress(
    input: ReportMediaServerProgressInput,
  ): Promise<void>;
  getJimakuConfig(): Promise<JimakuConfigSummary>;
  saveJimakuConfig(input: SaveJimakuConfigInput): Promise<JimakuConfigSummary>;
  testJimakuConnection(
    input?: TestJimakuConnectionInput,
  ): Promise<JimakuTestResult>;
  searchJimakuEntries(input: JimakuSearchInput): Promise<JimakuEntry[]>;
  listJimakuEntryFiles(
    entryId: number,
    episode?: number | null,
    nameFilter?: string | null,
  ): Promise<JimakuFile[]>;
  inspectJimakuArchive(
    input: JimakuInspectArchiveInput,
  ): Promise<JimakuArchivePreview>;
  downloadJimakuSubtitle(
    input: JimakuDownloadSubtitleInput,
  ): Promise<VideoSubtitleTrack>;
  getMpvPluginsOverview(): Promise<MpvPluginsOverview>;
  updateMpvPluginsConfig(
    input: UpdateMpvPluginsConfigInput,
  ): Promise<MpvPluginsOverview>;
  installMpvPlugin(pluginId: string): Promise<MpvPluginsOverview>;
  setMpvPluginEnabled(
    pluginId: string,
    enabled: boolean,
  ): Promise<MpvPluginsOverview>;
  uninstallMpvPlugin(pluginId: string): Promise<MpvPluginsOverview>;
  getMpvScriptOpt(name: string): Promise<MpvScriptOptFile>;
  saveMpvScriptOpt(input: SaveMpvScriptOptInput): Promise<MpvScriptOptFile>;

  // Kyaru Connect (Direct Device-to-Device Sync, Streaming & Dictionary Bridge)
  getConnectStatus(): Promise<ConnectStatus>;
  updateConnectConfig(input: ConnectConfigUpdate): Promise<ConnectStatus>;
  createConnectPairingTicket(): Promise<PairingTicketInfo>;
  respondConnectPairingRequest(
    input: ConnectApprovePairingInput,
  ): Promise<PendingPairingRequest>;
  revokeConnectClient(deviceId: string): Promise<ConnectStatus>;
  regenerateConnectHostCert(): Promise<ConnectStatus>;
  discoverConnectLanHosts(): Promise<DiscoveredLanHost[]>;
  pairConnectWithUri(input: ConnectPairingUriInput): Promise<PairedHostSummary>;
  requestConnectPairing(
    input: ConnectPairRequestInput,
  ): Promise<ConnectPairRequestResult>;
  pollConnectPairing(
    hostUrl: string,
    requestId: string,
  ): Promise<ConnectPairRequestResult>;
  completeConnectPinPairing(
    input: ConnectCompletePinInput,
  ): Promise<PairedHostSummary>;
  switchConnectHost(hostId: string | null): Promise<ConnectStatus>;
  removeConnectHost(hostId: string): Promise<ConnectStatus>;
  runConnectSyncNow(reason?: string): Promise<SyncRunResult>;
  refreshConnectWatchShelf(): Promise<WatchShelfWork[]>;
  downloadConnectVideo(unitUid: string): Promise<DownloadConnectVideoResult>;
  lookupConnectHostDictionary(
    text: string,
    scanLength?: number,
  ): Promise<DictionaryLookupResponse>;
  respondConnectDictionaryLookup(
    input: ConnectDictLookupResponseInput,
  ): Promise<{ ok: boolean }>;
  subscribeConnectPairingRequests?(
    cb: (req: PendingPairingRequest) => void,
  ): () => void;
  subscribeConnectStatus?(cb: (status: ConnectStatus) => void): () => void;
  subscribeConnectDictLookupRequests?(
    cb: (req: ConnectDictLookupRequestEvent) => void,
  ): () => void;

  // Play — Game Hooking, Built-In & Layered Engine Manager & Workbench (M9a)
  listPlayShelf(): Promise<PlayShelfGame[]>;
  savePlayGameProfile(input: SaveGameProfileInput): Promise<GameLaunchProfile>;
  deletePlayGameProfile(workUid: string): Promise<void>;
  getPlayEnginesOverview(): Promise<HookEnginesOverview>;
  installPlayEngine(packageId: EnginePackageId): Promise<EnginePackageStatus>;
  uninstallPlayEngine(packageId: EnginePackageId): Promise<EnginePackageStatus>;
  cancelPlayEngineInstall(): Promise<boolean>;
  listRunningGameProcesses(): Promise<RunningGameProcess[]>;
  searchPlayAgentScripts(
    query?: string,
    processHint?: string,
    limit?: number,
  ): Promise<AgentScriptEntry[]>;
  getPlaySessionSnapshot(): Promise<PlaySessionSnapshot>;
  startPlayHookSession(input: StartPlayHookInput): Promise<PlaySessionSnapshot>;
  stopPlayHookSession(): Promise<PlaySessionSnapshot>;
  selectPlayHookThread(threadKey: string): Promise<PlaySessionSnapshot>;
  insertPlayManualHcode(code: string): Promise<void>;
  ingestPlayHookText(
    text: string,
    threadKey?: string,
  ): Promise<PlayLineEvent | null>;
  listPlayCaptureSources(): Promise<CaptureSourceInfo[]>;
  getPlayCaptureStatus(): Promise<CaptureStatusOverview>;
  requestPlayCapturePermission(): Promise<CaptureStatusOverview>;
  capturePlaySourceFrame(
    request: CaptureRequest,
  ): Promise<CapturePreviewSnapshot>;
  getPlayCapturePreviewMeta(): Promise<CapturePreviewSnapshot | null>;
  getPlayCapturePreviewUrl(cacheBust?: number): string;
  getPlayCaptureThumbnailUrl(sourceId: string, cacheBust?: number): string;
  probePlayHookTargets(
    sourceIds: string[],
  ): Promise<Record<string, HookTargetInfo>>;
  listPlayHookProcesses(
    sourceId?: string | null,
  ): Promise<HookProcessesResponse>;
  setPlayCustomHookProcess(
    windowApp: string,
    targetProgram?: string | null,
  ): Promise<void>;
  startPlayHookFromSource(
    sourceId: string,
    workUid?: string | null,
    engineOverride?: HookEngineKind | null,
  ): Promise<PlaySessionSnapshot>;
  selectPlayHookThreadOptional(
    threadKey?: string | null,
  ): Promise<PlaySessionSnapshot>;
  getPlayTextReplacements(): Promise<TextReplacementRule[]>;
  savePlayTextReplacements(
    rules: TextReplacementRule[],
  ): Promise<TextReplacementRule[]>;
  getPlayTexthookerSettings(): Promise<TexthookerSettingsSnapshot>;
  savePlayTexthookerSettings(
    settings: TexthookerSettingsSnapshot,
  ): Promise<TexthookerSettingsSnapshot>;
  autoPickPlayHookThread(lines: OcrLine[]): Promise<ThreadPickResult | null>;
  ingestPlayOcrObservation(lines: OcrLine[]): Promise<PlayLineEvent | null>;
  getPlayOcrOverview(): Promise<OcrOverviewSnapshot>;
  listPlayOcrModels(): Promise<OcrModelStatus[]>;
  getPlayOcrModelStatus(engine: OcrModelEngineId): Promise<OcrModelStatus>;
  startPlayOcrModelDownload(engine: OcrModelEngineId): Promise<OcrModelStatus>;
  pausePlayOcrModelDownload(engine: OcrModelEngineId): Promise<OcrModelStatus>;
  cancelPlayOcrModelDownload(engine: OcrModelEngineId): Promise<OcrModelStatus>;
  deletePlayOcrModel(engine: OcrModelEngineId): Promise<OcrModelStatus>;
  savePlayOcrSettings(settings: OcrSettings): Promise<OcrOverviewSnapshot>;
  setPlaySourceCrop(
    sourceKey: string,
    crop: NormalizedRect | null,
  ): Promise<OcrOverviewSnapshot>;
  scanPlayOcr(sourceId: string, force?: boolean): Promise<OcrScanResult>;
  setPlayAutoOcr(
    enabled: boolean,
    sourceId?: string | null,
  ): Promise<OcrAutoStatus>;
  getPlayOverlayState(): Promise<OverlayStateSnapshot>;
  updatePlayOverlayConfig(
    patch: UpdateOverlayConfigInput,
  ): Promise<OverlayStateSnapshot>;
  togglePlayOverlay(visible?: boolean): Promise<OverlayStateSnapshot>;
  alignPlayOverlayOcr(lines: OcrLine[]): Promise<OverlayStateSnapshot>;
  setPlayOverlayHitRegions(
    rects: OverlayPixelRect[],
    allowClickThrough: boolean,
  ): Promise<void>;
  listPlayLineSnapshots(limit?: number): Promise<LineSnapshotEntry[]>;
  minePlayLine(input: MinePlayLineInput): Promise<MinePlayLineResult>;
  setPlayLookupPause(paused: boolean): Promise<OverlayStateSnapshot>;
  getPlayPauseStatus(): Promise<PauseStatusSnapshot>;
  setPlayPauseReason(
    reason: PauseReason,
    active: boolean,
  ): Promise<OverlayStateSnapshot>;
  togglePlayPause(reason?: PauseReason): Promise<OverlayStateSnapshot>;
  resumePausedGame(): Promise<OverlayStateSnapshot>;
  setPlayAutoOcrHoverPaused?(paused: boolean): Promise<void>;
  getPlayOverlayVocabMarks(
    workUid?: string | null,
  ): Promise<OverlayVocabMark[]>;
  openPlayTexthookerSettings?(appKey?: string | null): Promise<void>;
  getPlayGamepadStatus?(): Promise<PlayGamepadStatus>;
  showKyaruMainWindow?(): Promise<void>;
  listRemotePlayCatalog(): Promise<RemotePlayCatalogItem[]>;
  getRemotePlayStatus(): Promise<RemotePlaySessionState>;
  startRemotePlaySession(
    input: StartRemotePlayInput,
  ): Promise<RemotePlaySessionState>;
  stopRemotePlaySession(): Promise<RemotePlaySessionState>;
  sendRemotePlayInput(
    event: RemotePlayInputEvent,
  ): Promise<RemotePlaySessionState>;
  fallbackRemotePlayToTlsWs(reason: string): Promise<RemotePlaySessionState>;
  subscribePlaySession?(cb: (snap: PlaySessionSnapshot) => void): () => void;
  subscribePlayLines?(cb: (line: PlayLineEvent) => void): () => void;
  subscribePlayOverlay?(cb: (snap: OverlayStateSnapshot) => void): () => void;
  subscribePlayOpenTexthookerSettings?(
    cb: (appKey: string | null) => void,
  ): () => void;
  subscribePlayOverlayPointer?(
    cb: (ev: OverlayPointerEvent) => void,
  ): () => void;
  subscribePlayGamepad?(cb: (ev: PlayGamepadEvent) => void): () => void;
  subscribePlayEngineProgress?(
    cb: (ev: EngineDownloadProgressEvent) => void,
  ): () => void;
  subscribePlayOcrModelProgress?(
    cb: (status: OcrModelStatus) => void,
  ): () => void;
  subscribePlayLaunchLogs?(
    cb: (ev: GameLaunchLogEvent) => void,
  ): () => void;
  subscribePlayRuntimeTasks?(
    cb: (ev: RuntimeTaskEvent) => void,
  ): () => void;
  getDesktopQolSettings?(): Promise<DesktopQolSettings>;
  saveDesktopQolSettings?(
    settings: DesktopQolSettings,
  ): Promise<DesktopQolSettings>;
  setDiscordActivity?(activity: DiscordActivityPayload | null): Promise<void>;
  previewPlayLaunchCommand?(workUid: string): Promise<LaunchCommandPreview>;
  launchPlayGame?(
    workUid: string,
    autoHook?: boolean,
  ): Promise<LaunchGameResult>;
  stopPlayLaunchedGame?(workUid: string): Promise<boolean>;
  listPlayRunningGames?(): Promise<string[]>;
  getPlayLaunchLogs?(workUid: string): Promise<LaunchLogEntry[]>;
  clearPlayLaunchLogs?(workUid: string): Promise<void>;
  listPlayEnvPresets?(): Promise<EnvPreset[]>;
  savePlayCustomEnvPreset?(
    key: string,
    value: string,
    description: string,
    scope: EnvPresetScope,
  ): Promise<EnvPreset[]>;
  deletePlayCustomEnvPreset?(key: string): Promise<EnvPreset[]>;
  getPlaySystemDependencies?(): Promise<SystemDependencyStatus>;
  getPlayRuntimeSettings?(): Promise<RuntimeSettings>;
  getPlayResolvedRuntimePaths?(): Promise<ResolvedRuntimePaths>;
  savePlayRuntimeSettings?(
    settings: RuntimeSettings,
  ): Promise<ResolvedRuntimePaths>;
  listPlayInstalledRunners?(): Promise<InstalledRunner[]>;
  fetchPlayRunnerReleases?(source: RunnerSource): Promise<RunnerRelease[]>;
  downloadPlayRunner?(req: DownloadRunnerRequest): Promise<string>;
  deletePlayRunner?(runnerPath: string): Promise<void>;
  cancelPlayRuntimeTask?(taskId: string): Promise<boolean>;
  getPlayCodecCatalog?(): Promise<CodecInfo[]>;
  getPlayWinetrickPresets?(): Promise<WinetrickPreset[]>;
  listPlayPrefixes?(): Promise<PrefixView[]>;
  createPlayPrefix?(req: CreatePrefixRequest): Promise<PrefixRecord>;
  editPlayPrefix?(req: EditPrefixRequest): Promise<PrefixRecord>;
  renamePlayPrefix?(oldName: string, newName: string): Promise<PrefixRecord>;
  deletePlayPrefix?(name: string, deleteFiles: boolean): Promise<void>;
  runPlayPrefixUtility?(
    prefixName: string,
    utility: PrefixUtility,
  ): Promise<void>;
  openPlayPrefixTerminal?(prefixName: string): Promise<void>;
  getPlayEmulatorsSettings?(): Promise<EmulatorsSettings>;
  savePlayEmulatorsSettings?(
    settings: EmulatorsSettings,
  ): Promise<EmulatorsSettings>;
  getPlayPc98BiosStatus?(systemPath?: string | null): Promise<Pc98BiosStatus>;
  detectPlayGameRegistryKeys?(
    workUid: string,
    prefixName?: string | null,
  ): Promise<DetectedRegistryKey[]>;
  migratePlayGamePrefix?(
    req: PrefixMigrationRequest,
  ): Promise<PrefixMigrationResult>;
  exportPlayGameConfig?(
    workUid: string,
    destPath: string,
    format: ExportFormat,
    includePrefix: boolean,
  ): Promise<ExportSummary>;
  inspectPlayConfigFile?(filePath: string): Promise<ConfigImportPreview>;
  importPlayGameConfig?(
    req: ImportGameConfigRequest,
  ): Promise<GameLaunchProfile>;
  getPlayGameSavedataConfig?(workUid: string): Promise<GameSavedataConfig>;
  savePlayGameSavedataConfig?(
    workUid: string,
    config: GameSavedataConfig,
  ): Promise<GameSavedataConfig>;
  autoDetectPlayGameSavedata?(
    workUid: string,
  ): Promise<DetectedSavedataCandidate[]>;
  syncPlayGameSavedata?(
    workUid: string,
    resolution?: ConflictResolution,
  ): Promise<SavedataSyncResult>;
  resetPlayGameSyncManifest?(workUid: string): Promise<void>;
}

export type MediaAssetKind = "epub" | "manga" | "video" | "audio";

export type MediaAssetSourceKind =
  | "none"
  | "managed"
  | "local_path"
  | "remote_stream";

export type HoshiHighlightColor =
  | "yellow"
  | "green"
  | "blue"
  | "pink"
  | "purple";

export interface HoshiEpubBookmark {
  chapterIndex: number;
  progress: number;
  characterCount: number;
}

export interface HoshiHighlight {
  id: string;
  character: number;
  offset: number;
  text: string;
  textFurigana?: string | null;
  note?: string | null;
  color: HoshiHighlightColor;
  createdAt: number;
}

export interface HoshiSasayakiProgress {
  lastPosition: number;
  delay: number;
  rate: number;
  volume: number;
  audioPath?: string | null;
}

export interface HoshiEpubProgress {
  bookmark?: HoshiEpubBookmark | null;
  highlights: HoshiHighlight[];
  sasayaki?: HoshiSasayakiProgress | null;
  bookId?: string | null;
  fontSize?: number | null;
  layoutMode?: "vertical" | "horizontal" | string | null;
  flowMode?: "paginated" | "continuous" | null;
  lineHeight?: number | null;
  furiganaMode?: "visible" | "dimmed" | "hover" | "hidden" | string | null;
  readerTheme?:
    | "kyaru-light"
    | "kyaru-dark"
    | "auto"
    | "paper"
    | "sepia"
    | "night"
    | "oled"
    | string
    | null;
  fontFamily?: "mincho" | "gothic" | "system" | null;
  horizontalPadding?: number | null;
}

export interface EpubTocEntry {
  label: string;
  href: string;
  chapterIndex?: number | null;
  charOffset?: number | null;
  children: EpubTocEntry[];
}

export interface EpubSpineChapter {
  index: number;
  href: string;
  id: string;
  mediaType: string;
  title?: string | null;
  charCount: number;
  cumulativeCharStart: number;
  cumulativeCharEnd: number;
}

export interface EpubBookManifest {
  unitUid: string;
  bookId: string;
  title: string;
  rawTitle: string;
  strippedTags: string[];
  author?: string | null;
  publisher?: string | null;
  language?: string | null;
  direction: "rtl" | "ltr" | string;
  coverHref?: string | null;
  totalChars: number;
  spine: EpubSpineChapter[];
  toc: EpubTocEntry[];
  stylesheetHrefs: string[];
}

export interface EpubImportPreview {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  rawTitle: string;
  cleanedTitle: string;
  strippedTags: string[];
  author?: string | null;
  publisher?: string | null;
  language?: string | null;
  bookId: string;
  totalChars: number;
  chapterCount: number;
  direction: "rtl" | "ltr" | string;
  suggestedWorkTitle: string;
  suggestedUnitTitle: string;
  suggestedNumberLabel: string;
  suggestedUnitKind: UnitKind;
  matchedWorkUid?: string | null;
  matchedWorkTitle?: string | null;
  coverPreviewDataUrl?: string | null;
}

export interface ImportEpubTargetInput {
  workUid?: string | null;
  workTitle?: string | null;
  subcategory?: string | null;
  language?: string | null;
  unitKind?: UnitKind | null;
  numberLabel?: string | null;
  unitTitle?: string | null;
  sortIndex?: number | null;
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface ImportedEpubResult {
  work: WorkDetail;
  unit: Unit;
  mediaAsset: MediaAssetInfo;
  manifest: EpubBookManifest;
  createdWork: boolean;
  createdUnit: boolean;
}

export interface EpubChapterContent {
  unitUid: string;
  chapterIndex: number;
  href: string;
  baseDir: string;
  bodyHtml: string;
  scopedStyles: string;
  charCount: number;
  cumulativeCharStart: number;
  cumulativeCharEnd: number;
}

export interface EpubSearchMatch {
  chapterIndex: number;
  chapterTitle?: string | null;
  charOffset: number;
  globalCharOffset: number;
  snippet: string;
  matchText: string;
}

export interface MangaReaderProgress {
  currentPage: number;
  totalPages: number;
  pageMode?: "single" | "spread" | "long_strip" | string | null;
  readingDirection?: "rtl" | "ltr" | string | null;
  zoomMode?: string | null;
  firstPageSingle?: boolean | null;
  mokuroVisible?: boolean | null;
  mokuroDisplayMode?: "hover" | "always" | "outline" | string | null;
  mokuroFontScale?: number | null;
  readerTheme?: string | null;
  mokuroAssetUri?: string | null;
}

export type MangaMokuroSource =
  | "embedded"
  | "sibling"
  | "attached"
  | "direct"
  | "none";

export interface MangaOcrBlock {
  blockIndex: number;
  box: [number, number, number, number];
  vertical: boolean;
  fontSize: number;
  lines: string[];
  text: string;
  charCount: number;
}

export interface MangaPageInfo {
  index: number;
  pageNumber: number;
  fileName: string;
  imageUrl: string;
  width: number;
  height: number;
  charCount: number;
  cumulativeCharStart: number;
  cumulativeCharEnd: number;
  blocks: MangaOcrBlock[];
}

export interface MangaVolumeManifest {
  unitUid: string;
  title: string;
  rawTitle: string;
  strippedTags: string[];
  volumeName?: string | null;
  pageCount: number;
  hasMokuro: boolean;
  mokuroSource: MangaMokuroSource;
  mokuroFileName?: string | null;
  totalChars: number;
  pages: MangaPageInfo[];
}

export interface MangaSearchMatch {
  pageIndex: number;
  pageNumber: number;
  blockIndex: number;
  snippet: string;
  matchText: string;
  charOffset: number;
}

export interface MangaImportPreview {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  rawTitle: string;
  cleanedTitle: string;
  strippedTags: string[];
  volumeName?: string | null;
  pageCount: number;
  hasMokuro: boolean;
  mokuroSource: MangaMokuroSource;
  totalChars: number;
  suggestedWorkTitle: string;
  suggestedUnitTitle: string;
  suggestedNumberLabel: string;
  suggestedUnitKind: UnitKind;
  matchedWorkUid?: string | null;
  matchedWorkTitle?: string | null;
  coverPreviewDataUrl?: string | null;
}

export interface ImportMangaTargetInput {
  workUid?: string | null;
  workTitle?: string | null;
  subcategory?: string | null;
  language?: string | null;
  unitKind?: UnitKind | null;
  numberLabel?: string | null;
  unitTitle?: string | null;
  sortIndex?: number | null;
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export interface ImportedMangaResult {
  work: WorkDetail;
  unit: Unit;
  mediaAsset: MediaAssetInfo;
  manifest: MangaVolumeManifest;
  createdWork: boolean;
  createdUnit: boolean;
}

export interface MediaPlaybackProgress {
  positionSeconds: number;
  durationSeconds: number;
  playbackRate: number;
  subtitleTrack?: string | null;
  audioTrack?: string | null;
  subtitleOffsetSeconds?: number | null;
  subtitleAssetUri?: string | null;
  secondarySubtitleTrack?: string | null;
  secondarySubtitleAssetUri?: string | null;
  secondarySubtitleOffsetSeconds?: number | null;
}

export interface UnitReaderProgress {
  schemaVersion: number;
  activeSurface?: "epub" | "manga" | "video" | "audio" | string | null;
  percentComplete: number;
  epub?: HoshiEpubProgress | null;
  manga?: MangaReaderProgress | null;
  playback?: MediaPlaybackProgress | null;
  updatedAt: number;
  lastOpenedAt?: number | null;
  [extraKey: string]: unknown;
}

export interface MediaAssetInfo {
  unitUid: string;
  workUid: string;
  sourceKind: MediaAssetSourceKind;
  mediaAssetUri: string | null;
  mediaAssetSha256: string | null;
  assetKind: MediaAssetKind | null;
  mimeType: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  exists: boolean;
}

export interface SaveUnitReaderProgressInput {
  unitUid: string;
  progress: UnitReaderProgress;
  markOpened?: boolean;
  autoSetOngoing?: boolean;
}

export interface RelinkedUnitMatch {
  unitUid: string;
  matchedBy: string;
  fileName: string;
  mediaAssetUri: string;
  mediaAssetSha256: string | null;
}

export interface RelinkWorkAssetsResult {
  workUid: string;
  folderPath: string;
  matchedCount: number;
  skippedCount: number;
  unmatchedUnitUids: string[];
  matches: RelinkedUnitMatch[];
}

export interface ContinueImmersionEntry {
  workUid: string;
  workTitle: string;
  workVariant: string;
  category: MediaCategory;
  subcategory: string;
  coverBlobSha256: string | null;
  unit: Unit;
  progress: UnitReaderProgress;
  lastActivityAt: number;
}

export interface ReadingEventInput {
  eventUid?: string;
  workUid?: string;
  title?: string;
  variant?: string;
  category?: MediaCategory;
  subcategory?: string;
  unitUid?: string;
  unitNumberLabel?: string;
  rawText: string;
  pagesDelta?: number;
  mediaPositionMs?: number;
  revision?: number;
  source?: string;
  externalLineId?: string;
  dedupeConsecutive?: boolean;
  ankiNoteId?: number;
  timestampMs?: number;
}

export interface HeartbeatEventInput {
  workUid?: string;
  title?: string;
  variant?: string;
  category?: MediaCategory;
  unitUid?: string;
  unitNumberLabel?: string;
  wallDeltaMs: number;
  mediaDurationDeltaMs?: number;
  playbackSpeed?: number;
  paused?: boolean;
  focused?: boolean;
  timestampMs?: number;
}

export interface BreakEventInput {
  eventUid?: string;
  workUid?: string;
  kind: "pause" | "lookup_open" | "lookup_close" | "window_unfocus";
  timestampMs?: number;
}

export interface LookupEventInput {
  eventUid?: string;
  workUid?: string;
  title?: string;
  variant?: string;
  category?: MediaCategory;
  unitUid?: string;
  unitNumberLabel?: string;
  readingEventUid?: string;
  headword: string;
  reading?: string;
  surface?: string;
  contextSentence?: string;
  dwellMs?: number;
  timestampMs?: number;
  source?: string;
}

export interface MiningEventInput {
  eventUid?: string;
  workUid?: string;
  title?: string;
  variant?: string;
  category?: MediaCategory;
  unitUid?: string;
  unitNumberLabel?: string;
  readingEventUid?: string;
  lookupEventUid?: string;
  ankiNoteId?: number;
  headword: string;
  reading?: string;
  hasAudio?: boolean;
  hasScreenshot?: boolean;
  timestampMs?: number;
}

export type DesktopFileDropHandler = (paths: string[]) => void;

export interface SystemThemePalette {
  source: string;
  mode: "dark" | "light" | string;
  primary: string;
  secondary: string | null;
  surface: string | null;
  onSurface: string | null;
  error: string | null;
}

export type KanjiSortPreset =
  | "global_frequency"
  | "frequency"
  | "jlpt"
  | "joyo"
  | "anki_maturity"
  | "codepoint";

export interface LinguisticsQueryRequest {
  workUid?: string | null;
  seriesUid?: string | null;
  minLookups?: number;
  kanjiSort?: KanjiSortPreset;
  noveltyBucketChars?: 10000 | 25000 | 50000 | 100000;
  includeKanji?: boolean;
  includeNovelty?: boolean;
  includeMining?: boolean;
  includeAnki?: boolean;
  includeLookupDensity?: boolean;
}

export interface MiningCandidateRow {
  headword: string;
  reading: string;
  pos: string;
  lookupCount: number;
  occurrenceCount: number;
  activeGlobalRank: number | null;
  compositeScore: number;
  contextSentence: string;
  latestWorkTitle: string;
  latestLookupMs: number;
}

export interface AnkiRelookupLeech {
  headword: string;
  reading: string;
  relookupCount: number;
  totalLookups: number;
  maxIntervalDays: number;
  totalLapses: number;
  contextSentence: string;
}

export interface KanjiGridCell {
  character: string;
  frequency: number;
  zipfIntensity: number;
  ankiMaturity: "none" | "learning" | "mature";
  linkedWordsCount: number;
  jlptLevel: number | null;
  joyoGrade: number | null;
  globalRank?: number | null;
}

export interface NoveltyBucketPoint {
  bucketIndex: number;
  charStart: number;
  charEnd: number;
  label: string;
  newWordsCount: number;
  newWordsPer10kChars: number;
}

export interface DailyLookupDensityPoint {
  date: string;
  lookupsCount: number;
  textLookupsCount: number;
  avLookupsCount: number;
  charsRead: number;
  avActiveSeconds: number;
  lookupsPer1kChars: number;
  lookupsPerActiveHour: number;
}

export interface AnkiWorkRetention {
  workUid: string;
  workTitle: string;
  cardsCount: number;
  matureCardsCount: number;
  reviewsCount: number;
  passedReviewsCount: number;
  retentionPct: number;
  avgIntervalDays: number;
  postMiningRelookups: number;
}

export interface AnkiTagRetention {
  tagUid: string;
  tagLabel: string;
  cardsCount: number;
  matureCardsCount: number;
  reviewsCount: number;
  passedReviewsCount: number;
  retentionPct: number;
  avgIntervalDays: number;
  postMiningRelookups: number;
}

export interface AnkiTotalRetention {
  cardsCount: number;
  matureCardsCount: number;
  youngCardsCount: number;
  reviewsCount: number;
  passedReviewsCount: number;
  retentionPct: number;
  matureReviewsCount: number;
  maturePassedReviewsCount: number;
  matureRetentionPct: number;
  youngReviewsCount: number;
  youngPassedReviewsCount: number;
  youngRetentionPct: number;
  avgIntervalDays: number;
}

export interface LinguisticsSnapshot {
  totalUniqueWords: number;
  totalUniqueKanji: number;
  wordsInAnki: number;
  totalLookups: number;
  totalMined: number;
  lookupToMinedConversionPct: number;
  postMiningRelookupRatePct: number;
  untokenizedEventsCount: number;
  ankiSyncedNotesCount: number;
  ankiLastSyncedAtMs: number | null;
  miningCandidates: MiningCandidateRow[];
  relookupLeeches: AnkiRelookupLeech[];
  kanjiGrid: KanjiGridCell[];
  noveltyCurve: NoveltyBucketPoint[];
  lookupDensity: DailyLookupDensityPoint[];
  ankiTotalRetention: AnkiTotalRetention;
  ankiRetentionByWork: AnkiWorkRetention[];
  ankiRetentionByTag: AnkiTagRetention[];
}

export interface KanjiWordMatch {
  headword: string;
  reading: string;
  pos: string;
  occurrenceCount: number;
  lookupCount: number;
  inAnki: boolean;
}

export interface SourceSentenceSample {
  workUid: string;
  workTitle: string;
  logicalDate: string;
  sentence: string;
}

export interface KanjiDetailResponse {
  character: string;
  totalFrequency: number;
  jlptLevel: number | null;
  joyoGrade: number | null;
  globalRank?: number | null;
  words: KanjiWordMatch[];
  samples: SourceSentenceSample[];
}

export interface NlpBackfillResult {
  processedEvents: number;
  remainingUntokenized: number;
}

export interface AnkiSyncConfig {
  enabled: boolean;
  endpoint: string;
  apiKey?: string;
  deckFilter: string;
  wordFields: string[];
  sentenceFields: string[];
  lastSyncedAtMs?: number | null;
}

export interface AnkiSyncResult {
  notesSynced: number;
  cardsSynced: number;
  reviewsSynced: number;
  wordsLinked: number;
  syncedAtMs: number;
}

export interface AnkiConnectInspectInput {
  endpoint?: string | null;
  apiKey?: string | null;
}

export interface AnkiConnectInspectResult {
  connected: boolean;
  version: number;
  decks: string[];
  models: string[];
  modelFields: Record<string, string[]>;
}

export type GoalMetricType =
  | "immersion_hours"
  | "characters"
  | "cards_mined"
  | "works_completed"
  | "units_completed"
  | "custom";

export interface EasyDays {
  mon: number;
  tue: number;
  wed: number;
  thu: number;
  fri: number;
  sat: number;
  sun: number;
}

export interface GoalInput {
  name: string;
  metricType: GoalMetricType;
  targetValue: number;
  startDate: string;
  endDate: string | null;
  easyDays: EasyDays;
  mediaType?: string | null;
  startDateTime?: string | null;
  endDateTime?: string | null;
  icon?: string | null;
  overrideIcon?: string | null;
}

export interface GoalWithProgress {
  uid: string;
  name: string;
  metricType: GoalMetricType;
  targetValue: number;
  startDate: string;
  endDate: string | null;
  easyDays: EasyDays;
  mediaType?: string | null;
  startDateTime?: string | null;
  endDateTime?: string | null;
  icon?: string | null;
  overrideIcon?: string | null;
  achievedTotal: number;
  achievedToday: number;
  remaining: number;
  percentComplete: number;
  requiredToday: number;
  pace30dPerDay: number;
  projectedCompletionDate: string | null;
  daysAheadOrBehind: number | null;
  updatedAt: number;
}

export type SentenceReadabilityBucket =
  | "i0"
  | "i1"
  | "i2_3"
  | "i4_plus"
  | "untokenized";

export type SentenceSortBy =
  | "newest"
  | "oldest"
  | "easiest"
  | "i1_first"
  | "longest";

export type SentenceSearchMode =
  | "browse"
  | "fts5_trigram"
  | "kanji_index"
  | "substring_word"
  | "hybrid";

export type SentenceSourceFilter =
  | "all"
  | "live"
  | "kyaru:video"
  | "kyaru:epub"
  | "kyaru:manga"
  | "gsm_import"
  | "manual";

export interface SentenceSearchRequest {
  query?: string | null;
  category?: MediaCategory | "all" | null;
  subcategory?: string | null;
  workUid?: string | null;
  unitUid?: string | null;
  source?: SentenceSourceFilter | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  minedFilter?: "all" | "mined" | "unmined";
  readabilityBucket?: "all" | SentenceReadabilityBucket;
  kanjiChar?: string | null;
  wordHeadword?: string | null;
  wordReading?: string | null;
  familiarityMinOccurrences?: number | null;
  sortBy?: SentenceSortBy;
  limit?: number;
  offset?: number;
  includeSummary?: boolean;
}

export interface SentenceWordHint {
  headword: string;
  reading: string;
  pos: string;
  lookupCount: number;
  occurrenceCount: number;
}

export interface SentenceRecord {
  uid: string;
  sessionUid: string;
  workUid: string;
  workTitle: string;
  workCategory?: MediaCategory;
  workSubcategory?: string;
  unitUid: string | null;
  unitLabel: string | null;
  timestampMs: number;
  logicalDate: string;
  rawText: string;
  cleanedCharCount: number;
  source: string;
  tokenized: boolean;
  uniqueWordCount: number;
  knownWordCount: number;
  unknownWordCount: number;
  readabilityBucket: SentenceReadabilityBucket;
  isMined: boolean;
  ankiNoteIds: number[];
  unknownWords: SentenceWordHint[];
}

export interface SentenceSearchResponse {
  totalCount: number;
  totalChars: number;
  minedCount: number;
  i1Count: number;
  searchMode?: SentenceSearchMode;
  items: SentenceRecord[];
}

export interface SentenceContextLine {
  uid: string;
  timestampMs: number;
  logicalDate: string;
  rawText: string;
  cleanedCharCount: number;
  isMined: boolean;
}

export interface SentenceContextResponse {
  target: SentenceRecord;
  before: SentenceContextLine[];
  after: SentenceContextLine[];
}

export interface ComprehensionQueryRequest {
  workUid?: string | null;
  familiarityMinOccurrences?: number | null;
}

export interface WorkComprehensionRow {
  workUid: string;
  workTitle: string;
  subcategory: string;
  tokenizedSentences: number;
  i0Count: number;
  i1Count: number;
  i23Count: number;
  i4PlusCount: number;
  comprehensiblePct: number;
  avgUnknownWords: number;
}

export interface DailyComprehensionPoint {
  logicalDate: string;
  tokenizedSentences: number;
  i0Count: number;
  i1Count: number;
  comprehensiblePct: number;
}

export interface ComprehensionSummary {
  totalSentences: number;
  tokenizedSentences: number;
  untokenizedSentences: number;
  i0Count: number;
  i1Count: number;
  i23Count: number;
  i4PlusCount: number;
  i0Pct: number;
  i1Pct: number;
  comprehensiblePct: number;
  avgUnknownWords: number;
  byWork: WorkComprehensionRow[];
  dailyTrend: DailyComprehensionPoint[];
}

export type SentenceCleanupPreset =
  | "consecutive_duplicates"
  | "exact_duplicates"
  | "short_noise"
  | "punctuation_only";

export interface SentenceCleanupPreviewRequest {
  preset: SentenceCleanupPreset;
  workUid?: string | null;
  maxChars?: number;
  windowSeconds?: number;
}

export interface SentenceCleanupSample {
  uid: string;
  workTitle: string;
  logicalDate: string;
  rawText: string;
  cleanedCharCount: number;
  reason: string;
}

export interface SentenceCleanupPreviewResponse {
  preset: string;
  matchingCount: number;
  totalCharsRemoved: number;
  affectedSessions: number;
  matchingUids: string[];
  samples: SentenceCleanupSample[];
}

export interface BulkSentenceActionRequest {
  action: "delete" | "reassign_work";
  sentenceUids: string[];
  targetWorkUid?: string | null;
  targetUnitUid?: string | null;
}

export interface BulkSentenceActionResult {
  affectedSentences: number;
  affectedSessions: number;
  invalidatedDates: string[];
}

export type SentenceExportFormat = "csv" | "jsonl" | "anki_tsv";

export interface SentenceExportRequest {
  filter?: SentenceSearchRequest;
  selectedUids?: string[] | null;
  format: SentenceExportFormat;
}

export interface SentenceExportResponse {
  filename: string;
  mimeType: string;
  rowCount: number;
  content: string;
}

export interface GsmWorkCandidate {
  gameName: string;
  lineCount: number;
  alreadyImportedCount: number;
  minedLineCount: number;
  totalChars: number;
  firstDate: string;
  lastDate: string;
  matchedWorkUid: string | null;
  matchedWorkTitle: string | null;
  suggestedCategory: MediaCategory;
  suggestedSubcategory: string;
}

export interface GsmImportPreview {
  totalLines: number;
  newLines: number;
  alreadyImportedLines: number;
  minedLines: number;
  firstDate: string | null;
  lastDate: string | null;
  works: GsmWorkCandidate[];
}

export interface GsmWorkMappingInput {
  gameName: string;
  targetWorkUid?: string | null;
  createTitle?: string | null;
  category?: MediaCategory;
  subcategory?: string;
  skip?: boolean;
}

export interface GsmImportApplyRequest {
  dbPath?: string | null;
  dbBase64?: string | null;
  mappings: GsmWorkMappingInput[];
}

export interface GsmImportResult {
  worksCreated: number;
  sessionsCreated: number;
  sentencesImported: number;
  duplicatesSkipped: number;
  miningLinksCreated: number;
  invalidatedDates: string[];
}

export interface FullBackupExportResponse {
  filename: string;
  mimeType: string;
  zipBase64: string;
  byteLength: number;
  worksCount: number;
  sessionsCount: number;
  coversCount: number;
}

export interface FullBackupRestoreResult {
  worksCount: number;
  unitsCount: number;
  sessionsCount: number;
  readingEventsCount: number;
  coversRestored: number;
  emergencyBackupFilename: string;
}

export interface CsvExportResponse {
  filename: string;
  mimeType: string;
  rowCount: number;
  content: string;
}

export interface MediaCsvWorkFields {
  category: MediaCategory;
  subcategory: string;
  status: WorkStatus;
  trackingStatus: TrackingStatus;
  language: string;
  description: string;
  characterCountTarget: number;
  unitCountTarget: number;
  tags: string[];
  extraData: Record<string, string>;
}

export interface MediaCsvNewRow {
  rowIndex: number;
  title: string;
  variant: string;
  reviewToken: string;
  incoming: MediaCsvWorkFields;
}

export interface MediaCsvConflict {
  rowIndex: number;
  title: string;
  variant: string;
  reviewToken: string;
  existing: MediaCsvWorkFields;
  incoming: MediaCsvWorkFields;
  differingFields: string[];
}

export interface MediaCsvAnalysis {
  totalRows: number;
  unchangedCount: number;
  newRows: MediaCsvNewRow[];
  conflicts: MediaCsvConflict[];
}

export type MediaCsvAction =
  | "create"
  | "overwrite"
  | "merge_non_empty"
  | "keep_existing";

export interface MediaCsvImportSelection {
  title: string;
  variant: string;
  reviewToken: string;
  action: MediaCsvAction;
}

export interface MediaCsvApplyRequest {
  csvContent: string;
  selections: MediaCsvImportSelection[];
}

export interface MediaCsvApplyResult {
  createdCount: number;
  overwrittenCount: number;
  mergedCount: number;
  keptCount: number;
}

export interface ActivityCsvRowPreview {
  rowIndex: number;
  date: string;
  title: string;
  variant: string;
  category: MediaCategory;
  durationMinutes: number;
  characters: number;
  language: string;
  notes: string;
  workExists: boolean;
  isDuplicate: boolean;
  hasGsmSyncMarker: boolean;
}

export interface ActivityCsvAnalysis {
  totalRows: number;
  importableCount: number;
  duplicateCount: number;
  missingWorksCount: number;
  missingWorks: string[];
  rows: ActivityCsvRowPreview[];
}

export interface ActivityCsvApplyRequest {
  csvContent: string;
  createMissingWorks: boolean;
}

export interface ActivityCsvApplyResult {
  importedCount: number;
  skippedDuplicates: number;
  skippedMissingWorks: number;
  createdWorksCount: number;
}

export type SyncTransportKind = "disabled" | "local_folder" | "google_drive";

export type SyncMediaPolicy =
  | "progress_only"
  | "auto_novels_ondemand_manga"
  | "auto_all";

export type GoogleDriveCredentialSource = "none" | "custom" | "env" | "bundled";

export type GoogleDriveAuthFlowState = "idle" | "pending" | "succeeded" | "error";

export interface GoogleDriveAuthStatus {
  connected: boolean;
  accountEmail: string | null;
  accountName: string | null;
  tokenExpiresAtMs: number | null;
  oauthConfigured: boolean;
  credentialSource: GoogleDriveCredentialSource;
  customClientId: string;
  hasCustomClientSecret: boolean;
  oauthProjectId?: string | null;
  hoshiDriveScopeGranted?: boolean;
  authFlowState: GoogleDriveAuthFlowState;
  authFlowError: string | null;
}

export interface GoogleDriveOAuthConfigUpdate {
  clientId: string;
  clientSecret?: string | null;
}

export interface GoogleDriveAuthStartResult {
  authUrl: string;
  redirectUri: string;
  expiresAtMs: number;
  openedBrowser: boolean;
}

export interface SyncConfig {
  enabled: boolean;
  transportKind: SyncTransportKind;
  profileId: string;
  localFolderPath: string;
  syncCovers: boolean;
  syncMediaPolicy: SyncMediaPolicy;
  syncPreferences: boolean;
  syncMediaServers?: boolean;
  syncJimaku?: boolean;
  autoSyncIntervalMinutes: number;
}

export interface SyncConfigUpdate {
  enabled: boolean;
  transportKind: SyncTransportKind;
  profileId: string;
  localFolderPath: string;
  syncCovers: boolean;
  syncMediaPolicy: SyncMediaPolicy;
  syncPreferences: boolean;
  syncMediaServers?: boolean;
  syncJimaku?: boolean;
  autoSyncIntervalMinutes: number;
}

export type SyncLifecycleState =
  | "unconfigured"
  | "clean"
  | "dirty"
  | "syncing"
  | "incompatible_remote"
  | "error";

export interface SyncStatus {
  config: SyncConfig;
  state: SyncLifecycleState;
  dirty: boolean;
  lastSyncAtMs: number | null;
  lastSyncDeviceId: string | null;
  remoteGeneration: number | null;
  lastError: string | null;
  googleDrive: GoogleDriveAuthStatus;
}

export interface SyncConnectionTestResult {
  ok: boolean;
  message: string;
  remoteManifestFound: boolean;
  remoteGeneration: number | null;
  remoteFilesCount: number;
}

export interface SyncRunResult {
  status: SyncStatus;
  pushedGeneration: number | null;
  pulledChunks: number;
  pushedChunks: number;
  invalidatedDates: string[];
  localChanged?: boolean;
  pulledWorks?: number;
  pulledSessions?: number;
  autoMergedDuplicates?: number;
  uploadedMediaBlobs?: number;
  downloadedMediaBlobs?: number;
}

export interface SyncTransferProgress {
  unitUid: string | null;
  sha256: string;
  bytesTransferred: number;
  totalBytes: number;
}

export interface DownloadSyncedMediaResult {
  unitUid: string;
  mediaAssetUri: string;
  mediaAssetSha256: string;
  mokuroAssetUri: string | null;
  bytesDownloaded: number;
}

export type BookshelfSurface = "epub" | "manga";

export interface BookshelfUnit {
  uid: string;
  workUid: string;
  workTitle: string;
  seriesOrder: number | null;
  seriesLabel: string;
  unitKind: UnitKind;
  sortIndex: number;
  numberLabel: string;
  title: string;
  coverBlobSha256: string | null;
  mediaAssetUri: string | null;
  mediaAssetSha256: string | null;
  surface: BookshelfSurface;
  assetBadge: string | null;
  percentComplete: number;
  progressLabel: string;
  lastOpenedAt: number | null;
  isBound: boolean;
  isFinished: boolean;
  cloudAvailable?: boolean;
  cloudSizeBytes?: number | null;
  cloudMokuroSha256?: string | null;
  connectHostAvailable?: boolean;
  connectHostName?: string | null;
}

export interface BookshelfWork {
  kind: "series" | "work";
  seriesUid: string | null;
  uid: string;
  title: string;
  variant: string;
  subcategory: string;
  description: string;
  coverBlobSha256: string | null;
  updatedAt: number;
  lastReadAt: number;
  resumeUnitUid: string;
  resumeUnitLabel: string;
  overallPercentComplete: number;
  bookmarkSummary: string;
  isFinished: boolean;
  boundUnitCount: number;
  units: BookshelfUnit[];
  webnovelProvider?: string | null;
  webnovelUrl?: string | null;
  webnovelChaptersCount?: number | null;
  webnovelIncludeNotes?: boolean | null;
}

export interface MokuroCatalogGenreCount {
  name: string;
  count: number;
}

export interface MokuroCatalogSeries {
  seriesTitle: string;
  nativeTitle: string | null;
  romajiTitle: string | null;
  englishTitle: string | null;
  synonyms: string[];
  tag: string | null;
  genres: string[];
  communityTags?: string[];
  anilistId: number | null;
  malId: number | null;
  updatedAt: string | null;
  coverUrl: string | null;
}

export interface MokuroCatalogIndex {
  baseUrl: string;
  fetchedAtMs: number;
  totalSeries: number;
  tags: string[];
  genreCounts: MokuroCatalogGenreCount[];
  series: MokuroCatalogSeries[];
}

export interface MokuroCatalogVolume {
  volumeTitle: string;
  numberLabel: string;
  mokuroModified: number | null;
  cbzUrl: string;
  mokuroUrl: string;
}

export interface MokuroCatalogSeriesDetail {
  baseUrl: string;
  seriesTitle: string;
  displayTitle: string;
  nativeTitle: string | null;
  romajiTitle: string | null;
  englishTitle: string | null;
  tag: string | null;
  anilistId: number | null;
  malId: number | null;
  volumes: MokuroCatalogVolume[];
}

export type MokuroCatalogUrlResolution =
  | {
      kind: "series";
      baseUrl: string;
      seriesTitle: string;
    }
  | {
      kind: "directCbz";
      cbzUrl: string;
      mokuroUrl: string | null;
      fileName: string;
      suggestedWorkTitle: string;
      suggestedNumberLabel: string;
    };

export interface ImportMokuroCatalogVolumeInput {
  baseUrl?: string | null;
  seriesTitle?: string | null;
  volumeTitle?: string | null;
  cbzUrl: string;
  mokuroUrl?: string | null;
  workUid?: string | null;
  workTitle?: string | null;
  workVariant?: string | null;
  subcategory?: string | null;
  language?: string | null;
  numberLabel?: string | null;
  unitTitle?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  seriesUid?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string;
}

export type DictionaryTriggerMode =
  | "shift_hover"
  | "alt_hover"
  | "ctrl_hover"
  | "hover"
  | "click";

export type DictionaryMode = "embedded" | "relay";

export interface DictionaryConfig {
  enabled: boolean;
  mode: DictionaryMode;
  embeddedPort: number;
  endpoint: string;
  scanLength: number;
  triggerMode: DictionaryTriggerMode;
  ankiDeck: string;
  ankiModel: string;
}

export interface EmbeddedHachidoriStatus {
  installed: boolean;
  version: string | null;
  pinnedVersion: string;
  running: boolean;
  origin: string | null;
  hostUrl: string | null;
  settingsUrl: string | null;
  port: number;
  extDir: string | null;
  lastError: string | null;
}

export interface EmbeddedHachidoriEngineDictionary {
  id: string;
  title: string;
  revision: string | null;
  enabled: boolean;
  termCount: number;
}

export interface EmbeddedHachidoriEngineStatus {
  ready: boolean;
  loading: boolean;
  dictionaryCount: number;
  storageBackend: string | null;
  threaded: boolean | null;
  version: string | null;
  dictionaries: EmbeddedHachidoriEngineDictionary[];
  error: string | null;
}

export interface DictionaryPackageInfo {
  id: string;
  title: string;
  revision: string | null;
}

export interface DictionaryStatus {
  connected: boolean;
  endpoint: string;
  version: string | null;
  dictionaries: DictionaryPackageInfo[];
  error: string | null;
}

export interface DictionaryPitchAccent {
  dictionary: string;
  positions: number[];
}

export interface DictionaryFrequency {
  dictionary: string;
  displayValue: string;
}

export interface DictionaryDefinitionGroup {
  dictionary: string;
  tags: string[];
  glosses: string[];
}

export interface DictionaryEntry {
  headword: string;
  reading: string;
  deinflectionTrace: string[];
  tags: string[];
  pitchAccents: DictionaryPitchAccent[];
  frequencies: DictionaryFrequency[];
  definitions: DictionaryDefinitionGroup[];
}

export interface DictionaryLookupRequest {
  text: string;
  scanLength?: number;
  endpoint?: string;
}

export interface DictionaryLookupResponse {
  query: string;
  matchedLength: number;
  entries: DictionaryEntry[];
}

export interface DictionaryMineInput {
  headword: string;
  reading?: string | null;
  glossary?: string | null;
  sentence?: string | null;
  pitchAccent?: string | null;
  workUid?: string | null;
  unitUid?: string | null;
  sourceTitle?: string | null;
  screenshotDataUrl?: string | null;
  screenshotFilename?: string | null;
  audioDataUrl?: string | null;
  audioFilename?: string | null;
  pictureField?: string | null;
  sentenceAudioField?: string | null;
  sentenceField?: string | null;
  deckName?: string | null;
  modelName?: string | null;
  mediaKind?: MiningMediaKind | null;
}

export interface DictionaryMineResult {
  ankiNoteId: number;
  deckName: string;
  modelName: string;
  headword: string;
  hasAudio: boolean;
  hasScreenshot: boolean;
}

export interface SubtitleCue {
  index: number;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface VideoSubtitleTrack {
  unitUid: string;
  subtitleAssetUri: string | null;
  fileName: string | null;
  format: string | null;
  source?: string | null;
  cues: SubtitleCue[];
}

export interface WatchShelfUnit {
  uid: string;
  workUid: string;
  numberLabel: string;
  title: string;
  sortIndex: number;
  durationSeconds: number;
  positionSeconds: number;
  percentComplete: number;
  lastOpenedAt: number | null;
  hasSubtitles: boolean;
  subtitleFileName: string | null;
  mediaAssetUri: string | null;
  sourceKind: MediaAssetSourceKind;
  isYoutubeStream: boolean;
  isMediaServerStream?: boolean;
  isConnectHostStream?: boolean;
  connectHostId?: string | null;
  connectHostName?: string | null;
  remoteFileSizeBytes?: number | null;
}

export interface WatchShelfWork {
  uid: string;
  title: string;
  variant: string;
  subcategory: string;
  description: string;
  coverBlobSha256: string | null;
  updatedAt: number;
  episodeCount: number;
  subtitledCount: number;
  resumeUnitUid: string | null;
  units: WatchShelfUnit[];
  mediaServerUid?: string | null;
  mediaServerKind?: MediaServerKind | null;
  connectHostId?: string | null;
  connectHostName?: string | null;
  seriesUid?: string | null;
  seriesTitle?: string | null;
  seriesOrder?: number | null;
  seriesLabel?: string | null;
}

export interface YtdlpStatus {
  available: boolean;
  version: string | null;
  error: string | null;
}

export type YtdlpCookieMode = "none" | "browser" | "file";

export interface YtdlpCookieConfig {
  mode: YtdlpCookieMode;
  browser: string;
  browserProfile: string;
  cookiesFilePath: string;
}

export interface YoutubeInspectResult {
  videoId: string;
  title: string;
  channel: string;
  durationSeconds: number;
  thumbnailUrl: string | null;
  webpageUrl: string;
  manualJaSubs: boolean;
  autoJaSubs: boolean;
  availableJaLangs: string[];
  isLive?: boolean;
  liveStatus?: string | null;
}

export interface YoutubeImportRequest {
  url: string;
  mode: "stream" | "download";
  workUid?: string | null;
  workTitle?: string | null;
  subcategory?: string | null;
}

export interface YoutubeImportResult {
  workUid: string;
  unitUid: string;
  title: string;
  mode: string;
  subtitleCount: number;
  mediaAssetUri: string;
  subtitleAssetUri: string | null;
}

export interface LocalVideoImportRequest {
  videoPath: string;
  subtitlePath?: string | null;
  workUid?: string | null;
  workTitle?: string | null;
  numberLabel?: string | null;
  unitTitle?: string | null;
  subcategory?: string | null;
}

export interface LocalFileFilter {
  name: string;
  extensions: string[];
}

export interface PickLocalFileOptions {
  title?: string;
  filters?: LocalFileFilter[];
}

export interface ScanLocalVideoFolderInput {
  folderPath: string;
}

export interface ScannedVideoEpisode {
  videoPath: string;
  fileName: string;
  relativePath: string;
  fileSizeBytes: number;
  episodeNumber: number | null;
  seasonNumber: number | null;
  numberLabel: string;
  title: string;
  sortIndex: number;
  subtitlePath: string | null;
  subtitleFileName: string | null;
  alreadyImportedUnitUid: string | null;
}

export interface ScannedVideoShow {
  key: string;
  suggestedTitle: string;
  subcategory: string;
  folderPath: string;
  matchedWorkUid: string | null;
  matchedWorkTitle: string | null;
  episodes: ScannedVideoEpisode[];
  subtitledCount: number;
}

export interface ScannedVideoFolderResult {
  rootFolderPath: string;
  shows: ScannedVideoShow[];
  totalVideoCount: number;
  totalSubtitleCount: number;
  matchedSubtitleCount: number;
  unmatchedSubtitles: string[];
  truncated?: boolean;
  scannedEntries?: number;
}

export interface ImportScannedEpisodeSpec {
  videoPath: string;
  numberLabel: string;
  title: string;
  sortIndex: number;
  subtitlePath: string | null;
}

export interface ImportScannedShowSpec {
  workUid: string | null;
  title: string;
  subcategory: string;
  episodes: ImportScannedEpisodeSpec[];
}

export interface ImportScannedVideoShowsInput {
  shows: ImportScannedShowSpec[];
}

export interface ImportedScannedShowSummary {
  workUid: string;
  title: string;
  importedEpisodes: number;
  updatedEpisodes: number;
  pairedSubtitles: number;
  firstUnitUid: string | null;
}

export interface ImportScannedVideoShowsResult {
  shows: ImportedScannedShowSummary[];
  totalImportedEpisodes: number;
  totalUpdatedEpisodes: number;
  totalPairedSubtitles: number;
}

export interface ResolvedVideoStream {
  unitUid: string;
  streamUrl: string;
  isExternal: boolean;
  isConnectHostStream?: boolean;
  connectVideoQuality?: ConnectVideoQuality | null;
  supportsTranscode?: boolean;
  isLive?: boolean;
  liveStatus?: string | null;
  youtubeVideoId?: string | null;
  availableQualities?: number[];
  activeQuality?: number | null;
}

// ---------------------------------------------------------------------------
// YouTube Live Chat & VOD Chat Replay (read-only InnerTube)
// ---------------------------------------------------------------------------

export type YoutubeChatRun =
  | { kind: "text"; text: string }
  | { kind: "emoji"; label: string; imageUrl?: string | null };

export interface YoutubeChatMessage {
  id: string;
  authorName: string;
  authorPhotoUrl?: string | null;
  isOwner: boolean;
  isModerator: boolean;
  isMember: boolean;
  runs: YoutubeChatRun[];
  plainText: string;
  superchatAmount?: string | null;
  timestampText?: string | null;
  timestampUsec?: number | null;
  videoOffsetMs?: number | null;
}

export interface YoutubeChatSession {
  videoId: string;
  apiKey: string;
  clientVersion: string;
  visitorData?: string | null;
  isReplay: boolean;
  continuation: string | null;
  available: boolean;
  unavailableReason?: string | null;
}

export interface PollYoutubeChatInput {
  apiKey: string;
  clientVersion: string;
  continuation: string;
  visitorData?: string | null;
  isReplay?: boolean;
  playerOffsetMs?: number | null;
}

export interface PollYoutubeChatResult {
  messages: YoutubeChatMessage[];
  nextContinuation: string | null;
  timeoutMs: number;
  isReplay: boolean;
  ended: boolean;
}

// ---------------------------------------------------------------------------
// BitTorrent downloads (desktop only; mirrors src-tauri/src/torrent)
// ---------------------------------------------------------------------------

export type TorrentFileKind = "video" | "subtitle" | "other";
export type TorrentMode = "stream" | "download";
export type TorrentJobState =
  | "offline"
  | "initializing"
  | "downloading"
  | "paused"
  | "completed"
  | "error";

export type NyaaCategory =
  | "anime_raw"
  | "anime_all"
  | "anime_english"
  | "anime_non_english"
  | "live_action_raw"
  | "all";
export type NyaaFilter = "none" | "no_remakes" | "trusted_only";

export interface NyaaSearchInput {
  query: string;
  category?: NyaaCategory;
  filter?: NyaaFilter;
}

export interface NyaaSearchResult {
  title: string;
  infoHash: string;
  magnet: string;
  torrentUrl: string | null;
  viewUrl: string | null;
  size: string;
  sizeBytes: number;
  seeders: number;
  leechers: number;
  downloads: number;
  category: string;
  publishedAt: number | null;
  trusted: boolean;
  remake: boolean;
}

export interface InspectTorrentInput {
  magnet?: string | null;
  torrentUrl?: string | null;
  torrentBase64?: string | null;
}

export interface TorrentInspectFile {
  index: number;
  path: string;
  size: number;
  kind: TorrentFileKind;
  episode: number | null;
  pairedSubtitleIndex: number | null;
}

export interface TorrentInspectResult {
  infoHash: string;
  name: string;
  suggestedTitle: string;
  totalBytes: number;
  files: TorrentInspectFile[];
}

export interface ImportTorrentInput {
  infoHash: string;
  mode: TorrentMode;
  workTitle?: string | null;
  workUid?: string | null;
  selectedFileIndices: number[];
}

export interface ImportTorrentResult {
  infoHash: string;
  workUid: string;
  unitUids: string[];
  firstUnitUid: string | null;
  mode: TorrentMode;
}

export interface TorrentFileSnapshot {
  fileIndex: number;
  relPath: string;
  kind: TorrentFileKind;
  unitUid: string | null;
  size: number;
  downloaded: number;
  complete: boolean;
}

export interface TorrentJobSnapshot {
  infoHash: string;
  name: string;
  workUid: string;
  workTitle: string;
  mode: TorrentMode;
  state: TorrentJobState;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  downloadSpeedBps: number;
  etaSeconds: number | null;
  error: string | null;
  addedAt: number;
  completedAt: number | null;
  files: TorrentFileSnapshot[];
}

export interface TorrentSettings {
  downloadDir: string | null;
  downloadLimitKbps: number;
  maxPeers: number;
  listenPort: number;
  dhtEnabled: boolean;
}

// ---------------------------------------------------------------------------
// Single-window native libmpv GPU underlay (mirrors src-tauri/src/mpv)
// ---------------------------------------------------------------------------

export interface VideoBackendCapabilities {
  activeBackend: "libmpv" | "html5" | string;
  libmpvAvailable: boolean;
  libmpvVersion: string | null;
  loadedPath: string | null;
  surfaceBackend: string;
  fallbackReason: string | null;
}

export interface NativeSurfaceRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
}

export interface NativeMediaTrack {
  id: number;
  trackType: "audio" | "sub" | "video" | string;
  title: string | null;
  lang: string | null;
  codec: string | null;
  external: boolean;
  selected: boolean;
  isBitmap: boolean;
}

export interface NativeChapter {
  title: string | null;
  time: number;
}

export interface NativeVideoState {
  unitUid: string | null;
  sourceUri: string | null;
  isTorrentStream: boolean;
  mounted: boolean;
  loaded: boolean;
  timePos: number;
  duration: number;
  demuxerCacheTime?: number;
  paused: boolean;
  eofReached: boolean;
  pausedForCache: boolean;
  bufferingPercent: number;
  speed: number;
  volume: number;
  muted: boolean;
  audioTrackId: number | null;
  subtitleTrackId: number | null;
  liveSubText: string | null;
  liveSubStart?: number | null;
  liveSubEnd?: number | null;
  tracks: NativeMediaTrack[];
  chapters?: NativeChapter[];
  videoEnabled?: boolean;
  forcedScriptKeys?: string[];
  error: string | null;
}

export type NativeVideoCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "togglePause" }
  | { type: "seek"; seconds: number }
  | { type: "seekLive" }
  | { type: "setSpeed"; speed: number }
  | { type: "setVolume"; volume: number }
  | { type: "setMute"; muted: boolean }
  | { type: "setAudioTrack"; trackId: number }
  | { type: "setSubtitleTrack"; trackId: number | null }
  | { type: "setVideoEnabled"; enabled: boolean }
  | { type: "keypress"; key: string }
  | { type: "scriptBinding"; name: string }
  | { type: "scriptMessage"; args: string[] }
  | { type: "stop" };

export interface NativeVideoLoadResult {
  unitUid: string;
  sourceUri: string;
  isTorrentStream: boolean;
  state: NativeVideoState;
  isLive?: boolean;
  liveStatus?: string | null;
  youtubeVideoId?: string | null;
  availableQualities?: number[];
  activeQuality?: number | null;
}

// ---------------------------------------------------------------------------
// Watch subtitle annotations, cue media slicing & Update Last Card
// ---------------------------------------------------------------------------

export type SubtitleAnnotationKind =
  | "lapsed_anki"
  | "lookup_leech"
  | "i1_target";

export interface SubtitleTokenAnnotation {
  startUtf16: number;
  endUtf16: number;
  surface: string;
  headword: string;
  reading: string;
  pos: string;
  kind: SubtitleAnnotationKind;
  lookupCount: number;
  occurrenceCount: number;
  inAnki: boolean;
  lapses: number;
  intervalDays: number;
  queue: number | null;
}

export interface AnnotatedSubtitleCue {
  index: number;
  tokens: SubtitleTokenAnnotation[];
}

export interface AnnotateSubtitleCuesRequest {
  cues: Array<{ index: number; text: string }>;
  familiarityMinOccurrences?: number | null;
}

export interface AnnotateSubtitleCuesResponse {
  cues: AnnotatedSubtitleCue[];
}

export type CueAudioFormat = "mp3" | "opus";
export type ScreenshotMode = "webp" | "animated_avif";
export type MiningMediaKind = "novel" | "manga" | "video";
export type MediaScreenshotMode = "off" | "webp" | "animated_avif" | "cover";
export type FieldWritePolicy = "skip_if_filled" | "overwrite" | "append";

export interface MiningFieldPolicy {
  enabled: boolean;
  mode: FieldWritePolicy;
}

export interface MediaMiningOverride {
  deckName?: string | null;
  modelName?: string | null;
  screenshotMode?: MediaScreenshotMode | null;
  audioEnabled?: boolean | null;
  audioFormat?: CueAudioFormat | null;
  picturePolicy?: MiningFieldPolicy | null;
  sentenceAudioPolicy?: MiningFieldPolicy | null;
  sentencePolicy?: MiningFieldPolicy | null;
  sourcePolicy?: MiningFieldPolicy | null;
  previousSentencePolicy?: MiningFieldPolicy | null;
  addWorkTag?: boolean | null;
  extraTags?: string[] | null;
  openInAnkiBrowserAfterMine?: boolean | null;
}

export interface WatchMiningSettings {
  audioPadStartMs: number;
  audioPadEndMs: number;
  audioFormat: CueAudioFormat;
  screenshotMode: ScreenshotMode;
  animatedAvifFps: number;
  animatedAvifMaxWidth: number;
  animatedAvifMaxDurationSec: number;
  pictureField: string | null;
  sentenceAudioField: string | null;
  sentenceField: string | null;
  sourceField?: string | null;
  previousSentenceField?: string | null;
  previousPictureField?: string | null;
  picturePolicy?: MiningFieldPolicy;
  sentenceAudioPolicy?: MiningFieldPolicy;
  sentencePolicy?: MiningFieldPolicy;
  sourcePolicy?: MiningFieldPolicy;
  previousSentencePolicy?: MiningFieldPolicy;
  previousPicturePolicy?: MiningFieldPolicy;
  addWorkTag?: boolean;
  parentTag?: string;
  customTags?: string[];
  openInAnkiBrowserAfterMine?: boolean;
  mediaProfiles?: Partial<Record<MiningMediaKind, MediaMiningOverride>>;
  updateLastCardOverwrite: boolean;
}

export interface ExtractedCueMedia {
  dataUrl: string;
  mimeType: string;
  ext: string;
  byteLen: number;
}

export interface UpdateLastAnkiCardInput {
  sentence?: string | null;
  screenshotDataUrl?: string | null;
  screenshotFilename?: string | null;
  audioDataUrl?: string | null;
  audioFilename?: string | null;
  overwrite?: boolean | null;
  workUid?: string | null;
  unitUid?: string | null;
  sourceTitle?: string | null;
  pictureField?: string | null;
  sentenceAudioField?: string | null;
  sentenceField?: string | null;
  sourceField?: string | null;
  previousSentence?: string | null;
  previousScreenshotDataUrl?: string | null;
  previousScreenshotFilename?: string | null;
  mediaKind?: MiningMediaKind | null;
}

export interface UpdateLastAnkiCardResult {
  ankiNoteId: number;
  headword: string;
  updatedFields: string[];
  hasAudio: boolean;
  hasScreenshot: boolean;
}

export type HoshiAndroidTargetKind =
  | "google_drive"
  | "local_folder"
  | "backup_archive";

export type HoshiSyncDirection =
  | "bidirectional"
  | "pull_from_hoshi"
  | "push_to_hoshi";

export interface HoshiAndroidConfig {
  targetKind: HoshiAndroidTargetKind;
  direction: HoshiSyncDirection;
  localFolderPath: string;
  importSessions: boolean;
  exportSessions: boolean;
  lastSyncAtMs: number | null;
}

export interface HoshiAndroidConfigUpdate {
  targetKind?: HoshiAndroidTargetKind;
  direction?: HoshiSyncDirection;
  localFolderPath?: string;
  importSessions?: boolean;
  exportSessions?: boolean;
}

export interface HoshiAndroidRunRequest {
  targetKind?: HoshiAndroidTargetKind;
  direction?: HoshiSyncDirection;
  localFolderPath?: string;
  importSessions?: boolean;
  exportSessions?: boolean;
  dryRun?: boolean;
}

export interface ImportHoshiArchiveInput {
  fileName: string;
  base64Bytes: string;
  dryRun?: boolean;
  importSessions?: boolean;
}

export interface ExportHoshiArchiveInput {
  includeSessions?: boolean;
}

export interface ExportHoshiArchiveResult {
  filename: string;
  sizeBytes: number;
  bookCount: number;
  base64Zip: string;
}

export interface HoshiAndroidBookSyncItem {
  syncKey: string;
  hoshiTitle: string;
  matched: boolean;
  workUid: string | null;
  workTitle: string | null;
  unitUid: string | null;
  unitLabel: string | null;
  matchMethod: string | null;
  bookmarkAction: string;
  localCharCount: number | null;
  remoteCharCount: number | null;
  mergedCharCount: number | null;
  highlightsPulled: number;
  highlightsPushed: number;
  sasayakiAction: string;
  sessionsImported: number;
  sessionsExported: number;
  note: string | null;
}

export interface HoshiAndroidSyncReport {
  targetKind: HoshiAndroidTargetKind;
  direction: HoshiSyncDirection;
  dryRun: boolean;
  detectedLayout: string;
  scannedHoshiBooks: number;
  matchedBooks: number;
  unmatchedHoshiBooks: number;
  unitsUpdated: number;
  remoteBooksWritten: number;
  bookmarksPulled: number;
  bookmarksPushed: number;
  highlightsMerged: number;
  sasayakiSynced: number;
  sessionsImported: number;
  sessionsExported: number;
  syncedAtMs: number;
  items: HoshiAndroidBookSyncItem[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Webnovel EPUB Importer (Hameln & Shousetsuka ni Narou)
// ---------------------------------------------------------------------------

export type WebnovelProvider = "hameln" | "narou" | "narou18";

export interface WebnovelChapterEntry {
  number: number;
  title: string;
  url: string;
  arc: string | null;
  updatedAt: string | null;
}

export interface WebnovelInspectResult {
  provider: WebnovelProvider;
  novelId: string;
  canonicalUrl: string;
  title: string;
  author: string;
  description: string;
  chapterCount: number;
  status: string | null;
  isShortStory: boolean;
  chapters: WebnovelChapterEntry[];
  matchedWorkUid: string | null;
  matchedWorkTitle: string | null;
  existingChapterCount: number | null;
  existingIncludeNotes: boolean | null;
}

export interface WebnovelDownloadRequest {
  url: string;
  jobId?: string | null;
  workUid?: string | null;
  workTitle?: string | null;
  subcategory?: string | null;
  includeNotes: boolean;
}

export type WebnovelProgressStage =
  | "inspecting"
  | "awaiting_verification"
  | "downloading"
  | "building"
  | "importing"
  | "completed"
  | "failed"
  | "cancelled";

export interface WebnovelProgressEvent {
  jobId: string;
  stage: WebnovelProgressStage | string;
  current: number;
  total: number;
  chapterTitle: string | null;
  message: string | null;
  workUid: string | null;
  unitUid: string | null;
}

export interface WebnovelDownloadResult {
  jobId: string;
  workUid: string;
  unitUid: string;
  title: string;
  chaptersDownloaded: number;
  totalChapters: number;
  newChaptersAdded: number;
  createdWork: boolean;
}

export interface WebnovelCheckUpdateResult {
  workUid: string;
  provider: WebnovelProvider;
  novelId: string;
  canonicalUrl: string;
  localChapters: number;
  remoteChapters: number;
  newChaptersCount: number;
  latestChapterTitle: string | null;
  includeNotes: boolean;
}

export interface WebnovelUpdateRequest {
  workUid: string;
  jobId?: string | null;
  includeNotes?: boolean | null;
}

// ---------------------------------------------------------------------------
// Self-Hosted Media Servers (Jellyfin & Plex)
// ---------------------------------------------------------------------------

export type MediaServerKind = "jellyfin" | "plex";

export interface MediaServerSummary {
  uid: string;
  kind: MediaServerKind;
  name: string;
  baseUrl: string;
  userId: string | null;
  username: string | null;
  machineIdentifier: string | null;
  hasToken: boolean;
  syncProgressTwoWay: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SaveMediaServerInput {
  uid?: string | null;
  kind: MediaServerKind;
  name: string;
  baseUrl: string;
  token?: string | null;
  userId?: string | null;
  username?: string | null;
  machineIdentifier?: string | null;
  syncProgressTwoWay?: boolean;
}

export interface JellyfinSignInInput {
  existingUid?: string | null;
  name: string;
  baseUrl: string;
  username: string;
  password: string;
  syncProgressTwoWay?: boolean;
}

export interface JellyfinUserOption {
  id: string;
  name: string;
}

export interface ListJellyfinUsersInput {
  baseUrl: string;
  apiKey?: string | null;
  serverUid?: string | null;
}

export interface PlexPinStartResult {
  pinId: number;
  code: string;
  authUrl: string;
  expiresAt: string | null;
}

export interface PlexDiscoveredConnection {
  uri: string;
  local: boolean;
  relay: boolean;
}

export interface PlexDiscoveredServer {
  name: string;
  machineIdentifier: string;
  owned: boolean;
  connections: PlexDiscoveredConnection[];
}

export interface PlexPinPollResult {
  completed: boolean;
  expired: boolean;
  username: string | null;
  discoveredServers: PlexDiscoveredServer[];
}

export interface CompletePlexPinServerInput {
  pinId: number;
  existingUid?: string | null;
  name: string;
  baseUrl: string;
  machineIdentifier?: string | null;
  syncProgressTwoWay?: boolean;
}

export interface MediaServerTestResult {
  connected: boolean;
  serverName: string | null;
  serverVersion: string | null;
  userName: string | null;
  error: string | null;
}

export interface MediaServerLibrary {
  id: string;
  name: string;
  collectionType: string;
  itemCount: number | null;
}

export interface MediaServerSeries {
  id: string;
  serverUid: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  overview: string;
  episodeCount: number | null;
  hasPoster: boolean;
  providerIds: Record<string, string>;
  alreadyImportedWorkUid: string | null;
}

export interface MediaServerSeason {
  id: string;
  seasonNumber: number;
  title: string;
  episodeCount: number;
}

export interface MediaServerEpisode {
  id: string;
  serverUid: string;
  seriesId: string;
  seasonNumber: number;
  episodeNumber: number;
  numberLabel: string;
  title: string;
  overview: string;
  durationSeconds: number;
  watched: boolean;
  resumePositionSeconds: number;
  hasJapaneseTextSubs: boolean;
  alreadyImportedUnitUid: string | null;
}

export interface MediaServerSeriesDetail {
  series: MediaServerSeries;
  seasons: MediaServerSeason[];
  episodes: MediaServerEpisode[];
}

export interface ImportMediaServerSeriesInput {
  serverUid: string;
  seriesId: string;
  episodeIds?: string[];
  targetWorkUid?: string | null;
  subcategory?: string | null;
}

export interface ImportMediaServerSeriesResult {
  workUid: string;
  title: string;
  importedCount: number;
  updatedCount: number;
  firstUnitUid: string | null;
}

export interface RefreshMediaServerWorkResult {
  workUid: string;
  addedCount: number;
  updatedCount: number;
  totalEpisodes: number;
}

export interface MediaServerSubtitleTrackInfo {
  trackId: string;
  streamIndex: number;
  language: string | null;
  title: string | null;
  codec: string;
  isText: boolean;
  isExternal: boolean;
  isJapanese: boolean;
  downloadable: boolean;
}

export interface MediaServerPlaybackContext {
  unitUid: string;
  serverUid: string;
  serverKind: MediaServerKind;
  itemId: string;
  syncProgressTwoWay: boolean;
  remotePositionSeconds: number;
  remoteDurationSeconds: number;
  remoteWatched: boolean;
  remoteLastPlayedMs: number | null;
  subtitleTracks: MediaServerSubtitleTrackInfo[];
  autoFetchedSubtitles: VideoSubtitleTrack | null;
  subtitleNotice: string | null;
}

export interface ReportMediaServerProgressInput {
  unitUid: string;
  state: "playing" | "paused" | "stopped";
  positionSeconds: number;
  durationSeconds: number;
}

export interface FetchMediaServerSubtitleInput {
  unitUid: string;
  trackId: string;
}

export interface JimakuConfigSummary {
  hasApiKey: boolean;
  apiKeyHint: string | null;
  updatedAt: number | null;
}

export interface SaveJimakuConfigInput {
  apiKey?: string | null;
  clearApiKey?: boolean;
}

export interface TestJimakuConnectionInput {
  apiKey?: string | null;
}

export interface JimakuTestResult {
  ok: boolean;
  message: string;
}

export interface JimakuSearchInput {
  query?: string | null;
  anilistId?: number | null;
  anime?: boolean;
  movies?: boolean;
  tv?: boolean;
}

export interface JimakuEntryFlags {
  anime: boolean;
  movie: boolean;
  unverified: boolean;
  external: boolean;
  adult: boolean;
}

export interface JimakuEntry {
  id: number;
  name: string;
  englishName: string | null;
  japaneseName: string | null;
  anilistId: number | null;
  flags: JimakuEntryFlags;
  lastModified: string | null;
}

export interface JimakuFile {
  url: string;
  name: string;
  size: number;
  lastModified: string | null;
  extension: string;
  isArchive: boolean;
}

export interface JimakuArchiveEntry {
  memberPath: string;
  displayName: string;
  extension: string;
  size: number;
}

export interface JimakuArchivePreview {
  archiveName: string;
  entries: JimakuArchiveEntry[];
}

export interface JimakuInspectArchiveInput {
  fileUrl: string;
  fileName: string;
}

export type SubtitleSlot = "primary" | "secondary";

export interface JimakuDownloadSubtitleInput {
  unitUid: string;
  fileUrl: string;
  fileName: string;
  archiveMember?: string | null;
  slot?: SubtitleSlot;
}

export interface MpvPluginsConfig {
  enabled: boolean;
  allowMpvOsd: boolean;
  forwardUnboundKeys: boolean;
  disabledPlugins: string[];
}

export interface UpdateMpvPluginsConfigInput {
  enabled?: boolean;
  allowMpvOsd?: boolean;
  forwardUnboundKeys?: boolean;
}

export interface MpvHostToolStatus {
  name: string;
  available: boolean;
  version: string | null;
}

export interface MpvPluginInfo {
  id: string;
  name: string;
  curated: boolean;
  installed: boolean;
  enabled: boolean;
  description: string;
  repo: string | null;
  homepageUrl: string | null;
  entryPath: string | null;
  scriptOptName: string;
  hasScriptOpt: boolean;
  requiredTool: string | null;
  requiredToolAvailable: boolean | null;
  defaultKeybinding: string | null;
}

export interface MpvPluginsOverview {
  config: MpvPluginsConfig;
  mpvConfigDir: string;
  scriptsDir: string;
  scriptOptsDir: string;
  hostTools: MpvHostToolStatus[];
  plugins: MpvPluginInfo[];
}

export interface MpvScriptOptFile {
  name: string;
  path: string;
  exists: boolean;
  content: string;
}

export interface SaveMpvScriptOptInput {
  name: string;
  content: string;
}

// ---------------------------------------------------------------------------
// Kyaru Connect (Direct Device-to-Device Sync, Streaming & Dictionary Bridge)
// ---------------------------------------------------------------------------

export type ConnectRole = "off" | "host" | "client";
export type ConnectRouteTier = "lan" | "overlay" | "public";
export type ConnectDictionaryMode = "auto_fallback" | "prefer_host" | "off";
export type ConnectVideoQuality = "original" | "720p" | "480p";
export type ConnectPairRequestStatus =
  | "pending"
  | "approved"
  | "pin_required"
  | "denied"
  | "completed"
  | "expired";

export interface ConnectAddressCandidate {
  url: string;
  tier: ConnectRouteTier;
  label: string;
}

export interface PairedClientSummary {
  deviceId: string;
  deviceName: string;
  platform: string;
  pairedAtMs: number;
  lastSeenAtMs: number | null;
  lastIp: string | null;
}

export interface PairedHostSummary {
  hostId: string;
  deviceName: string;
  certFingerprint: string;
  addresses: ConnectAddressCandidate[];
  activeRouteUrl: string | null;
  activeRouteTier: ConnectRouteTier | null;
  pairedAtMs: number;
  lastSyncedAtMs: number | null;
  ffmpegAvailable: boolean;
}

export interface DiscoveredLanHost {
  hostId: string;
  deviceName: string;
  shortFingerprint: string;
  url: string;
  port: number;
  discoveredAtMs: number;
}

export interface PairingTicketInfo {
  ticketId: string;
  pairingUri: string;
  expiresAtMs: number;
  hostId: string;
  deviceName: string;
  certFingerprint: string;
  addresses: ConnectAddressCandidate[];
}

export interface PendingPairingRequest {
  requestId: string;
  clientDeviceId: string;
  clientDeviceName: string;
  clientPlatform: string;
  remoteIp: string;
  isLan: boolean;
  requiresPin: boolean;
  pinCode: string | null;
  status: ConnectPairRequestStatus;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface ConnectConfig {
  role: ConnectRole;
  deviceName: string;
  hostPort: number;
  publicUrls: string[];
  activeHostId: string | null;
  mediaPolicy: SyncMediaPolicy;
  dictionaryMode: ConnectDictionaryMode;
  videoQuality: ConnectVideoQuality;
  heartbeatSeconds: number;
  syncPreferences: boolean;
  syncMediaServers: boolean;
  syncJimaku: boolean;
}

export type ConnectConfigUpdate = Partial<ConnectConfig>;

export interface ConnectStatus {
  config: ConnectConfig;
  deviceId: string;
  hostRunning: boolean;
  hostId: string;
  hostCertFingerprint: string;
  hostBindAddr: string | null;
  hostAddresses: ConnectAddressCandidate[];
  ffmpegAvailable: boolean;
  pairedClients: PairedClientSummary[];
  pendingPairingRequests: PendingPairingRequest[];
  savedHosts: PairedHostSummary[];
  activeHost: PairedHostSummary | null;
  activeRouteUrl: string | null;
  activeRouteTier: ConnectRouteTier | null;
  hostReachable: boolean;
  syncInProgress: boolean;
  lastSyncAtMs: number | null;
  lastError: string | null;
}

export interface ConnectPairRequestInput {
  hostUrl: string;
}

export interface ConnectPairRequestResult {
  requestId: string;
  hostId: string;
  hostName: string;
  certFingerprint: string;
  certChanged: boolean;
  status: ConnectPairRequestStatus;
  requiresPin: boolean;
  host?: PairedHostSummary | null;
}

export interface ConnectCompletePinInput {
  hostUrl: string;
  requestId: string;
  pin: string;
}

export interface ConnectPairingUriInput {
  pairingUri: string;
}

export interface ConnectApprovePairingInput {
  requestId: string;
  approve: boolean;
}

export interface ConnectDictLookupRequestEvent {
  requestId: string;
  text: string;
  scanLength: number;
}

export interface ConnectDictLookupResponseInput {
  requestId: string;
  response: DictionaryLookupResponse | null;
  error: string | null;
}

export interface DownloadConnectVideoResult {
  unitUid: string;
  mediaAssetUri: string;
  subtitleAssetUri: string | null;
  bytesDownloaded: number;
}

// =========================================================================
// Play — Game Hooking, On-Demand Engine Manager & Workbench (M9a)
// =========================================================================

export type HookEngineKind = "luna" | "agent" | "ocr" | "websocket" | "clipboard";

export type GameLauncherKind =
  | "native"
  | "wine"
  | "proton"
  | "steam"
  | "emulator";

export type EnginePackageId =
  | "luna_hook"
  | "textractor"
  | "frida_native"
  | "frida_wine"
  | "agent_scripts"
  | "ocr_paddle"
  | "ocr_vocr6"
  | "ocr_meiki";

export type PlaySessionPhase = "idle" | "starting" | "attached" | "error";

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CaptureSourceKind = "window" | "display";

export type CapturePermission =
  | "granted"
  | "promptOnSelect"
  | "denied"
  | "unsupported";

export interface CaptureCapabilities {
  backend: string;
  enumeration: boolean;
  systemPickerRequired: boolean;
  retainedSession: boolean;
}

export interface CaptureStatusOverview {
  capabilities: CaptureCapabilities;
  permission: CapturePermission;
  lastError: string | null;
}

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureSourceInfo {
  id: string;
  kind: CaptureSourceKind;
  title: string;
  appName: string | null;
  pid: number | null;
  bounds: CaptureRect | null;
  onScreen: boolean | null;
  backend: string;
}

export interface CaptureRequest {
  sourceId: string;
  crop?: NormalizedRect | null;
  binarize?: boolean;
}

export interface CapturePreviewSnapshot {
  frameId: number;
  sourceId: string;
  width: number;
  height: number;
  fullWidth: number;
  fullHeight: number;
  cropPixels: [number, number, number, number];
  capturedAtMs: number;
  totalMs: number;
}

export interface MatchedAgentScript {
  path: string;
  fileName: string;
  title: string;
  platform: string | null;
  custom: boolean;
  matchedBy: string;
}

export interface HookVia {
  app: string;
  auto: boolean;
}

export interface HookTargetInfo {
  sourceId: string;
  hookable: boolean;
  pid: number | null;
  bits: number | null;
  exe: string | null;
  emulator: boolean;
  reason: string | null;
  agent: MatchedAgentScript | null;
  via: HookVia | null;
  matchedWorkUid?: string | null;
}

export interface HookProcessChoice {
  pid: number;
  name: string;
  exe: string;
  bits: number;
  wine: boolean;
  emulatorPlatform: string | null;
}

export interface HookProcessesResponse {
  window: string | null;
  windowExe: string | null;
  processes: HookProcessChoice[];
}

export interface TextReplacementRule {
  id: string;
  pattern: string;
  replacement: string;
  isRegex: boolean;
  enabled: boolean;
  builtin?: string | null;
}

export type TextTone = "light" | "dark";

export interface BoxSurface {
  topHex: string;
  bottomHex: string;
  textTone: TextTone;
}

export interface OcrLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  surface?: BoxSurface | null;
}

export interface OcrBlock {
  text: string;
  lines: OcrLine[];
  bbox: [number, number, number, number];
  area: number;
  surface?: BoxSurface | null;
}

export type OcrEngineId =
  | "google_lens"
  | "paddle_ocr"
  | "meiki_ocr"
  | "manga_ocr"
  | "vocr6"
  | "screen_ai"
  | "one_ocr"
  | "live_text";

export type OcrModelEngineId =
  | "onnxruntime"
  | "meikiocr"
  | "ppocr"
  | "mangaocr"
  | "vocr"
  | "screenai";

export type OcrModelState =
  | "absent"
  | "downloading"
  | "paused"
  | "failed"
  | "verifying"
  | "ready";

export interface OcrModelStatus {
  engine: OcrModelEngineId | string;
  name: string;
  state: OcrModelState | string;
  source: string | null;
  file: string | null;
  receivedBytes: number | null;
  totalBytes: number | null;
  overallReceived: number;
  overallTotal: number;
  message: string | null;
}

export interface OcrEngineInfo {
  id: OcrEngineId;
  name: string;
  description: string;
  bestFor: string;
  runsLocally: boolean;
  installed: boolean;
  downloadSizeLabel: string;
  packageId: EnginePackageId | null;
  platformSupported: boolean;
}

export interface OcrSettings {
  activeEngine: OcrEngineId;
  autoOcrWatcher: string;
  adaptivePolling: boolean;
  settleReadings: number;
  maxWaitMs: number;
  minIntervalMs: number;
  basePollMs: number;
  filterFurigana: boolean;
  furiganaStrength: number;
  groupTextRegions: boolean;
  binarize: boolean;
  perSourceCrops: Record<string, NormalizedRect>;
}

export interface OcrAutoStatus {
  enabled: boolean;
  state: "idle" | "watching" | "settling" | "scanning" | "paused_error" | string;
  sourceId: string | null;
  watcherName: string;
  consecutiveErrors: number;
  lastScanMs: number | null;
  lastError: string | null;
  lastActivity: string | null;
}

export interface OcrOverviewSnapshot {
  engines: OcrEngineInfo[];
  settings: OcrSettings;
  autoStatus: OcrAutoStatus;
}

export interface OcrScanResult {
  engine: OcrEngineId;
  lines: OcrLine[];
  blocks: OcrBlock[];
  emittedLine: PlayLineEvent | null;
  cached: boolean;
  elapsedMs: number;
}

export interface ThreadPickResult {
  key: string;
  score: number;
  matchedChars: number;
  effectiveChars: number;
  inLargestBlock: boolean;
}

export interface HookSignature {
  hookcode: string;
  ctxLow16: number;
  ctx2Low16: number;
}

export interface GameLaunchProfile {
  workUid: string;
  exePath: string;
  workingDir: string;
  launcherKind: GameLauncherKind;
  managedPrefix?: string | null;
  winePrefix: string | null;
  protonPath: string | null;
  steamAppId: string | null;
  launchArgs: string[];
  preLaunchArgs?: string;
  envVars?: Record<string, string>;
  dllOverrides?: Record<string, string>;
  gamescopeParams?: string;
  umuGameid?: string;
  umuStore?: string;
  disableNetwork?: boolean;
  preLaunchScript?: string;
  preLaunchScriptWait?: boolean;
  exitScript?: string;
  registryKey?: string;
  emulatorPlatform?: EmulatorPlatform | null;
  pc98?: Pc98Overrides;
  preferredEngine: HookEngineKind;
  savedHookSignature: HookSignature | null;
  manualHcode: string | null;
  agentScriptPath: string | null;
  websocketUrl: string | null;
  revisionWindowMs: number;
  codepage: number;
  autoAttach: boolean;
  gamescopeUpscale: boolean;
  localeEmulator: boolean;
  ocrRegionNorm: NormalizedRect | null;
  ocrBinarize: boolean;
  lastPlayedAtMs: number | null;
  updatedAtMs: number;
}

export interface SaveGameProfileInput {
  workUid: string;
  exePath?: string;
  workingDir?: string;
  launcherKind?: GameLauncherKind;
  managedPrefix?: string | null;
  winePrefix?: string | null;
  protonPath?: string | null;
  steamAppId?: string | null;
  launchArgs?: string[];
  preLaunchArgs?: string;
  envVars?: Record<string, string>;
  dllOverrides?: Record<string, string>;
  gamescopeParams?: string;
  umuGameid?: string;
  umuStore?: string;
  disableNetwork?: boolean;
  preLaunchScript?: string;
  preLaunchScriptWait?: boolean;
  exitScript?: string;
  registryKey?: string;
  emulatorPlatform?: EmulatorPlatform | null;
  pc98?: Pc98Overrides;
  preferredEngine?: HookEngineKind;
  savedHookSignature?: HookSignature | null;
  manualHcode?: string | null;
  agentScriptPath?: string | null;
  websocketUrl?: string | null;
  revisionWindowMs?: number;
  codepage?: number;
  autoAttach?: boolean;
  gamescopeUpscale?: boolean;
  localeEmulator?: boolean;
  ocrRegionNorm?: NormalizedRect | null;
  ocrBinarize?: boolean;
}

export interface PlayShelfGame {
  workUid: string;
  title: string;
  variant: string;
  subcategory: string;
  trackingStatus: string;
  coverBlobSha256: string | null;
  isNsfw?: boolean;
  profile: GameLaunchProfile | null;
  bound: boolean;
  lastPlayedAtMs: number | null;
}

export type EnvPresetScope = "both" | "wine" | "proton";

export interface EnvPreset {
  key: string;
  value: string;
  description: string;
  scope: EnvPresetScope;
  builtin: boolean;
}

export interface LaunchLogEntry {
  timestamp: string;
  stream: string;
  line: string;
}

export interface GameLaunchLogEvent extends LaunchLogEntry {
  workUid: string;
}

export interface LaunchCommandPreview {
  commandLine: string;
  argv: string[];
  workingDir: string;
  effectiveEnv: [string, string][];
  warnings: string[];
}

export interface LaunchGameResult {
  workUid: string;
  pid: number;
  hookedPid: number | null;
  commandLine: string;
  warnings: string[];
}

export interface RuntimeSettings {
  wineRunnersDir: string;
  protonRunnersDir: string;
  prefixesDir: string;
  fontFolder: string;
  gamescopeDefaultParams: string;
}

export interface ResolvedRuntimePaths {
  wineRunnersDir: string;
  protonRunnersDir: string;
  prefixesDir: string;
  codecsCacheDir: string;
  dxvkCacheDir: string;
  fontFolder: string;
}

export interface DependencyCheck {
  name: string;
  available: boolean;
  path: string | null;
  requiredFor: string;
}

export interface SystemDependencyStatus {
  dependencies: DependencyCheck[];
  isLinux: boolean;
  isHyprland: boolean;
}

export type RunnerSource =
  | "proton_ge"
  | "proton_salkim"
  | "proton_cachyos"
  | "wine_kron4ek";

export type RunnerKind = "wine" | "proton";

export type ArchiveFormat = "tar_gz" | "tar_xz";

export type ChecksumKind = "sha512_file" | "sha256_manifest";

export interface RunnerAssetVariant {
  id: string;
  label: string;
  assetName: string;
  downloadUrl: string;
  sizeBytes: number;
  format: ArchiveFormat;
  checksumUrl: string | null;
  checksumKind: ChecksumKind | null;
}

export interface RunnerRelease {
  source: RunnerSource;
  kind: RunnerKind;
  tag: string;
  name: string;
  publishedAt: string;
  prerelease: boolean;
  htmlUrl: string;
  variants: RunnerAssetVariant[];
}

export interface InstalledRunner {
  name: string;
  path: string;
  kind: RunnerKind;
  sourceHint: RunnerSource | null;
  isWow64: boolean;
  usedByPrefixes: string[];
}

export interface DownloadRunnerRequest {
  source: RunnerSource;
  tag: string;
  variant: RunnerAssetVariant;
}

export type PrefixArch = "win64" | "win32";

export interface PrefixRecord {
  name: string;
  path: string;
  runnerPath: string;
  runnerType: RunnerKind;
  arch: PrefixArch;
  codecs: string[];
  winetricks: string[];
  fontsLinked: boolean;
  dpiScaled: boolean;
  waylandDriver: boolean;
  dxvkInstalled: boolean;
  updatedAt: string;
}

export interface PrefixView extends PrefixRecord {
  existsOnDisk: boolean;
  runnerName: string;
  runnerValid: boolean;
  usedByGames: string[];
}

export interface CreatePrefixRequest {
  name: string;
  runnerPath: string;
  arch: PrefixArch;
  codecs: string[];
  winetricks: string[];
  linkFonts: boolean;
  dpiScaled: boolean;
  waylandDriver: boolean;
  installDxvk: boolean;
}

export interface EditPrefixRequest {
  name: string;
  runnerPath?: string | null;
  addCodecs: string[];
  addWinetricks: string[];
  linkFonts?: boolean | null;
  dpiScaled?: boolean | null;
  waylandDriver?: boolean | null;
  installDxvk?: boolean | null;
}

export type PrefixUtility =
  | { type: "winecfg" }
  | { type: "regedit" }
  | { type: "taskmgr" }
  | { type: "custom_exe"; value: string };

export interface CodecInfo {
  id: string;
  name: string;
  description: string;
}

export interface WinetrickPreset {
  id: string;
  name: string;
  description: string;
}

export type RuntimeTaskEvent =
  | { kind: "started"; taskId: string; title: string; steps: string[] }
  | {
      kind: "progress";
      taskId: string;
      stepIndex: number;
      stepLabel: string;
      percent: number;
      detail: string;
    }
  | { kind: "log"; taskId: string; level: string; line: string }
  | {
      kind: "finished";
      taskId: string;
      success: boolean;
      error: string | null;
    };

export type DiscordPresenceMode = "none" | "in_game" | "all";

export interface DiscordPresenceSettings {
  mode: DiscordPresenceMode;
  disableOnNsfw: boolean;
  showChars: boolean;
}

export interface DiscordActivityPayload {
  title: string;
  isNsfw?: boolean;
  charsRead?: number | null;
  startedAtSecs?: number | null;
}

export interface DesktopQolSettings {
  discord: DiscordPresenceSettings;
  blurNsfwCovers: boolean;
  minimizeToTrayOnClose: boolean;
}

export type EmulatorPlatform =
  | "psx"
  | "ps2"
  | "ps3"
  | "psp"
  | "switch"
  | "three_ds"
  | "nds"
  | "ps_vita"
  | "pc98";

export interface Pc98Overrides {
  model: string;
  baseClock: string;
  cpuMultiplier: string;
  ramSize: string;
  soundBoard: string;
  gdc: string;
}

export interface EmulatorConfigEntry {
  path: string;
  args: string;
}

export interface Pc98EmulatorConfig {
  retroarchPath: string;
  corePath: string;
  systemPath: string;
  args: string;
}

export interface EmulatorsSettings {
  psx: EmulatorConfigEntry;
  ps2: EmulatorConfigEntry;
  ps3: EmulatorConfigEntry;
  psp: EmulatorConfigEntry;
  switch: EmulatorConfigEntry;
  threeDs: EmulatorConfigEntry;
  nds: EmulatorConfigEntry;
  psVita: EmulatorConfigEntry;
  pc98: Pc98EmulatorConfig;
}

export interface Pc98BiosStatus {
  resolvedSystemDir: string;
  np2kaiDir: string;
  foundFiles: string[];
  missingFiles: string[];
}

export interface DetectedRegistryKey {
  keyPath: string;
  hive: string;
  score: number;
  reason: string;
}

export interface PrefixMigrationRequest {
  workUid: string;
  sourcePrefix: string;
  targetPrefix: string;
  copyRegistry: boolean;
  registryKey?: string | null;
  copySavedata: boolean;
  extraSavedataPaths: string[];
  updateGameTarget: boolean;
}

export interface PrefixMigrationResult {
  registryCopied: boolean;
  registryKeyUsed: string | null;
  filesCopied: number;
  dirsMapped: string[];
  warnings: string[];
}

export type ExportFormat = "kyaru_play" | "tadoku_hypr" | "lvnm";

export interface ExportSummary {
  path: string;
  format: ExportFormat;
  includedPrefix: boolean;
}

export type ParsedConfigSource =
  | "kyaru_v1_game"
  | "tadoku_v1_game"
  | "tadoku_v1_prefix"
  | "lvnm_game"
  | "lvnm_prefix";

export interface ConfigImportPreview {
  sourceFormat: ParsedConfigSource;
  hasGame: boolean;
  hasPrefix: boolean;
  exportedAt: string | null;
  game: { title: string } | null;
  prefix: { name: string; runner: string } | null;
  prefixExistsLocally: boolean;
  matchedRunnerPath: string | null;
  warnings: string[];
}

export interface ImportGameConfigRequest {
  filePath: string;
  workUid: string;
  exePath?: string | null;
  targetPrefixName?: string | null;
  allowPreLaunchWrappers: boolean;
}

export type SavedataMode = "folders" | "files";

export interface SavedataFolder {
  path: string;
  excluded: string[];
  sourceId: string;
}

export interface GameSavedataConfig {
  version: number;
  mode: SavedataMode;
  folders: SavedataFolder[];
  syncEnabled: boolean;
  autoSyncOnExit: boolean;
}

export type ConflictResolution = "defer" | "prefer_local" | "prefer_remote";

export interface SyncConflict {
  relPath: string;
  localMtime: number;
  remoteMtime: number;
}

export interface DetectedSavedataCandidate {
  path: string;
  reason: string;
  score: number;
}

export interface SavedataSyncResult {
  workUid: string;
  uploaded: string[];
  downloaded: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  skipped: string[];
  deferredConflicts: SyncConflict[];
  syncedAt: string;
}

export type PackageInstallSource =
  | "builtin"
  | "user_override"
  | "not_installed";

export interface EnginePackageStatus {
  id: EnginePackageId;
  name: string;
  license: string;
  installed: boolean;
  source: PackageInstallSource;
  bundledAvailable: boolean;
  version: string | null;
  pinnedVersion: string;
  installDir: string;
  hasRollback: boolean;
  fileCount: number;
  installedAtMs: number | null;
}

export interface EngineDownloadProgressEvent {
  packageId: EnginePackageId;
  phase: string;
  downloadedBytes: number;
  totalBytes: number | null;
  message: string | null;
}

export interface HookEnginesOverview {
  packages: EnginePackageStatus[];
  helperAvailable: boolean;
  helperPath: string | null;
  activeSessionBlocksUpdates: boolean;
}

export interface RunningGameProcess {
  pid: number;
  ppid: number;
  name: string;
  exePath: string | null;
  bits: number | null;
  isWine: boolean;
  winePrefix: string | null;
  emulatorPlatform: string | null;
}

export interface AgentScriptEntry {
  path: string;
  fileName: string;
  title: string;
  platform: string | null;
  custom: boolean;
  score: number;
}

export interface PlayHookThread {
  key: string;
  pid: number;
  name: string;
  hookcode: string;
  ctxLow16: number;
  ctx2Low16: number;
  latestText: string;
  sampleCount: number;
  likelyNoise: boolean;
  hasJapanese: boolean;
  updatedAtMs: number;
}

export interface PlayLineEvent {
  lineId: string;
  workUid: string | null;
  threadKey: string;
  text: string;
  source: string;
  timestampMs: number;
}

export interface PlaySessionSnapshot {
  generation: number;
  phase: PlaySessionPhase;
  workUid: string | null;
  workTitle: string | null;
  engine: HookEngineKind | null;
  pid: number | null;
  selectedThreadKey: string | null;
  threads: PlayHookThread[];
  recentLines: PlayLineEvent[];
  preloadedModules: string[];
  statusMessage: string | null;
  lastError: string | null;
  signatureAutoSaved: boolean;
  captureSourceId: string | null;
  ocrRegionNorm: NormalizedRect | null;
  ocrBinarize: boolean;
  witnessVouchedAtMs: number | null;
  witnessMissedClicks: number;
  autoPickNote: string | null;
  selectedBy: string | null;
  matchedAgent: MatchedAgentScript | null;
}

export interface StartPlayHookInput {
  workUid?: string | null;
  engine?: HookEngineKind;
  pid?: number | null;
  bits?: number | null;
  agentScriptPath?: string | null;
  manualHcode?: string | null;
  websocketUrl?: string | null;
  revisionWindowMs?: number;
  codepage?: number;
  captureSourceId?: string | null;
  ocrRegionNorm?: NormalizedRect | null;
  ocrBinarize?: boolean;
}

export type OverlayMode = "floating_card" | "in_place_aligned";
export type GamepadMode = "game" | "lookup";
export type ShowCardMode = "always" | "while_holding_lookup" | "never";
export type CardLook = "theme" | "light" | "dark" | "blend" | "transparent";
export type RepeatHandling = "auto" | "off" | "fixed_2" | "fixed_3" | "fixed_4";
export type TextSourceMode = "ocr" | "hook" | "clipboard" | "websocket";

export interface TexthookerDefaults {
  showCard: ShowCardMode;
  cardLook: CardLook;
  autoAlign: boolean;
  textSize: "small" | "medium" | "large" | "larger";
  backgroundOpacity: number;
  hookAutomatically: boolean;
  agentScripts: boolean;
  customScripts: boolean;
  lineDelayMs: number;
  separateSpeakerNames: boolean;
  repeatedCharacters: RepeatHandling;
  joinSplitLines: boolean;
  removeScriptCodes: boolean;
  ocrOtherText: boolean;
  autoOcrOtherText: boolean;
  showOcrInLog: boolean;
}

export interface PerGameTexthookerSettings {
  appKey: string;
  displayName: string;
  textMode: TextSourceMode;
  customHookProcess: string | null;
  rememberedThreadKey: string | null;
  hookCodes: string[];
  replacements: TextReplacementRule[];
  overrides: Record<string, unknown>;
  cardRectNorm?: NormalizedRect | null;
}

export interface TexthookerSettingsSnapshot {
  defaults: TexthookerDefaults;
  perGame: Record<string, PerGameTexthookerSettings>;
}

export type OverlayVocabMarkKind = "lookup_leech" | "lapsed_anki" | "glossary";

export interface OverlayVocabMark {
  term: string;
  reading?: string | null;
  kind: OverlayVocabMarkKind;
  count?: number | null;
}

export type LookupKey =
  | "shift"
  | "ctrl"
  | "alt"
  | "meta"
  | "mouse_middle"
  | "mouse_back"
  | "mouse_forward";

export interface OverlayPixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayPointerEvent {
  x: number;
  y: number;
  lookupKeyHeld: boolean;
  hovering: boolean;
  buttonDown: boolean;
}

export type GamepadFamily = "xbox" | "playstation" | "nintendo" | "steam_deck";

export type GamepadButton =
  | "a"
  | "b"
  | "x"
  | "y"
  | "lb"
  | "rb"
  | "lt"
  | "rt"
  | "ls"
  | "rs"
  | "dpad_up"
  | "dpad_down"
  | "dpad_left"
  | "dpad_right"
  | "view"
  | "menu"
  | "l4"
  | "r4"
  | "l5"
  | "r5"
  | "touchpad";

export type GameModeStyle = "popup" | "fullscreen";

export type RadialSlotId =
  | "scan"
  | "read_along"
  | "auto_ocr"
  | "text_hooker"
  | "recent_text"
  | "mine_latest"
  | "pause_game"
  | "pause_and_scan"
  | "pause_and_read_along"
  | "show_kyaru"
  | "settings";

export interface RadialMenuConfig {
  slots: RadialSlotId[];
  baseColor: string;
  accentColor: string;
  opacity: number;
  shortcuts?: Partial<Record<RadialSlotId, string>>;
}

export interface PlayGamepadConfig {
  enabled: boolean;
  menuChord: GamepadButton[];
  steamDeckMenuButton: GamepadButton | null;
  keyboardFallback: string;
  lookupGamepadButton: GamepadButton | null;
  scanAfterButtonPress: boolean;
  scanTriggerButton: GamepadButton | null;
  scanAfterDelayMs: number;
  familyOverride: GamepadFamily | null;
  deadzone: number;
}

export type PlayGamepadEventKind =
  | "button_down"
  | "button_up"
  | "stick_move"
  | "chord_triggered"
  | "lookup_hold_change"
  | "scan_after_press"
  | "device_connected"
  | "device_disconnected";

export interface StickAxis {
  x: number;
  y: number;
}

export interface PlayGamepadDevice {
  id: string;
  name: string;
  vendorId: number;
  productId: number;
  family: GamepadFamily;
  backend: string;
  connected: boolean;
}

export interface PlayGamepadStatus {
  supported: boolean;
  running: boolean;
  devices: PlayGamepadDevice[];
  activeFamily: GamepadFamily;
  pressedButtons: GamepadButton[];
  leftStick: StickAxis;
  rightStick: StickAxis;
  lastEventAtMs: number | null;
}

export interface PlayGamepadEvent {
  kind: PlayGamepadEventKind;
  deviceId: string;
  deviceName: string;
  family: GamepadFamily;
  button?: GamepadButton | null;
  pressedButtons: GamepadButton[];
  leftStick: StickAxis;
  rightStick: StickAxis;
  lookupHeld: boolean;
  timestampMs: number;
}

export interface OverlayConfig {
  mode: OverlayMode;
  opacity: number;
  fontSizePx: number;
  maxWidthPx: number;
  clickThrough: boolean;
  autoPauseOnLookup: boolean;
  showFurigana: boolean;
  gamepadMode: GamepadMode;
  cardRectNorm: NormalizedRect;
  showCard?: ShowCardMode;
  cardLook?: CardLook;
  ocrLook?: CardLook;
  highlightColor?: string;
  highlightOpacity?: number;
  outlineLookedUpWord?: boolean;
  dictionaryOpacity?: number;
  groupTextRegions?: boolean;
  debugOverlay?: boolean;
  showVocabMarks?: boolean;
  autoAlign?: boolean;
  separateSpeakerNames?: boolean;
  excludeFromCapture?: boolean;
  lookupKey?: LookupKey;
  hoverLookup?: boolean;
  hoverDelayMs?: number;
  showHintBar?: boolean;
  keepCursorVisible?: boolean;
  gameModeStyle?: GameModeStyle;
  showReadAlongBar?: boolean;
  gamepad?: PlayGamepadConfig;
  radialMenu?: RadialMenuConfig;
}

export interface UpdateOverlayConfigInput {
  mode?: OverlayMode;
  opacity?: number;
  fontSizePx?: number;
  maxWidthPx?: number;
  clickThrough?: boolean;
  autoPauseOnLookup?: boolean;
  showFurigana?: boolean;
  gamepadMode?: GamepadMode;
  cardRectNorm?: NormalizedRect;
  showCard?: ShowCardMode;
  cardLook?: CardLook;
  ocrLook?: CardLook;
  highlightColor?: string;
  highlightOpacity?: number;
  outlineLookedUpWord?: boolean;
  dictionaryOpacity?: number;
  groupTextRegions?: boolean;
  debugOverlay?: boolean;
  showVocabMarks?: boolean;
  autoAlign?: boolean;
  separateSpeakerNames?: boolean;
  excludeFromCapture?: boolean;
  lookupKey?: LookupKey;
  hoverLookup?: boolean;
  hoverDelayMs?: number;
  showHintBar?: boolean;
  keepCursorVisible?: boolean;
  gameModeStyle?: GameModeStyle;
  showReadAlongBar?: boolean;
  gamepad?: PlayGamepadConfig;
  radialMenu?: RadialMenuConfig;
}

export interface GlyphAlignmentSpan {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  sourceLineIndex: number;
  surface?: BoxSurface | null;
}

export interface OverlayPlatformStatus {
  os: string;
  compositor: string;
  layerShellAvailable: boolean;
  gamescopeDetected: boolean;
  nonActivatingSupported: boolean;
  shiftGateSupported?: boolean;
  mouseButtonGateSupported?: boolean;
  windowTitle: string;
  overlaySupported: boolean;
  nativeWindowActive: boolean;
  excludeFromCapture: boolean;
  bounds: CaptureRect | null;
}

export type PauseReason = "lookup" | "radial_menu" | "crop_editor" | "manual";

export interface PauseStatusSnapshot {
  paused: boolean;
  supported: boolean;
  targetPid: number | null;
  suspendedPids: number[];
  activeReasons: PauseReason[];
  notice: string | null;
  recoveredPids: number[];
  corkedAudio: boolean;
  pausedSinceMs: number | null;
}

export interface OverlayStateSnapshot {
  visible: boolean;
  config: OverlayConfig;
  currentLineId: string | null;
  currentText: string;
  currentSpeaker?: string | null;
  activeAppKey?: string | null;
  activeWorkUid?: string | null;
  textSourceMode?: TextSourceMode;
  ocrOtherText?: boolean;
  alignedSpans: GlyphAlignmentSpan[];
  ocrLines?: OcrLine[];
  ocrBlocks?: OcrBlock[];
  ocrEngine?: OcrEngineId | null;
  ocrScanning?: boolean;
  ocrFrameWidth?: number | null;
  ocrFrameHeight?: number | null;
  ocrCropNorm?: NormalizedRect | null;
  lookupPaused: boolean;
  pauseStatus?: PauseStatusSnapshot;
  gamescopeLeaseUntilMs: number | null;
  platform: OverlayPlatformStatus;
}

export interface LineSnapshotEntry {
  lineId: string;
  workUid: string | null;
  threadKey: string;
  text: string;
  source: string;
  timestampMs: number;
  hasScreenshot: boolean;
  hasAudio: boolean;
  audioDurationMs: number;
  screenshotDataUrl?: string;
  audioWavBase64?: string;
}

export interface MinePlayLineInput {
  lineId?: string | null;
  expression?: string | null;
  reading?: string | null;
  ankiNoteId?: number | null;
  includeAudio?: boolean;
  includeScreenshot?: boolean;
}

export interface MinePlayLineResult {
  lineId: string;
  workUid: string | null;
  sentence: string;
  expression: string | null;
  reading: string | null;
  hasAudio: boolean;
  audioDurationMs: number;
  hasScreenshot: boolean;
  audioWavBase64?: string;
  screenshotDataUrl?: string;
  telemetryRecorded: boolean;
  minedAtMs: number;
}

export type RemotePlayTransport = "webrtc" | "tls_ws_h264";
export type RemotePlayInputPolicy = "window_only" | "bring_to_front";
export type RemotePlayQuality =
  | "low_720p30"
  | "balanced_720p60"
  | "high_1080p60";

export interface RemotePlayEncoderInfo {
  codec: string;
  hardwareAccelerated: boolean;
  ffmpegAvailable: boolean;
}

export interface RemotePlayCatalogItem {
  workUid: string;
  title: string;
  variant: string;
  subcategory: string;
  coverBlobSha256: string | null;
  preferredEngine: HookEngineKind;
  bound: boolean;
  lastPlayedAtMs: number | null;
}

export interface StartRemotePlayInput {
  workUid?: string | null;
  workTitle?: string | null;
  quality?: RemotePlayQuality;
  preferredTransport?: RemotePlayTransport;
  inputPolicy?: RemotePlayInputPolicy;
}

export type RemotePlayInputEvent =
  | { kind: "tap"; xNorm: number; yNorm: number; button?: string }
  | { kind: "move"; xNorm: number; yNorm: number }
  | { kind: "scroll"; dx: number; dy: number }
  | { kind: "key"; key: string; down: boolean }
  | { kind: "gamepad_button"; button: string; down: boolean }
  | { kind: "gamepad_axis"; axis: string; value: number }
  | { kind: "advance_line" };

export interface RemotePlaySessionState {
  active: boolean;
  sessionId: string | null;
  workUid: string | null;
  workTitle: string | null;
  transport: RemotePlayTransport;
  quality: RemotePlayQuality;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  inputPolicy: RemotePlayInputPolicy;
  encoder: RemotePlayEncoderInfo;
  clientDeviceId: string | null;
  startedAtMs: number | null;
  inputEventsReceived: number;
  fallbackReason: string | null;
}



export interface DuplicateWorkGroupPreview {
  normalizedTitle: string;
  variant: string;
  category: string;
  keepWorkUid: string;
  keepTitle: string;
  mergeWorkUids: string[];
  mergeTitles: string[];
}

export interface DuplicateSessionSample {
  workTitle: string;
  anchorDate: string;
  duplicateCount: number;
  charactersRead: number;
  activeReadingSeconds: number;
}

export interface DeduplicateScanResult {
  duplicateSessions: number;
  duplicateReadingEvents: number;
  duplicateLookupEvents: number;
  duplicateMiningEvents: number;
  duplicateMilestones: number;
  duplicateWorkGroups: DuplicateWorkGroupPreview[];
  duplicateWorksCount: number;
  totalDuplicates: number;
  sessionSamples: DuplicateSessionSample[];
}

export interface DeduplicateOptions {
  sessions: boolean;
  readingEvents: boolean;
  lookupEvents: boolean;
  miningEvents: boolean;
  milestones: boolean;
  mergeDuplicateWorks: boolean;
}

export interface DeduplicateApplyResult {
  removedSessions: number;
  removedReadingEvents: number;
  removedLookupEvents: number;
  removedMiningEvents: number;
  removedMilestones: number;
  mergedWorks: number;
  totalRemoved: number;
  emergencyBackupFilename: string | null;
  rollupsRebuilt: number;
}
