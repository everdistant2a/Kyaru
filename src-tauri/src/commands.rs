use std::collections::HashMap;

use serde::Serialize;
use tauri::State;

use crate::covers::CoverStore;
use crate::db::library;
use crate::db::models::{
    ApplyMetadataImportInput, AssignWorksToSeriesInput, CreateSeriesInput, CreateTagInput,
    CreateWorkInput, LibrarySnapshot, LibrarySnapshotRequest, LibraryUiPreferences,
    MergeWorksInput, MergeWorksResult, Series, SeriesSummary, SplitWorkUnitsIntoSeriesInput,
    SplitWorkUnitsIntoSeriesResult, Tag, Unit, UnlinkWorksFromSeriesInput, UpdateSeriesInput,
    UpdateWorkInput, UpsertUnitInput, WorkDetail,
};
use crate::db::{DbError, DbHandle, DbPriority};
use crate::http_server::{HttpServerController, HttpServerStatus};
use crate::remote_fetch::{self, FetchError, FetchMethod, MAX_BINARY_BYTES};
use crate::telemetry::config::{load_telemetry_config, save_telemetry_config, TelemetryConfig};
use crate::telemetry::queries::{
    delete_session, get_dashboard_range, get_dashboard_snapshot, get_work_telemetry,
    list_work_sessions, log_manual_session, DashboardFilterRequest, DashboardRangeRequest,
    DashboardRangeResponse, DashboardSnapshot, ManualSessionInput, SessionSummary,
    WorkTelemetrySummary,
};
use crate::telemetry::rollups::rebuild_stale_rollups;
use crate::telemetry::runtime::{LiveStatsSnapshot, TelemetryRuntime};

#[tauri::command]
pub async fn get_library_snapshot(
    db: State<'_, DbHandle>,
    req: Option<LibrarySnapshotRequest>,
) -> Result<LibrarySnapshot, DbError> {
    let req = req.unwrap_or_default();
    db.read(move |conn| library::get_library_snapshot(conn, &req))
        .await
}

#[tauri::command]
pub async fn get_work_detail(
    db: State<'_, DbHandle>,
    work_uid: String,
) -> Result<WorkDetail, DbError> {
    db.read(move |conn| library::get_work_detail(conn, &work_uid))
        .await
}

#[tauri::command]
pub async fn create_work(
    db: State<'_, DbHandle>,
    input: CreateWorkInput,
) -> Result<WorkDetail, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        library::create_work(conn, &device_id, input)
    })
    .await
}

#[tauri::command]
pub async fn update_work(
    db: State<'_, DbHandle>,
    input: UpdateWorkInput,
) -> Result<WorkDetail, DbError> {
    let device_id = db.device_id().to_string();
    let updated = db
        .write(DbPriority::High, move |conn| {
            library::update_work(conn, &device_id, input)
        })
        .await?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(updated)
}

#[tauri::command]
pub async fn apply_metadata_import(
    db: State<'_, DbHandle>,
    input: ApplyMetadataImportInput,
) -> Result<WorkDetail, DbError> {
    let device_id = db.device_id().to_string();
    let detail = db
        .write(DbPriority::Normal, move |conn| {
            library::apply_metadata_import(conn, &device_id, input)
        })
        .await?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(detail)
}

#[tauri::command]
pub async fn delete_work(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    work_uid: String,
    local_only: Option<bool>,
) -> Result<(), DbError> {
    let uid_for_db = work_uid.clone();
    let store = media_assets.inner().clone();
    let suppress_tombstones = local_only.unwrap_or(false);
    if suppress_tombstones {
        db.write_internal(DbPriority::High, move |conn| {
            library::delete_work_with_options(conn, &uid_for_db, true)?;
            let _ = store.prune_unreferenced_managed_from_db(conn);
            Ok(())
        })
        .await?;
    } else {
        db.write(DbPriority::High, move |conn| {
            library::delete_work_with_options(conn, &uid_for_db, false)?;
            let _ = store.prune_unreferenced_managed_from_db(conn);
            Ok(())
        })
        .await?;
    }
    telemetry.notify_work_deleted(&work_uid);
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn merge_works(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    input: MergeWorksInput,
) -> Result<MergeWorksResult, DbError> {
    let device_id = db.device_id().to_string();
    let store = media_assets.inner().clone();
    let result = db
        .write(DbPriority::High, move |conn| {
            let merged = library::merge_works(conn, &device_id, input)?;
            let _ = store.prune_unreferenced_managed_from_db(conn);
            Ok(merged)
        })
        .await?;
    telemetry.notify_work_deleted(&result.merged_source_work_uid);
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(result)
}

#[tauri::command]
pub async fn upsert_unit(
    db: State<'_, DbHandle>,
    input: UpsertUnitInput,
) -> Result<Unit, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        library::upsert_unit(conn, &device_id, input)
    })
    .await
}

#[tauri::command]
pub async fn delete_unit(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    unit_uid: String,
    local_only: Option<bool>,
) -> Result<(), DbError> {
    let store = media_assets.inner().clone();
    let suppress_tombstones = local_only.unwrap_or(false);
    if suppress_tombstones {
        db.write_internal(DbPriority::High, move |conn| {
            library::delete_unit_with_options(conn, &unit_uid, true)?;
            let _ = store.prune_unreferenced_managed_from_db(conn);
            Ok(())
        })
        .await
    } else {
        db.write(DbPriority::High, move |conn| {
            library::delete_unit_with_options(conn, &unit_uid, false)?;
            let _ = store.prune_unreferenced_managed_from_db(conn);
            Ok(())
        })
        .await
    }
}

#[tauri::command]
pub async fn list_series(db: State<'_, DbHandle>) -> Result<Vec<SeriesSummary>, DbError> {
    library::list_series(db.inner()).await
}

#[tauri::command]
pub async fn get_series(
    db: State<'_, DbHandle>,
    series_uid: String,
) -> Result<Series, DbError> {
    library::get_series(db.inner(), series_uid).await
}

#[tauri::command]
pub async fn create_series(
    db: State<'_, DbHandle>,
    input: CreateSeriesInput,
) -> Result<Series, DbError> {
    library::create_series(db.inner(), input).await
}

#[tauri::command]
pub async fn update_series(
    db: State<'_, DbHandle>,
    input: UpdateSeriesInput,
) -> Result<Series, DbError> {
    library::update_series(db.inner(), input).await
}

#[tauri::command]
pub async fn delete_series(
    db: State<'_, DbHandle>,
    series_uid: String,
) -> Result<(), DbError> {
    library::delete_series(db.inner(), series_uid).await
}

#[tauri::command]
pub async fn assign_works_to_series(
    db: State<'_, DbHandle>,
    input: AssignWorksToSeriesInput,
) -> Result<Series, DbError> {
    library::assign_works_to_series(db.inner(), input).await
}

#[tauri::command]
pub async fn unlink_works_from_series(
    db: State<'_, DbHandle>,
    input: UnlinkWorksFromSeriesInput,
) -> Result<usize, DbError> {
    library::unlink_works_from_series(db.inner(), input).await
}

#[tauri::command]
pub async fn split_work_units_into_series(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    input: SplitWorkUnitsIntoSeriesInput,
) -> Result<SplitWorkUnitsIntoSeriesResult, DbError> {
    let source_work_uid = input.work_uid.clone();
    let result = library::split_work_units_into_series(db.inner(), input).await?;
    if result.source_work_deleted {
        telemetry.notify_work_deleted(&source_work_uid);
    }
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(result)
}

#[tauri::command]
pub async fn list_tags(db: State<'_, DbHandle>) -> Result<Vec<Tag>, DbError> {
    db.read(library::list_tags).await
}

#[tauri::command]
pub async fn create_tag(db: State<'_, DbHandle>, input: CreateTagInput) -> Result<Tag, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        library::create_tag(conn, &device_id, input)
    })
    .await
}

#[tauri::command]
pub async fn delete_tag(db: State<'_, DbHandle>, tag_uid: String) -> Result<(), DbError> {
    db.write(DbPriority::High, move |conn| {
        library::delete_tag(conn, &tag_uid)
    })
    .await?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn set_work_tags(
    db: State<'_, DbHandle>,
    work_uid: String,
    tag_uids: Vec<String>,
) -> Result<(), DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        library::set_work_tags(conn, &device_id, &work_uid, &tag_uids)
    })
    .await?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn fetch_external_text(
    url: String,
    method: FetchMethod,
    body: Option<String>,
    headers: Option<HashMap<String, String>>,
) -> Result<String, FetchError> {
    remote_fetch::fetch_public_text(&url, method, body, headers).await
}

#[tauri::command]
pub async fn download_and_store_cover(
    covers: State<'_, CoverStore>,
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<String, FetchError> {
    let bytes =
        remote_fetch::fetch_public_bytes(&url, FetchMethod::Get, None, headers, MAX_BINARY_BYTES)
            .await?;
    let store = covers.inner().clone();
    tokio::task::spawn_blocking(move || store.store_bytes(&bytes))
        .await
        .map_err(|e| FetchError::Network(e.to_string()))?
}

#[tauri::command]
pub async fn preview_cover(
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<String, FetchError> {
    let bytes =
        remote_fetch::fetch_public_bytes(&url, FetchMethod::Get, None, headers, MAX_BINARY_BYTES)
            .await?;
    tokio::task::spawn_blocking(move || CoverStore::bytes_to_preview_data_url(&bytes))
        .await
        .map_err(|e| FetchError::Network(e.to_string()))?
}

#[tauri::command]
pub async fn load_cover_url(
    covers: State<'_, CoverStore>,
    sha256: String,
) -> Result<Option<String>, FetchError> {
    let store = covers.inner().clone();
    tokio::task::spawn_blocking(move || store.read_cover_data_url(&sha256))
        .await
        .map_err(|e| FetchError::Network(e.to_string()))?
}

#[tauri::command]
pub async fn get_dashboard_snapshot_cmd(
    db: State<'_, DbHandle>,
    filter: Option<DashboardFilterRequest>,
) -> Result<DashboardSnapshot, DbError> {
    let now = chrono::Utc::now().timestamp_millis();
    let f = filter.unwrap_or_default();
    db.read(move |conn| get_dashboard_snapshot(conn, now, &f)).await
}

#[tauri::command]
pub async fn get_dashboard_range_cmd(
    db: State<'_, DbHandle>,
    req: DashboardRangeRequest,
) -> Result<DashboardRangeResponse, DbError> {
    db.read(move |conn| get_dashboard_range(conn, &req)).await
}

#[tauri::command]
pub async fn get_library_ui_prefs_cmd(
    db: State<'_, DbHandle>,
) -> Result<LibraryUiPreferences, DbError> {
    db.read(library::load_library_ui_prefs).await
}

#[tauri::command]
pub async fn save_library_ui_prefs_cmd(
    db: State<'_, DbHandle>,
    prefs: LibraryUiPreferences,
) -> Result<LibraryUiPreferences, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::Normal, move |conn| {
        library::save_library_ui_prefs(conn, &device_id, &prefs)
    })
    .await
}

#[tauri::command]
pub async fn get_portable_ui_prefs(
    db: State<'_, DbHandle>,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>, DbError> {
    db.read(library::load_portable_ui_prefs).await
}

#[tauri::command]
pub async fn save_portable_ui_prefs(
    db: State<'_, DbHandle>,
    prefs: std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::Normal, move |conn| {
        library::save_portable_ui_prefs(conn, &device_id, &prefs)
    })
    .await
}

#[tauri::command]
pub async fn upload_cover_bytes_cmd(
    covers: State<'_, CoverStore>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, FetchError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(FetchError::InvalidImage(
            "Expected raw binary image payload".to_string(),
        ));
    };
    let bytes_owned = bytes.clone();
    let store = covers.inner().clone();
    tokio::task::spawn_blocking(move || store.store_bytes(&bytes_owned))
        .await
        .map_err(|e| FetchError::Network(e.to_string()))?
}

#[tauri::command]
pub async fn get_work_telemetry_cmd(
    db: State<'_, DbHandle>,
    work_uid: String,
) -> Result<WorkTelemetrySummary, DbError> {
    db.read(move |conn| get_work_telemetry(conn, &work_uid)).await
}

#[tauri::command]
pub async fn list_work_sessions_cmd(
    db: State<'_, DbHandle>,
    work_uid: String,
    limit: Option<usize>,
) -> Result<Vec<SessionSummary>, DbError> {
    let lim = limit.unwrap_or(50);
    db.read(move |conn| list_work_sessions(conn, &work_uid, lim))
        .await
}

#[tauri::command]
pub async fn get_live_stats_cmd(
    telemetry: State<'_, TelemetryRuntime>,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.get_live_stats().await
}

#[tauri::command]
pub async fn log_manual_session_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    input: ManualSessionInput,
) -> Result<SessionSummary, DbError> {
    let device_id = db.device_id().to_string();
    let (summary, stale_date) = db
        .write(DbPriority::High, move |conn| {
            log_manual_session(conn, &device_id, input)
        })
        .await?;
    telemetry.broadcast_live_snapshot().await;
    if stale_date.is_some() {
        let db_bg = db.inner().clone();
        tokio::spawn(async move {
            let _ = rebuild_stale_rollups(&db_bg).await;
        });
    }
    Ok(summary)
}

#[tauri::command]
pub async fn delete_session_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    session_uid: String,
) -> Result<(), DbError> {
    let uid_for_db = session_uid.clone();
    let stale_date = db
        .write(DbPriority::High, move |conn| delete_session(conn, &uid_for_db))
        .await?;
    telemetry.notify_session_deleted(&session_uid);
    telemetry.broadcast_live_snapshot().await;
    if stale_date.is_some() {
        let db_bg = db.inner().clone();
        tokio::spawn(async move {
            let _ = rebuild_stale_rollups(&db_bg).await;
        });
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryConfigResponse {
    pub config: TelemetryConfig,
    pub http_server_status: HttpServerStatus,
}

#[tauri::command]
pub async fn get_telemetry_config_cmd(
    db: State<'_, DbHandle>,
    http_server: State<'_, HttpServerController>,
) -> Result<TelemetryConfigResponse, DbError> {
    let config = db.read(load_telemetry_config).await?;
    Ok(TelemetryConfigResponse {
        config,
        http_server_status: http_server.status(),
    })
}

#[tauri::command]
pub async fn update_telemetry_config_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    http_server: State<'_, HttpServerController>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    input: TelemetryConfig,
) -> Result<TelemetryConfigResponse, DbError> {
    let device_id = db.device_id().to_string();
    let config = db
        .write(DbPriority::Normal, move |conn| {
            save_telemetry_config(conn, &device_id, &input)
        })
        .await?;
    telemetry.reset_cache();
    epub_cache.clear();
    manga_cache.clear();
    http_server.apply_config(&config).await;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = rebuild_stale_rollups(&db_bg).await;
    });
    Ok(TelemetryConfigResponse {
        config,
        http_server_status: http_server.status(),
    })
}

#[tauri::command]
pub async fn get_linguistics_snapshot_cmd(
    db: State<'_, DbHandle>,
    req: Option<crate::nlp::LinguisticsQueryRequest>,
) -> Result<crate::nlp::LinguisticsSnapshot, DbError> {
    let query = req.unwrap_or_default();
    db.get_linguistics_snapshot_cached(query).await
}

#[tauri::command]
pub async fn get_kanji_detail_cmd(
    db: State<'_, DbHandle>,
    character: String,
    work_uid: Option<String>,
    limit: Option<usize>,
) -> Result<crate::nlp::KanjiDetailResponse, DbError> {
    let lim = limit.unwrap_or(20).clamp(1, 100);
    db.read(move |conn| crate::nlp::get_kanji_detail(conn, &character, work_uid.as_deref(), lim))
        .await
}

#[tauri::command]
pub async fn run_nlp_backfill_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    max_events: Option<usize>,
) -> Result<crate::nlp::NlpBackfillResult, DbError> {
    let limit = max_events.unwrap_or(1000);
    if let Some(worker) = telemetry.nlp_worker() {
        worker.backfill_untokenized(limit).await
    } else {
        crate::nlp::NlpWorker::spawn(db.inner().clone())
            .backfill_untokenized(limit)
            .await
    }
}

#[tauri::command]
pub async fn get_anki_config_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::anki::AnkiSyncConfig, DbError> {
    db.read(crate::anki::AnkiSyncConfig::load).await
}

#[tauri::command]
pub async fn update_anki_config_cmd(
    db: State<'_, DbHandle>,
    input: crate::anki::AnkiSyncConfig,
) -> Result<crate::anki::AnkiSyncConfig, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::Normal, move |conn| {
        input.save_preserving_sync_time(conn, &device_id)?;
        crate::anki::AnkiSyncConfig::load(conn)
    })
    .await
}

#[tauri::command]
pub async fn sync_anki_mirror_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::anki::AnkiSyncResult, DbError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .unwrap_or_default();
    crate::anki::sync_anki_mirror(db.inner(), &client).await
}

#[tauri::command]
pub async fn inspect_anki_connect_cmd(
    db: State<'_, DbHandle>,
    input: Option<crate::anki::AnkiConnectInspectInput>,
) -> Result<crate::anki::AnkiConnectInspectResult, DbError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .unwrap_or_default();
    crate::anki::inspect_anki_connect(db.inner(), &client, input).await
}

#[tauri::command]
pub async fn list_goals_cmd(
    db: State<'_, DbHandle>,
) -> Result<Vec<crate::goals::GoalWithProgress>, DbError> {
    let now = chrono::Utc::now().timestamp_millis();
    db.read(move |conn| crate::goals::list_goals_with_progress(conn, now))
        .await
}

#[tauri::command]
pub async fn create_goal_cmd(
    db: State<'_, DbHandle>,
    input: crate::goals::GoalInput,
) -> Result<Vec<crate::goals::GoalWithProgress>, DbError> {
    let device_id = db.device_id().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    db.write(DbPriority::High, move |conn| {
        crate::goals::create_goal(conn, &device_id, &input)?;
        crate::goals::list_goals_with_progress(conn, now)
    })
    .await
}

#[tauri::command]
pub async fn update_goal_cmd(
    db: State<'_, DbHandle>,
    uid: String,
    input: crate::goals::GoalInput,
) -> Result<Vec<crate::goals::GoalWithProgress>, DbError> {
    let device_id = db.device_id().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    db.write(DbPriority::High, move |conn| {
        crate::goals::update_goal(conn, &device_id, &uid, &input)?;
        crate::goals::list_goals_with_progress(conn, now)
    })
    .await
}

#[tauri::command]
pub async fn delete_goal_cmd(
    db: State<'_, DbHandle>,
    uid: String,
) -> Result<(), DbError> {
    db.write(DbPriority::High, move |conn| crate::goals::delete_goal(conn, &uid))
        .await
}

#[tauri::command]
pub async fn get_system_theme_palette_cmd() -> Result<crate::theme::SystemThemePalette, String> {
    Ok(crate::theme::load_system_theme_palette())
}

#[tauri::command]
pub async fn search_sentences_cmd(
    db: State<'_, DbHandle>,
    req: Option<crate::nlp::SentenceSearchRequest>,
) -> Result<crate::nlp::SentenceSearchResponse, DbError> {
    let query = req.unwrap_or_default();
    db.read(move |conn| crate::nlp::search_sentences(conn, &query))
        .await
}

#[tauri::command]
pub async fn get_sentence_context_cmd(
    db: State<'_, DbHandle>,
    uid: String,
    radius: Option<usize>,
    familiarity_min_occurrences: Option<i64>,
) -> Result<crate::nlp::SentenceContextResponse, DbError> {
    let rad = radius.unwrap_or(2);
    db.read(move |conn| {
        crate::nlp::get_sentence_context(conn, &uid, rad, familiarity_min_occurrences)
    })
    .await
}

#[tauri::command]
pub async fn get_comprehension_summary_cmd(
    db: State<'_, DbHandle>,
    req: Option<crate::nlp::ComprehensionQueryRequest>,
) -> Result<crate::nlp::ComprehensionSummary, DbError> {
    let query = req.unwrap_or_default();
    db.get_comprehension_summary_cached(query).await
}

#[tauri::command]
pub async fn preview_sentence_cleanup_cmd(
    db: State<'_, DbHandle>,
    req: crate::nlp::SentenceCleanupPreviewRequest,
) -> Result<crate::nlp::SentenceCleanupPreviewResponse, DbError> {
    db.read(move |conn| crate::nlp::preview_sentence_cleanup(conn, &req))
        .await
}

#[tauri::command]
pub async fn bulk_modify_sentences_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    req: crate::nlp::BulkSentenceActionRequest,
) -> Result<crate::nlp::BulkSentenceActionResult, DbError> {
    let db_path = db.path().to_path_buf();
    let device_id = db.device_id().to_string();
    let res = db
        .write(DbPriority::High, move |conn| {
            // WAL-safe snapshot before destructive bulk deletes (must run outside transaction).
            if req.action.trim() == "delete" && !req.sentence_uids.is_empty() {
                crate::db::priority_writer::create_pre_cleanup_backup(conn, &db_path);
            }
            crate::nlp::bulk_modify_sentences_conn(conn, &device_id, &req)
        })
        .await?;
    telemetry.reset_cache();
    let db_bg = db.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _ = rebuild_stale_rollups(&db_bg).await;
    });
    Ok(res)
}

#[tauri::command]
pub async fn export_sentences_cmd(
    db: State<'_, DbHandle>,
    req: crate::nlp::SentenceExportRequest,
) -> Result<crate::nlp::SentenceExportResponse, DbError> {
    db.read(move |conn| crate::nlp::export_sentences(conn, &req))
        .await
}

#[tauri::command]
pub async fn preview_gsm_import_cmd(
    db: State<'_, DbHandle>,
    db_path: Option<String>,
    db_base64: Option<String>,
) -> Result<crate::nlp::GsmImportPreview, DbError> {
    let lines = tokio::task::spawn_blocking(move || {
        crate::nlp::gsm_import::load_gsm_raw_lines(db_path.as_deref(), db_base64.as_deref())
    })
    .await
    .map_err(|e| DbError::Validation(format!("GSM reader task failed: {e}")))??;

    db.read(move |conn| crate::nlp::gsm_import::preview_gsm_import_lines(conn, &lines))
        .await
}

#[tauri::command]
pub async fn apply_gsm_import_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    req: crate::nlp::GsmImportApplyRequest,
) -> Result<crate::nlp::GsmImportResult, DbError> {
    let db_path = req.db_path.clone();
    let db_base64 = req.db_base64.clone();
    let lines = tokio::task::spawn_blocking(move || {
        crate::nlp::gsm_import::load_gsm_raw_lines(db_path.as_deref(), db_base64.as_deref())
    })
    .await
    .map_err(|e| DbError::Validation(format!("GSM reader task failed: {e}")))??;

    let device_id = db.device_id().to_string();
    let mappings = req.mappings;
    let (res, to_tokenize) = db
        .write(DbPriority::High, move |conn| {
            crate::nlp::gsm_import::apply_gsm_import_lines_conn(conn, &device_id, &mappings, &lines)
        })
        .await?;

    if !to_tokenize.is_empty() {
        if let Some(worker) = telemetry.nlp_worker() {
            worker.spawn_drain_untokenized();
        }
    }
    let db_bg = db.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _ = rebuild_stale_rollups(&db_bg).await;
    });
    Ok(res)
}

// ============================================================================
// Milestone 5: Atomic ZIP Backup, Two-Phase OCC CSV & Multi-Device 3-Way Sync
// ============================================================================

#[tauri::command]
pub async fn export_full_backup_cmd(
    db: State<'_, DbHandle>,
    covers: State<'_, CoverStore>,
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::backup::FullBackupExportResponse, String> {
    crate::backup::export_full_backup(db.inner(), covers.inner(), sync.app_data_dir())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_full_backup_cmd(
    sync: State<'_, crate::sync::SyncController>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    zip_base64: String,
) -> Result<crate::backup::FullBackupRestoreResult, String> {
    let res = sync
        .restore_full_backup_base64(&zip_base64)
        .await
        .map_err(|e| e.to_string())?;
    epub_cache.clear();
    manga_cache.clear();
    Ok(res)
}

#[tauri::command]
pub async fn scan_data_duplicates_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::dedup::DeduplicateScanResult, String> {
    db.read(crate::dedup::scan_duplicates)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn apply_data_deduplication_cmd(
    db: State<'_, DbHandle>,
    covers: State<'_, CoverStore>,
    sync: State<'_, crate::sync::SyncController>,
    options: Option<crate::dedup::DeduplicateOptions>,
) -> Result<crate::dedup::DeduplicateApplyResult, String> {
    crate::dedup::apply_deduplication(
        db.inner(),
        covers.inner(),
        sync.app_data_dir(),
        options.unwrap_or_default(),
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn export_media_csv_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::csv_import::CsvExportResponse, String> {
    db.read(crate::csv_import::export_media_csv)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn analyze_media_csv_cmd(
    db: State<'_, DbHandle>,
    csv_content: String,
) -> Result<crate::csv_import::MediaCsvAnalysis, String> {
    db.read(move |conn| crate::csv_import::analyze_media_csv(conn, &csv_content))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn apply_media_csv_cmd(
    db: State<'_, DbHandle>,
    req: crate::csv_import::MediaCsvApplyRequest,
) -> Result<crate::csv_import::MediaCsvApplyResult, String> {
    let device_id = db.device_id().to_string();
    let res = db
        .write(DbPriority::High, move |conn| {
            crate::csv_import::apply_media_csv(conn, &device_id, &req)
        })
        .await
        .map_err(|e| e.to_string())?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(res)
}

#[tauri::command]
pub async fn analyze_activity_csv_cmd(
    db: State<'_, DbHandle>,
    csv_content: String,
) -> Result<crate::csv_import::ActivityCsvAnalysis, String> {
    db.read(move |conn| crate::csv_import::analyze_activity_csv(conn, &csv_content))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn apply_activity_csv_cmd(
    db: State<'_, DbHandle>,
    req: crate::csv_import::ActivityCsvApplyRequest,
) -> Result<crate::csv_import::ActivityCsvApplyResult, String> {
    let device_id = db.device_id().to_string();
    let res = db
        .write(DbPriority::High, move |conn| {
            crate::csv_import::apply_activity_csv(conn, &device_id, &req)
        })
        .await
        .map_err(|e| e.to_string())?;
    let db_bg = db.inner().clone();
    tokio::spawn(async move {
        let _ = crate::telemetry::rollups::rebuild_stale_rollups(&db_bg).await;
    });
    Ok(res)
}

#[tauri::command]
pub async fn get_sync_status_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncStatus, String> {
    sync.get_status().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_sync_config_cmd(
    sync: State<'_, crate::sync::SyncController>,
    config: crate::sync::SyncConfigUpdate,
) -> Result<crate::sync::SyncStatus, String> {
    sync.update_config(config).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn test_sync_connection_cmd(
    sync: State<'_, crate::sync::SyncController>,
    config: Option<crate::sync::SyncConfigUpdate>,
) -> Result<crate::sync::SyncConnectionTestResult, String> {
    sync.test_connection(config).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn run_sync_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncRunResult, String> {
    sync.run_sync().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn download_synced_unit_media_cmd(
    sync: State<'_, crate::sync::SyncController>,
    connect: State<'_, crate::connect::ConnectController>,
    unit_uid: String,
) -> Result<crate::sync::DownloadSyncedMediaResult, String> {
    if let Some(Ok(res)) = connect.try_download_synced_unit_media(&unit_uid).await {
        return Ok(res);
    }
    sync.download_synced_unit_media(&unit_uid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn replace_local_from_remote_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncRunResult, String> {
    sync.replace_local_from_remote()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn force_publish_local_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncRunResult, String> {
    sync.force_publish_local().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_google_drive_oauth_config_cmd(
    sync: State<'_, crate::sync::SyncController>,
    config: crate::sync::GoogleDriveOAuthConfigUpdate,
) -> Result<crate::sync::SyncStatus, String> {
    sync.update_google_drive_oauth_config(config)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn start_google_drive_auth_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::GoogleDriveAuthStartResult, String> {
    sync.start_google_drive_auth(true)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cancel_google_drive_auth_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncStatus, String> {
    sync.cancel_google_drive_auth()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disconnect_google_drive_cmd(
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::sync::SyncStatus, String> {
    sync.disconnect_google_drive()
        .await
        .map_err(|e| e.to_string())
}

fn decode_percent_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
pub async fn inspect_unit_media_asset_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    connect: State<'_, crate::connect::ConnectController>,
    unit_uid: String,
) -> Result<crate::media_assets::MediaAssetInfo, DbError> {
    let store = media_assets.inner().clone();
    let uid_c = unit_uid.clone();
    let local_res = db
        .read(move |conn| crate::media_assets::inspect_unit_asset(conn, &store, &uid_c))
        .await;
    match local_res {
        Ok(info) if info.exists && info.media_asset_uri.is_some() => Ok(info),
        Ok(info) => {
            if let Some(remote_info) = connect.inspect_remote_video_asset(&unit_uid).await? {
                return Ok(remote_info);
            }
            Ok(info)
        }
        Err(DbError::NotFound(_)) => {
            if let Some(remote_info) = connect.inspect_remote_video_asset(&unit_uid).await? {
                return Ok(remote_info);
            }
            Err(DbError::NotFound(format!("Unit '{unit_uid}' not found")))
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn bind_unit_local_media_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    local_path: String,
) -> Result<crate::media_assets::MediaAssetInfo, DbError> {
    let info = crate::media_assets::bind_unit_local_path(
        db.inner(),
        media_assets.inner(),
        &unit_uid,
        &local_path,
    )
    .await?;
    epub_cache.invalidate_unit(&unit_uid);
    manga_cache.invalidate_unit(&unit_uid);
    Ok(info)
}

#[tauri::command]
pub async fn bind_unit_stream_media_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    stream_url: String,
) -> Result<crate::media_assets::MediaAssetInfo, DbError> {
    let info = crate::media_assets::bind_unit_stream_url(
        db.inner(),
        media_assets.inner(),
        &unit_uid,
        &stream_url,
    )
    .await?;
    epub_cache.invalidate_unit(&unit_uid);
    manga_cache.invalidate_unit(&unit_uid);
    Ok(info)
}

#[tauri::command]
pub async fn upload_unit_media_bytes_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::media_assets::MediaAssetInfo, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for media upload".to_string(),
        ));
    };
    let unit_uid = request
        .headers()
        .get("x-unit-uid")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-unit-uid header".to_string()))?
        .to_string();
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    let bytes_owned = bytes.clone();
    epub_cache.invalidate_unit(&unit_uid);
    manga_cache.invalidate_unit(&unit_uid);

    crate::media_assets::bind_unit_uploaded_bytes(
        db.inner(),
        media_assets.inner(),
        &unit_uid,
        &file_name,
        bytes_owned,
    )
    .await
}

#[tauri::command]
pub async fn unbind_unit_media_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
) -> Result<Unit, DbError> {
    let unit = crate::media_assets::unbind_unit_media_asset(db.inner(), media_assets.inner(), &unit_uid).await?;
    epub_cache.invalidate_unit(&unit_uid);
    manga_cache.invalidate_unit(&unit_uid);
    Ok(unit)
}

#[tauri::command]
pub async fn relink_work_media_folder_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    work_uid: String,
    folder_path: String,
) -> Result<crate::media_assets::RelinkWorkAssetsResult, DbError> {
    let res = crate::media_assets::relink_work_assets_in_folder(
        db.inner(),
        media_assets.inner(),
        &work_uid,
        &folder_path,
    )
    .await?;
    for m in &res.matches {
        epub_cache.invalidate_unit(&m.unit_uid);
        manga_cache.invalidate_unit(&m.unit_uid);
    }
    Ok(res)
}

#[tauri::command]
pub async fn save_unit_reader_progress_cmd(
    db: State<'_, DbHandle>,
    input: crate::media_assets::SaveUnitReaderProgressInput,
) -> Result<Unit, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        crate::media_assets::save_unit_reader_progress_conn(conn, &device_id, input)
    })
    .await
}

#[tauri::command]
pub async fn list_continue_immersion_cmd(
    db: State<'_, DbHandle>,
    limit: Option<usize>,
) -> Result<Vec<crate::media_assets::ContinueImmersionEntry>, DbError> {
    let lim = limit.unwrap_or(8);
    db.read(move |conn| crate::media_assets::list_continue_immersion(conn, lim))
        .await
}

#[tauri::command]
pub async fn get_reading_bookshelf_cmd(
    db: State<'_, DbHandle>,
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<Vec<crate::media_assets::BookshelfWork>, DbError> {
    let mut works = db.read(crate::media_assets::list_reading_bookshelf).await?;
    let host_name = connect.active_paired_host().map(|h| h.device_name);
    crate::media_assets::annotate_bookshelf_with_connect_host(&mut works, host_name.as_deref());
    Ok(works)
}

#[tauri::command]
pub async fn ingest_reading_events_cmd(
    telemetry: State<'_, TelemetryRuntime>,
    events: Vec<crate::telemetry::runtime::ReadingEventInput>,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.ingest_reading_events(events).await
}

#[tauri::command]
pub async fn ingest_heartbeat_cmd(
    telemetry: State<'_, TelemetryRuntime>,
    heartbeat: crate::telemetry::runtime::HeartbeatEventInput,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.ingest_heartbeat(heartbeat).await
}

#[tauri::command]
pub async fn ingest_break_event_cmd(
    telemetry: State<'_, TelemetryRuntime>,
    event: crate::telemetry::runtime::BreakEventInput,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.ingest_break(event).await
}

#[tauri::command]
pub async fn ingest_lookup_event_cmd(
    telemetry: State<'_, TelemetryRuntime>,
    event: crate::telemetry::runtime::LookupEventInput,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.ingest_lookup(event).await
}

#[tauri::command]
pub async fn ingest_mining_event_cmd(
    telemetry: State<'_, TelemetryRuntime>,
    event: crate::telemetry::runtime::MiningEventInput,
) -> Result<LiveStatsSnapshot, DbError> {
    telemetry.ingest_mining(event).await
}

async fn resolve_local_epub_for_unit(
    db: &DbHandle,
    media_assets: &crate::media_assets::MediaAssetStore,
    unit_uid: &str,
) -> Result<std::path::PathBuf, DbError> {
    let uid = unit_uid.trim().to_string();
    let unit = db
        .read(move |conn| crate::db::library::get_unit_by_uid(conn, &uid))
        .await?;
    let Some(path) = crate::media_assets::resolve_unit_backing_file(&unit, media_assets)? else {
        return Err(DbError::NotFound(format!(
            "Unit '{unit_uid}' has no local or managed EPUB file bound"
        )));
    };
    if !path.is_file() {
        return Err(DbError::NotFound(format!(
            "EPUB file for unit '{unit_uid}' does not exist on disk"
        )));
    }
    Ok(path)
}

fn sanitize_tauri_asset_base(raw: Option<&str>, unit_uid: &str) -> String {
    if let Some(candidate) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        if (candidate.starts_with("kyaru-media://")
            || candidate.starts_with("http://kyaru-media.localhost")
            || candidate.starts_with("https://kyaru-media.localhost"))
            && !candidate.contains('"')
            && !candidate.contains('\'')
        {
            return candidate
                .trim_end_matches('/')
                .replace("/epub%2F", "/epub/")
                .replace("/epub%2f", "/epub/");
        }
    }
    format!(
        "kyaru-media://localhost/epub/{}",
        crate::epub::percent_encode_path(unit_uid)
    )
}

#[tauri::command]
pub async fn open_unit_epub_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    unit_uid: String,
    asset_base: Option<String>,
) -> Result<crate::epub::EpubBookManifest, DbError> {
    let file_path = resolve_local_epub_for_unit(&db, &media_assets, &unit_uid).await?;
    let base = sanitize_tauri_asset_base(asset_base.as_deref(), &unit_uid);
    let strip_opts = db
        .read(|conn| Ok(crate::epub::epub_strip_options_from_conn(conn)))
        .await?;
    crate::epub::open_unit_epub(&epub_cache, &unit_uid, &file_path, &base, &strip_opts).await
}

#[tauri::command]
pub async fn load_unit_epub_chapter_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    unit_uid: String,
    chapter_index: u32,
    asset_base: Option<String>,
) -> Result<crate::epub::EpubChapterContent, DbError> {
    let file_path = resolve_local_epub_for_unit(&db, &media_assets, &unit_uid).await?;
    let base = sanitize_tauri_asset_base(asset_base.as_deref(), &unit_uid);
    crate::epub::load_unit_epub_chapter(
        &epub_cache,
        &unit_uid,
        &file_path,
        chapter_index,
        &base,
        ".kyaru-epub-content",
    )
    .await
}

#[tauri::command]
pub async fn search_unit_epub_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    unit_uid: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<crate::epub::EpubSearchMatch>, DbError> {
    let file_path = resolve_local_epub_for_unit(&db, &media_assets, &unit_uid).await?;
    crate::epub::search_unit_epub(&epub_cache, &unit_uid, &file_path, &query, limit).await
}

#[tauri::command]
pub async fn inspect_uploaded_epub_cmd(
    db: State<'_, DbHandle>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::epub::EpubImportPreview, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for EPUB inspection".to_string(),
        ));
    };
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    crate::epub::inspect_uploaded_epub(db.inner(), &file_name, bytes.clone()).await
}

#[tauri::command]
pub async fn inspect_local_epub_cmd(
    db: State<'_, DbHandle>,
    local_path: String,
) -> Result<crate::epub::EpubImportPreview, DbError> {
    crate::epub::inspect_local_epub(db.inner(), &local_path).await
}

#[tauri::command]
pub async fn import_uploaded_epub_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    covers: State<'_, CoverStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::epub::ImportedEpubResult, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for EPUB import".to_string(),
        ));
    };
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    let target = request
        .headers()
        .get("x-import-target")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let decoded = decode_percent_utf8(raw);
            serde_json::from_str::<crate::epub::ImportEpubTargetInput>(&decoded).map_err(|e| {
                DbError::Validation(format!("Invalid x-import-target JSON: {e}"))
            })
        })
        .transpose()?
        .unwrap_or_default();

    crate::epub::import_uploaded_epub(
        db.inner(),
        media_assets.inner(),
        covers.inner(),
        epub_cache.inner(),
        &file_name,
        bytes.clone(),
        target,
    )
    .await
}

#[tauri::command]
pub async fn import_local_epub_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    covers: State<'_, CoverStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    local_path: String,
    target: Option<crate::epub::ImportEpubTargetInput>,
) -> Result<crate::epub::ImportedEpubResult, DbError> {
    crate::epub::import_local_epub(
        db.inner(),
        media_assets.inner(),
        covers.inner(),
        epub_cache.inner(),
        &local_path,
        target.unwrap_or_default(),
    )
    .await
}

async fn resolve_local_manga_for_unit(
    db: &DbHandle,
    store: &crate::media_assets::MediaAssetStore,
    unit_uid: &str,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>), DbError> {
    let uid_owned = unit_uid.to_string();
    let store_clone = store.clone();
    db.read(move |conn| {
        let unit = crate::db::library::get_unit_by_uid(conn, &uid_owned)?;
        let path = crate::media_assets::resolve_unit_backing_file(&unit, &store_clone)?
            .ok_or_else(|| {
                DbError::NotFound(format!(
                    "Unit '{uid_owned}' does not have a local or managed manga file bound"
                ))
            })?;
        let mokuro =
            crate::media_assets::resolve_unit_mokuro_backing_file(&unit, &store_clone)?;
        Ok((path, mokuro))
    })
    .await
}

fn default_manga_page_base(unit_uid: &str) -> String {
    format!(
        "kyaru-media://localhost/manga/{}",
        crate::epub::percent_encode_path(unit_uid)
    )
}

#[tauri::command]
pub async fn open_unit_manga_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    page_base: Option<String>,
) -> Result<crate::manga::MangaVolumeManifest, DbError> {
    let (file_path, mokuro_path) =
        resolve_local_manga_for_unit(&db, &media_assets, &unit_uid).await?;
    let base = page_base.unwrap_or_else(|| default_manga_page_base(&unit_uid));
    let strip_opts = db
        .read(|conn| Ok(crate::epub::epub_strip_options_from_conn(conn)))
        .await?;
    crate::manga::open_unit_manga(
        &manga_cache,
        &unit_uid,
        &file_path,
        mokuro_path.as_deref(),
        Some(media_assets.dir()),
        &base,
        &strip_opts,
    )
    .await
}

#[tauri::command]
pub async fn search_unit_manga_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<crate::manga::MangaSearchMatch>, DbError> {
    let (file_path, mokuro_path) =
        resolve_local_manga_for_unit(&db, &media_assets, &unit_uid).await?;
    crate::manga::search_unit_manga(
        &manga_cache,
        &unit_uid,
        &file_path,
        mokuro_path.as_deref(),
        Some(media_assets.dir()),
        &query,
        limit,
    )
    .await
}

#[tauri::command]
pub async fn attach_unit_uploaded_mokuro_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::manga::MangaVolumeManifest, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for Mokuro sidecar upload".to_string(),
        ));
    };
    let unit_uid = request
        .headers()
        .get("x-unit-uid")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-unit-uid header".to_string()))?
        .to_string();
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    let page_base = request
        .headers()
        .get("x-page-base")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(decode_percent_utf8)
        .unwrap_or_else(|| default_manga_page_base(&unit_uid));
    crate::manga::attach_unit_uploaded_mokuro(
        db.inner(),
        media_assets.inner(),
        manga_cache.inner(),
        &unit_uid,
        &file_name,
        bytes.clone(),
        &page_base,
    )
    .await
}

#[tauri::command]
pub async fn attach_unit_local_mokuro_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    local_path: String,
    page_base: Option<String>,
) -> Result<crate::manga::MangaVolumeManifest, DbError> {
    let base = page_base.unwrap_or_else(|| default_manga_page_base(&unit_uid));
    crate::manga::attach_unit_local_mokuro(
        db.inner(),
        media_assets.inner(),
        manga_cache.inner(),
        &unit_uid,
        &local_path,
        &base,
    )
    .await
}

#[tauri::command]
pub async fn detach_unit_mokuro_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    unit_uid: String,
    page_base: Option<String>,
) -> Result<crate::manga::MangaVolumeManifest, DbError> {
    let base = page_base.unwrap_or_else(|| default_manga_page_base(&unit_uid));
    crate::manga::detach_unit_mokuro(
        db.inner(),
        media_assets.inner(),
        manga_cache.inner(),
        &unit_uid,
        &base,
    )
    .await
}

#[tauri::command]
pub async fn inspect_uploaded_manga_cmd(
    db: State<'_, DbHandle>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::manga::MangaImportPreview, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for manga inspection".to_string(),
        ));
    };
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    crate::manga::inspect_uploaded_manga(db.inner(), &file_name, bytes.clone()).await
}

#[tauri::command]
pub async fn inspect_local_manga_cmd(
    db: State<'_, DbHandle>,
    local_path: String,
) -> Result<crate::manga::MangaImportPreview, DbError> {
    crate::manga::inspect_local_manga(db.inner(), &local_path).await
}

#[tauri::command]
pub async fn import_uploaded_manga_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    covers: State<'_, CoverStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::manga::ImportedMangaResult, DbError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::Validation(
            "Expected raw binary payload for manga import".to_string(),
        ));
    };
    let raw_file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DbError::Validation("Missing x-file-name header".to_string()))?;
    let file_name = decode_percent_utf8(raw_file_name);
    let target = request
        .headers()
        .get("x-import-target")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let decoded = decode_percent_utf8(raw);
            serde_json::from_str::<crate::manga::ImportMangaTargetInput>(&decoded).map_err(|e| {
                DbError::Validation(format!("Invalid x-import-target JSON: {e}"))
            })
        })
        .transpose()?
        .unwrap_or_default();

    crate::manga::import_uploaded_manga(
        db.inner(),
        media_assets.inner(),
        covers.inner(),
        manga_cache.inner(),
        &file_name,
        bytes.clone(),
        target,
    )
    .await
}

#[tauri::command]
pub async fn import_local_manga_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    covers: State<'_, CoverStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    local_path: String,
    target: Option<crate::manga::ImportMangaTargetInput>,
) -> Result<crate::manga::ImportedMangaResult, DbError> {
    crate::manga::import_local_manga(
        db.inner(),
        media_assets.inner(),
        covers.inner(),
        manga_cache.inner(),
        &local_path,
        target.unwrap_or_default(),
    )
    .await
}

#[tauri::command]
pub async fn fetch_mokuro_catalog_cmd(
    base_url: Option<String>,
) -> Result<crate::mokuro_catalog::MokuroCatalogIndex, DbError> {
    crate::mokuro_catalog::fetch_mokuro_catalog(base_url.as_deref()).await
}

#[tauri::command]
pub async fn fetch_mokuro_series_detail_cmd(
    series_title: String,
    base_url: Option<String>,
) -> Result<crate::mokuro_catalog::MokuroCatalogSeriesDetail, DbError> {
    crate::mokuro_catalog::fetch_mokuro_series_detail(base_url.as_deref(), &series_title).await
}

#[tauri::command]
pub fn resolve_mokuro_catalog_url_cmd(
    url: String,
    base_url: Option<String>,
) -> Result<crate::mokuro_catalog::MokuroCatalogUrlResolution, DbError> {
    crate::mokuro_catalog::resolve_mokuro_catalog_url(&url, base_url.as_deref())
}

#[tauri::command]
pub async fn import_mokuro_catalog_volume_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    covers: State<'_, CoverStore>,
    manga_cache: State<'_, crate::manga::MangaCache>,
    input: crate::mokuro_catalog::ImportMokuroCatalogVolumeInput,
) -> Result<crate::manga::ImportedMangaResult, DbError> {
    crate::mokuro_catalog::import_mokuro_catalog_volume(
        db.inner(),
        media_assets.inner(),
        covers.inner(),
        manga_cache.inner(),
        input,
    )
    .await
}

#[tauri::command]
pub async fn get_dictionary_config_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::dictionary::DictionaryConfig, DbError> {
    db.read(crate::dictionary::DictionaryConfig::load).await
}

#[tauri::command]
pub async fn update_dictionary_config_cmd(
    db: State<'_, DbHandle>,
    hachidori: State<'_, crate::hachidori::HachidoriHostController>,
    config: crate::dictionary::DictionaryConfig,
) -> Result<crate::dictionary::DictionaryConfig, DbError> {
    let device_id = db.device_id().to_string();
    let saved = db
        .write(DbPriority::High, move |conn| config.save(conn, &device_id))
        .await?;
    if crate::hachidori::installed_extension_version(hachidori.root_dir()).is_some() {
        hachidori.start_or_restart(saved.embedded_port).await;
    }
    Ok(saved)
}

#[tauri::command]
pub async fn test_dictionary_connection_cmd(
    db: State<'_, DbHandle>,
    endpoint: Option<String>,
) -> Result<crate::dictionary::DictionaryStatus, DbError> {
    let target = match endpoint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ep) => ep.to_string(),
        None => db.read(crate::dictionary::DictionaryConfig::load).await?.endpoint,
    };
    crate::dictionary::test_dictionary_connection(&target).await
}

#[tauri::command]
pub async fn lookup_dictionary_terms_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    req: crate::dictionary::DictionaryLookupRequest,
) -> Result<crate::dictionary::DictionaryLookupResponse, DbError> {
    connect.lookup_dictionary_with_policy(&req).await
}

#[tauri::command]
pub async fn mine_dictionary_entry_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    input: crate::dictionary::DictionaryMineInput,
) -> Result<crate::dictionary::DictionaryMineResult, DbError> {
    crate::dictionary::mine_dictionary_entry(db.inner(), telemetry.inner(), input).await
}

#[tauri::command]
pub async fn list_watch_shelf_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<Vec<crate::video::WatchShelfWork>, DbError> {
    connect.list_merged_watch_shelf(false).await
}

#[tauri::command]
pub async fn get_unit_subtitles_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    connect: State<'_, crate::connect::ConnectController>,
    unit_uid: String,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    let store = media_store.inner().clone();
    let uid_c = unit_uid.clone();
    let local_res = db
        .read(move |conn| crate::video::get_unit_subtitles(conn, &store, &uid_c, false))
        .await;
    match local_res {
        Ok(track) if !track.cues.is_empty() => Ok(track),
        Ok(empty_track) => {
            if let Ok(Some(remote)) = connect.fetch_unit_subtitles_fallback(&unit_uid).await {
                return Ok(remote);
            }
            Ok(empty_track)
        }
        Err(err) => {
            if let Ok(Some(remote)) = connect.fetch_unit_subtitles_fallback(&unit_uid).await {
                return Ok(remote);
            }
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn attach_unit_subtitle_bytes_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    unit_uid: String,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    let store = media_store.inner().clone();
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| {
        crate::video::attach_unit_subtitle_bytes(
            conn,
            &store,
            &device_id,
            &unit_uid,
            &file_name,
            &bytes,
        )
    })
    .await
}

#[tauri::command]
pub async fn load_unit_secondary_subtitles_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    unit_uid: String,
) -> Result<Option<crate::video::VideoSubtitleTrack>, DbError> {
    crate::video::load_unit_secondary_subtitles(db.inner(), media_store.inner(), &unit_uid).await
}

#[tauri::command]
pub async fn attach_unit_secondary_subtitle_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    unit_uid: String,
    file_name: String,
    bytes_base64: String,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    use base64::Engine;
    let trimmed = bytes_base64.trim();
    if trimmed.len() > 28 * 1024 * 1024 {
        return Err(DbError::Validation(
            "Subtitle payload exceeds 20 MiB limit".to_string(),
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| DbError::Validation(format!("Invalid base64 subtitle payload: {e}")))?;
    crate::video::attach_unit_secondary_subtitle_bytes(
        db.inner(),
        media_store.inner(),
        &unit_uid,
        &file_name,
        &bytes,
    )
    .await
}

#[tauri::command]
pub async fn clear_unit_secondary_subtitles_cmd(
    db: State<'_, DbHandle>,
    unit_uid: String,
) -> Result<serde_json::Value, DbError> {
    crate::video::clear_unit_secondary_subtitles(db.inner(), &unit_uid).await?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn import_local_video_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    req: crate::video::LocalVideoImportRequest,
) -> Result<crate::video::YoutubeImportResult, DbError> {
    crate::video::import_local_video(db.inner(), media_store.inner(), req).await
}

#[tauri::command]
pub async fn pick_local_folder(
    app: tauri::AppHandle,
    title: Option<String>,
) -> Result<Option<String>, DbError> {
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Select Folder")
        .to_string();

    #[cfg(target_os = "linux")]
    {
        use std::cell::RefCell;
        use std::rc::Rc;

        use gtk::prelude::{FileChooserExt, NativeDialogExt};
        use tauri::Manager;

        let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
        let app_for_main = app.clone();
        app.run_on_main_thread(move || {
            let parent = app_for_main
                .get_webview_window("main")
                .and_then(|w| w.gtk_window().ok());
            let chooser = gtk::FileChooserNative::new(
                Some(&dialog_title),
                parent.as_ref(),
                gtk::FileChooserAction::SelectFolder,
                Some("Select"),
                Some("Cancel"),
            );
            chooser.set_modal(true);
            chooser.set_select_multiple(false);

            let tx_cell = RefCell::new(Some(tx));
            let holder: Rc<RefCell<Option<gtk::FileChooserNative>>> =
                Rc::new(RefCell::new(Some(chooser.clone())));
            let holder_cb = Rc::clone(&holder);

            chooser.connect_response(move |dlg, resp| {
                let picked = if resp == gtk::ResponseType::Accept {
                    dlg.filename().map(|p| p.to_string_lossy().to_string())
                } else {
                    None
                };
                if let Some(sender) = tx_cell.borrow_mut().take() {
                    let _ = sender.send(picked);
                }
                dlg.destroy();
                holder_cb.borrow_mut().take();
            });
            chooser.show();
        })
        .map_err(|e| DbError::Validation(format!("Failed to open folder picker: {e}")))?;

        rx.await
            .map_err(|_| DbError::Validation("Folder picker channel closed".into()))
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri::Manager;
        let mut dialog = rfd::AsyncFileDialog::new().set_title(&dialog_title);
        let main_window = app.get_webview_window("main");
        if let Some(ref win) = main_window {
            dialog = dialog.set_parent(win);
        }
        let handle = dialog.pick_folder().await;
        Ok(handle.map(|h| h.path().to_string_lossy().to_string()))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, dialog_title);
        Ok(None)
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickLocalFileOptions {
    pub title: Option<String>,
    #[serde(default)]
    pub filters: Vec<LocalFileFilter>,
}

#[tauri::command]
pub async fn pick_local_file(
    app: tauri::AppHandle,
    options: Option<PickLocalFileOptions>,
) -> Result<Option<String>, DbError> {
    let opts = options.unwrap_or_default();
    let dialog_title = opts
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Select File")
        .to_string();
    let filters = opts.filters;

    #[cfg(target_os = "linux")]
    {
        use std::cell::RefCell;
        use std::rc::Rc;

        use gtk::prelude::{FileChooserExt, NativeDialogExt};
        use tauri::Manager;

        let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
        let app_for_main = app.clone();
        app.run_on_main_thread(move || {
            let parent = app_for_main
                .get_webview_window("main")
                .and_then(|w| w.gtk_window().ok());
            let chooser = gtk::FileChooserNative::new(
                Some(&dialog_title),
                parent.as_ref(),
                gtk::FileChooserAction::Open,
                Some("Open"),
                Some("Cancel"),
            );
            chooser.set_modal(true);
            chooser.set_select_multiple(false);

            let mut added_any_filter = false;
            for f in &filters {
                let mut patterns = Vec::new();
                for ext in &f.extensions {
                    let cleaned = ext.trim().trim_start_matches('.');
                    if cleaned.is_empty() {
                        continue;
                    }
                    if cleaned == "*" {
                        patterns.push("*".to_string());
                    } else {
                        let lower = cleaned.to_lowercase();
                        let upper = cleaned.to_uppercase();
                        patterns.push(format!("*.{lower}"));
                        if upper != lower {
                            patterns.push(format!("*.{upper}"));
                        }
                        if cleaned != lower && cleaned != upper {
                            patterns.push(format!("*.{cleaned}"));
                        }
                    }
                }
                if patterns.is_empty() {
                    continue;
                }
                let gtk_filter = gtk::FileFilter::new();
                let name = f.name.trim();
                if !name.is_empty() {
                    gtk_filter.set_name(Some(name));
                }
                for pattern in patterns {
                    gtk_filter.add_pattern(&pattern);
                }
                chooser.add_filter(gtk_filter);
                added_any_filter = true;
            }
            if added_any_filter {
                let all_filter = gtk::FileFilter::new();
                all_filter.set_name(Some("All Files"));
                all_filter.add_pattern("*");
                chooser.add_filter(all_filter);
            }

            let tx_cell = RefCell::new(Some(tx));
            let holder: Rc<RefCell<Option<gtk::FileChooserNative>>> =
                Rc::new(RefCell::new(Some(chooser.clone())));
            let holder_cb = Rc::clone(&holder);

            chooser.connect_response(move |dlg, resp| {
                let picked = if resp == gtk::ResponseType::Accept {
                    dlg.filename().map(|p| p.to_string_lossy().to_string())
                } else {
                    None
                };
                if let Some(sender) = tx_cell.borrow_mut().take() {
                    let _ = sender.send(picked);
                }
                dlg.destroy();
                holder_cb.borrow_mut().take();
            });
            chooser.show();
        })
        .map_err(|e| DbError::Validation(format!("Failed to open file picker: {e}")))?;

        rx.await
            .map_err(|_| DbError::Validation("File picker channel closed".into()))
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri::Manager;
        let mut dialog = rfd::AsyncFileDialog::new().set_title(&dialog_title);
        let main_window = app.get_webview_window("main");
        if let Some(ref win) = main_window {
            dialog = dialog.set_parent(win);
        }
        for f in &filters {
            let ext_refs: Vec<&str> = f
                .extensions
                .iter()
                .map(|e| e.trim().trim_start_matches('.'))
                .filter(|e| !e.is_empty())
                .collect();
            if !ext_refs.is_empty() {
                dialog = dialog.add_filter(&f.name, &ext_refs);
            }
        }
        let handle = dialog.pick_file().await;
        Ok(handle.map(|h| h.path().to_string_lossy().to_string()))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, dialog_title, filters);
        Ok(None)
    }
}

#[tauri::command]
pub async fn scan_local_video_folder(
    db: State<'_, DbHandle>,
    input: crate::video::ScanLocalVideoFolderInput,
) -> Result<crate::video::ScannedVideoFolderResult, DbError> {
    crate::video::scan_local_video_folder(db.inner(), input).await
}

#[tauri::command]
pub async fn import_scanned_video_shows(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    input: crate::video::ImportScannedVideoShowsInput,
) -> Result<crate::video::ImportScannedVideoShowsResult, DbError> {
    crate::video::import_scanned_video_shows(db.inner(), media_store.inner(), input).await
}

#[tauri::command]
pub async fn check_ytdlp_status_cmd() -> crate::video::YtdlpStatus {
    crate::video::check_ytdlp_status().await
}

#[tauri::command]
pub fn get_ytdlp_cookie_config_cmd() -> crate::video::YtdlpCookieConfig {
    crate::video::get_ytdlp_cookie_config()
}

#[tauri::command]
pub fn update_ytdlp_cookie_config_cmd(
    config: crate::video::YtdlpCookieConfig,
) -> Result<crate::video::YtdlpCookieConfig, DbError> {
    crate::video::update_ytdlp_cookie_config(config)
}

#[tauri::command]
pub async fn inspect_youtube_url_cmd(
    url: String,
) -> Result<crate::video::YoutubeInspectResult, DbError> {
    crate::video::inspect_youtube_url(&url).await
}

#[tauri::command]
pub async fn import_youtube_video_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    req: crate::video::YoutubeImportRequest,
) -> Result<crate::video::YoutubeImportResult, DbError> {
    crate::video::import_youtube_video(db.inner(), media_store.inner(), req).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resolve_unit_video_stream_cmd(
    db: State<'_, DbHandle>,
    media_server: State<'_, crate::media_stream_server::LocalMediaStreamServer>,
    connect: State<'_, crate::connect::ConnectController>,
    unit_uid: String,
    quality: Option<crate::connect::ConnectVideoQuality>,
    start_seconds: Option<f64>,
    max_height: Option<u32>,
    force_refresh: Option<bool>,
) -> Result<crate::video::ResolvedVideoStream, DbError> {
    let unit_opt = db
        .read({
            let uid = unit_uid.clone();
            move |conn| Ok(crate::db::library::get_unit_by_uid(conn, &uid).ok())
        })
        .await?;

    let uri = unit_opt
        .as_ref()
        .and_then(|u| u.media_asset_uri.as_deref())
        .unwrap_or("")
        .trim()
        .to_string();

    let is_explicit_connect_uri = uri.starts_with("kyaru-connect://");
    let has_local_uri = !uri.is_empty() && !is_explicit_connect_uri;

    if !has_local_uri {
        if let Some(host) = connect.active_paired_host() {
            let eff_quality = quality.unwrap_or(connect.current_config().video_quality);
            let stream_url = media_server
                .connect_video_stream_url(&unit_uid, Some(eff_quality), start_seconds)
                .await?;
            return Ok(crate::video::ResolvedVideoStream {
                unit_uid,
                stream_url,
                is_external: false,
                is_connect_host_stream: true,
                connect_video_quality: Some(eff_quality),
                supports_transcode: host.ffmpeg_available,
                is_live: false,
                live_status: None,
                youtube_video_id: None,
                available_qualities: Vec::new(),
                active_quality: None,
            });
        }
        return Err(DbError::Validation("Unit has no bound video asset".into()));
    }

    if crate::video::is_youtube_url(&uri) {
        let info = crate::video::resolve_youtube_stream_info_with_options(
            &uri,
            max_height,
            false,
            force_refresh.unwrap_or(false),
        )
        .await?;
        let youtube_video_id = info
            .video_id
            .or_else(|| crate::youtube_chat::extract_youtube_video_id(&uri));
        return Ok(crate::video::ResolvedVideoStream {
            unit_uid,
            stream_url: info.stream_url,
            is_external: true,
            is_connect_host_stream: false,
            connect_video_quality: None,
            supports_transcode: false,
            is_live: info.is_live,
            live_status: info.live_status,
            youtube_video_id,
            available_qualities: info.available_qualities,
            active_quality: info.active_quality,
        });
    }
    if uri.starts_with("http://") || uri.starts_with("https://") {
        return Ok(crate::video::ResolvedVideoStream {
            unit_uid,
            stream_url: uri,
            is_external: true,
            is_connect_host_stream: false,
            connect_video_quality: None,
            supports_transcode: false,
            is_live: false,
            live_status: None,
            youtube_video_id: None,
            available_qualities: Vec::new(),
            active_quality: None,
        });
    }
    let stream_url = media_server.unit_stream_url(&unit_uid).await?;
    Ok(crate::video::ResolvedVideoStream {
        unit_uid,
        stream_url,
        is_external: false,
        is_connect_host_stream: false,
        connect_video_quality: None,
        supports_transcode: false,
        is_live: false,
        live_status: None,
        youtube_video_id: None,
        available_qualities: Vec::new(),
        active_quality: None,
    })
}

#[tauri::command]
pub async fn init_youtube_chat_cmd(
    url_or_id: String,
) -> Result<crate::youtube_chat::YoutubeChatSession, DbError> {
    crate::youtube_chat::init_youtube_chat(&url_or_id).await
}

#[tauri::command]
pub async fn poll_youtube_chat_cmd(
    input: crate::youtube_chat::PollYoutubeChatInput,
) -> Result<crate::youtube_chat::PollYoutubeChatResult, DbError> {
    crate::youtube_chat::poll_youtube_chat(input).await
}




// ---------------------------------------------------------------------------
// BitTorrent downloads (desktop only, device-local jobs; seeding disabled)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn search_nyaa_cmd(
    input: crate::torrent::nyaa::NyaaSearchInput,
) -> Result<Vec<crate::torrent::nyaa::NyaaSearchResult>, DbError> {
    crate::torrent::nyaa::search_nyaa(input).await
}

#[tauri::command]
pub async fn inspect_torrent_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    input: crate::torrent::InspectTorrentInput,
) -> Result<crate::torrent::TorrentInspectResult, DbError> {
    torrents.inspect(input).await
}

#[tauri::command]
pub async fn import_torrent_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    input: crate::torrent::ImportTorrentInput,
) -> Result<crate::torrent::ImportTorrentResult, DbError> {
    torrents.import(input).await
}

#[tauri::command]
pub async fn list_torrents_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
) -> Result<Vec<crate::torrent::TorrentJobSnapshot>, DbError> {
    Ok(torrents.list().await)
}

#[tauri::command]
pub async fn pause_torrent_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    info_hash: String,
) -> Result<(), DbError> {
    torrents.pause(&info_hash).await
}

#[tauri::command]
pub async fn resume_torrent_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    info_hash: String,
) -> Result<(), DbError> {
    torrents.resume(&info_hash).await
}

#[tauri::command]
pub async fn remove_torrent_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    info_hash: String,
    delete_files: bool,
) -> Result<(), DbError> {
    torrents.remove(&info_hash, delete_files).await
}

#[tauri::command]
pub async fn get_torrent_settings_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
) -> Result<crate::torrent::TorrentSettings, DbError> {
    Ok(torrents.settings())
}

#[tauri::command]
pub async fn update_torrent_settings_cmd(
    torrents: State<'_, crate::torrent::TorrentController>,
    settings: crate::torrent::TorrentSettings,
) -> Result<crate::torrent::TorrentSettings, DbError> {
    torrents.update_settings(settings).await
}

// ---------------------------------------------------------------------------
// Single-window native libmpv GPU underlay & MKV subtitle extraction
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_video_backend_capabilities_cmd(
    native_video: State<'_, crate::mpv::NativeVideoController>,
) -> crate::mpv::VideoBackendCapabilities {
    native_video.capabilities()
}

#[tauri::command]
pub async fn native_video_mount_cmd(
    window: tauri::WebviewWindow,
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    rect: crate::mpv::surface::SurfaceRect,
) -> Result<crate::mpv::NativeVideoState, DbError> {
    if !native_video.has_plugin_plan() {
        sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    }
    native_video.mount(&window, rect)
}

#[tauri::command]
pub fn native_video_set_rect_cmd(
    window: tauri::WebviewWindow,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    rect: crate::mpv::surface::SurfaceRect,
) -> Result<(), DbError> {
    native_video.set_rect(&window, rect)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn native_video_load_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    media_server: State<'_, crate::media_stream_server::LocalMediaStreamServer>,
    torrents: State<'_, crate::torrent::TorrentController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    unit_uid: String,
    max_height: Option<u32>,
    force_refresh: Option<bool>,
) -> Result<crate::mpv::NativeVideoLoadResult, DbError> {
    let mount_gen = native_video.current_mount_generation();
    let uid_lookup = unit_uid.clone();
    let unit = db
        .read(move |conn| crate::db::library::get_unit_by_uid(conn, &uid_lookup))
        .await?;
    let uri = unit.media_asset_uri.clone().unwrap_or_default();
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return Err(DbError::Validation("Unit has no bound video asset".into()));
    }
    if crate::media_server::is_media_server_uri(trimmed) {
        let stream_url = media_server.unit_stream_url(&unit_uid).await?;
        return native_video.load_source(&unit_uid, &stream_url, false, Some(mount_gen));
    }
    if crate::video::is_youtube_url(trimmed) {
        let info = crate::video::resolve_youtube_stream_info_with_options(
            trimmed,
            max_height,
            true,
            force_refresh.unwrap_or(false),
        )
        .await?;
        let video_id = info
            .video_id
            .or_else(|| crate::youtube_chat::extract_youtube_video_id(trimmed))
            .or_else(|| crate::mpv::plugins::extract_youtube_video_id(trimmed));
        let referer = video_id
            .as_deref()
            .map(|id| format!("https://www.youtube.com/watch?v={id}"));
        let mut res = native_video.load_source_with_referer(
            &unit_uid,
            &info.stream_url,
            false,
            Some(mount_gen),
            referer.as_deref(),
            info.audio_url.as_deref(),
            info.user_agent.as_deref(),
            Some(&info.http_headers),
            info.cookies.as_deref(),
        )?;
        res.is_live = info.is_live;
        res.live_status = info.live_status;
        res.youtube_video_id = video_id;
        res.available_qualities = info.available_qualities;
        res.active_quality = info.active_quality;
        return Ok(res);
    }
    if let Ok(Some(path)) =
        crate::media_assets::resolve_unit_backing_file(&unit, media_store.inner())
    {
        if let Some((info_hash, file_index, _size)) = torrents.incomplete_stream_target(&path) {
            let torrent_uri = format!("kyaru-torrent://{info_hash}/{file_index}");
            return native_video.load_source(&unit_uid, &torrent_uri, true, Some(mount_gen));
        }
        return native_video.load_source(
            &unit_uid,
            &path.to_string_lossy(),
            false,
            Some(mount_gen),
        );
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return native_video.load_source(&unit_uid, trimmed, false, Some(mount_gen));
    }
    Err(DbError::Validation("Video file is not available locally".into()))
}

#[tauri::command]
pub fn native_video_command_cmd(
    native_video: State<'_, crate::mpv::NativeVideoController>,
    command: crate::mpv::NativeVideoCommand,
) -> Result<crate::mpv::NativeVideoState, DbError> {
    native_video.command(command)
}

#[tauri::command]
pub fn native_video_unmount_cmd(
    window: tauri::WebviewWindow,
    native_video: State<'_, crate::mpv::NativeVideoController>,
) -> Result<(), DbError> {
    native_video.unmount(&window)
}

#[tauri::command]
pub async fn extract_embedded_unit_subtitle_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    torrents: State<'_, crate::torrent::TorrentController>,
    unit_uid: String,
    track_index: usize,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    let uid_lookup = unit_uid.clone();
    let unit = db
        .read(move |conn| crate::db::library::get_unit_by_uid(conn, &uid_lookup))
        .await?;
    let path = crate::media_assets::resolve_unit_backing_file(&unit, media_store.inner())?
        .ok_or_else(|| DbError::NotFound("No local video file bound for this unit".into()))?;
    if torrents.incomplete_stream_target(&path).is_some() {
        return Err(DbError::Validation(
            "Embedded subtitle extraction is deferred while the torrent is still downloading; live subtitle text is active until complete".into(),
        ));
    }
    let extracted = tokio::task::spawn_blocking(move || {
        crate::mpv::mkv::extract_mkv_subtitle_path(&path, track_index)
    })
    .await
    .map_err(|e| DbError::Validation(format!("Subtitle extraction task failed: {e}")))??;

    let label = extracted
        .info
        .title
        .clone()
        .or_else(|| extracted.info.language.clone())
        .unwrap_or_else(|| format!("Track {}", extracted.info.track_index + 1));

    Ok(crate::video::VideoSubtitleTrack {
        unit_uid,
        subtitle_asset_uri: None,
        file_name: Some(format!("{label}.{}", extracted.format)),
        format: Some(extracted.format),
        source: Some("embedded".into()),
        cues: extracted.cues,
    })
}

#[tauri::command]
pub fn capture_native_video_frame_cmd(
    native_video: State<'_, crate::mpv::NativeVideoController>,
    max_width: Option<u32>,
) -> Result<String, DbError> {
    native_video.capture_frame_webp(max_width)
}

// ---------------------------------------------------------------------------
// Watch subtitle annotations, cue media slicing & Update Last Card
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn annotate_subtitle_cues_cmd(
    db: State<'_, DbHandle>,
    req: crate::watch_mining::AnnotateSubtitleCuesRequest,
) -> Result<crate::watch_mining::AnnotateSubtitleCuesResponse, DbError> {
    crate::watch_mining::annotate_subtitle_cues(db.inner(), req).await
}

#[tauri::command]
pub async fn get_watch_mining_settings_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::watch_mining::WatchMiningSettings, DbError> {
    db.read(crate::watch_mining::WatchMiningSettings::load).await
}

#[tauri::command]
pub async fn update_watch_mining_settings_cmd(
    db: State<'_, DbHandle>,
    settings: crate::watch_mining::WatchMiningSettings,
) -> Result<crate::watch_mining::WatchMiningSettings, DbError> {
    let device_id = db.device_id().to_string();
    db.write(DbPriority::High, move |conn| settings.save(conn, &device_id))
        .await
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractCueAudioRequest {
    pub unit_uid: String,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub audio_stream_index: Option<usize>,
    pub format: Option<crate::watch_mining::CueAudioFormat>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureCueAvifRequest {
    pub unit_uid: String,
    pub start_seconds: f64,
    pub end_seconds: f64,
}

#[tauri::command]
pub async fn extract_cue_audio_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    media_server: State<'_, crate::media_stream_server::LocalMediaStreamServer>,
    torrents: State<'_, crate::torrent::TorrentController>,
    req: ExtractCueAudioRequest,
) -> Result<crate::watch_mining::ExtractedCueMedia, DbError> {
    let uid_lookup = req.unit_uid.clone();
    let (unit, cfg) = db
        .read(move |conn| {
            Ok((
                crate::db::library::get_unit_by_uid(conn, &uid_lookup)?,
                crate::watch_mining::WatchMiningSettings::load(conn)?,
            ))
        })
        .await?;
    let fmt = req.format.unwrap_or(cfg.audio_format);
    let idx = req.audio_stream_index.unwrap_or(0);
    let start_seconds = req.start_seconds;
    let end_seconds = req.end_seconds;

    if let Some(uri) = unit.media_asset_uri.as_deref() {
        if crate::media_server::is_media_server_uri(uri) {
            let stream_url = media_server.unit_stream_url(&req.unit_uid).await?;
            return tokio::task::spawn_blocking(move || {
                crate::watch_mining::extract_cue_audio_clip_from_source(
                    &stream_url,
                    start_seconds,
                    end_seconds,
                    idx,
                    fmt,
                )
            })
            .await
            .map_err(|e| DbError::Validation(format!("Audio clip task failed: {e}")))?;
        }
    }

    let path = crate::media_assets::resolve_unit_backing_file(&unit, media_store.inner())?
        .ok_or_else(|| DbError::NotFound("No local video file bound for this unit".into()))?;
    if torrents.incomplete_stream_target(&path).is_some() {
        return Err(DbError::Validation(
            "Audio slicing is unavailable while the torrent is still downloading".into(),
        ));
    }
    tokio::task::spawn_blocking(move || {
        crate::watch_mining::extract_cue_audio_clip(&path, start_seconds, end_seconds, idx, fmt)
    })
    .await
    .map_err(|e| DbError::Validation(format!("Audio clip task failed: {e}")))?
}

#[tauri::command]
pub async fn capture_cue_avif_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    media_server: State<'_, crate::media_stream_server::LocalMediaStreamServer>,
    torrents: State<'_, crate::torrent::TorrentController>,
    req: CaptureCueAvifRequest,
) -> Result<crate::watch_mining::ExtractedCueMedia, DbError> {
    let uid_lookup = req.unit_uid.clone();
    let (unit, cfg) = db
        .read(move |conn| {
            Ok((
                crate::db::library::get_unit_by_uid(conn, &uid_lookup)?,
                crate::watch_mining::WatchMiningSettings::load(conn)?,
            ))
        })
        .await?;
    let start_seconds = req.start_seconds;
    let end_seconds = req.end_seconds;

    if let Some(uri) = unit.media_asset_uri.as_deref() {
        if crate::media_server::is_media_server_uri(uri) {
            let stream_url = media_server.unit_stream_url(&req.unit_uid).await?;
            return tokio::task::spawn_blocking(move || {
                crate::watch_mining::extract_animated_avif_clip_from_source(
                    &stream_url,
                    start_seconds,
                    end_seconds,
                    &cfg,
                )
            })
            .await
            .map_err(|e| DbError::Validation(format!("Animated AVIF task failed: {e}")))?;
        }
    }

    let path = crate::media_assets::resolve_unit_backing_file(&unit, media_store.inner())?
        .ok_or_else(|| DbError::NotFound("No local video file bound for this unit".into()))?;
    if torrents.incomplete_stream_target(&path).is_some() {
        return Err(DbError::Validation(
            "Animated AVIF capture is unavailable while the torrent is still downloading".into(),
        ));
    }
    tokio::task::spawn_blocking(move || {
        crate::watch_mining::extract_animated_avif_clip(&path, start_seconds, end_seconds, &cfg)
    })
    .await
    .map_err(|e| DbError::Validation(format!("Animated AVIF task failed: {e}")))?
}

#[tauri::command]
pub async fn update_last_anki_card_cmd(
    db: State<'_, DbHandle>,
    telemetry: State<'_, TelemetryRuntime>,
    input: crate::dictionary::UpdateLastAnkiCardInput,
) -> Result<crate::dictionary::UpdateLastAnkiCardResult, DbError> {
    crate::dictionary::update_last_anki_card(db.inner(), telemetry.inner(), input).await
}

#[tauri::command]
pub async fn browse_anki_note_cmd(
    db: State<'_, DbHandle>,
    note_id: i64,
) -> Result<(), DbError> {
    crate::dictionary::browse_anki_note(db.inner(), note_id).await
}

#[tauri::command]
pub async fn get_embedded_hachidori_status_cmd(
    db: State<'_, DbHandle>,
    hachidori: State<'_, crate::hachidori::HachidoriHostController>,
) -> Result<crate::hachidori::EmbeddedHachidoriStatus, DbError> {
    let port = db
        .read(crate::dictionary::DictionaryConfig::load)
        .await?
        .embedded_port;
    Ok(hachidori.status(port, false))
}

#[tauri::command]
pub async fn install_embedded_hachidori_cmd(
    db: State<'_, DbHandle>,
    hachidori: State<'_, crate::hachidori::HachidoriHostController>,
) -> Result<crate::hachidori::EmbeddedHachidoriStatus, DbError> {
    hachidori.stop().await;
    let res = crate::hachidori::install_from_official_release(hachidori.root_dir()).await;
    let port = db
        .read(crate::dictionary::DictionaryConfig::load)
        .await?
        .embedded_port;
    hachidori.start_or_restart(port).await;
    res?;
    Ok(hachidori.status(port, false))
}

#[tauri::command]
pub async fn import_embedded_hachidori_zip_cmd(
    db: State<'_, DbHandle>,
    hachidori: State<'_, crate::hachidori::HachidoriHostController>,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<crate::hachidori::EmbeddedHachidoriStatus, DbError> {
    let _ = file_name;
    hachidori.stop().await;
    let res = crate::hachidori::install_from_zip_bytes(hachidori.root_dir(), &bytes).await;
    let port = db
        .read(crate::dictionary::DictionaryConfig::load)
        .await?
        .embedded_port;
    hachidori.start_or_restart(port).await;
    res?;
    Ok(hachidori.status(port, false))
}

#[tauri::command]
pub async fn uninstall_embedded_hachidori_cmd(
    db: State<'_, DbHandle>,
    hachidori: State<'_, crate::hachidori::HachidoriHostController>,
) -> Result<crate::hachidori::EmbeddedHachidoriStatus, DbError> {
    hachidori.stop().await;
    crate::hachidori::uninstall_extension(hachidori.root_dir())?;
    let port = db
        .read(crate::dictionary::DictionaryConfig::load)
        .await?
        .embedded_port;
    Ok(hachidori.status(port, false))
}

#[tauri::command]
pub async fn get_hoshi_android_config_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::hoshi_android::HoshiAndroidConfig, DbError> {
    crate::hoshi_android::get_config(db.inner()).await
}

#[tauri::command]
pub async fn update_hoshi_android_config_cmd(
    db: State<'_, DbHandle>,
    update: crate::hoshi_android::HoshiAndroidConfigUpdate,
) -> Result<crate::hoshi_android::HoshiAndroidConfig, DbError> {
    crate::hoshi_android::update_config(db.inner(), update).await
}

#[tauri::command]
pub async fn preview_hoshi_android_sync_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    sync: State<'_, crate::sync::SyncController>,
    mut request: crate::hoshi_android::HoshiAndroidRunRequest,
) -> Result<crate::hoshi_android::HoshiAndroidSyncReport, DbError> {
    request.dry_run = true;
    crate::hoshi_android::run_configured_sync(
        db.inner(),
        media_assets.inner(),
        epub_cache.inner(),
        sync.inner(),
        request,
    )
    .await
}

#[tauri::command]
pub async fn run_hoshi_android_sync_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    sync: State<'_, crate::sync::SyncController>,
    mut request: crate::hoshi_android::HoshiAndroidRunRequest,
) -> Result<crate::hoshi_android::HoshiAndroidSyncReport, DbError> {
    request.dry_run = false;
    crate::hoshi_android::run_configured_sync(
        db.inner(),
        media_assets.inner(),
        epub_cache.inner(),
        sync.inner(),
        request,
    )
    .await
}

#[tauri::command]
pub async fn import_hoshi_android_archive_cmd(
    db: State<'_, DbHandle>,
    media_assets: State<'_, crate::media_assets::MediaAssetStore>,
    epub_cache: State<'_, crate::epub::EpubCache>,
    input: crate::hoshi_android::ImportHoshiArchiveInput,
) -> Result<crate::hoshi_android::HoshiAndroidSyncReport, DbError> {
    crate::hoshi_android::import_hoshi_android_archive(
        db.inner(),
        media_assets.inner(),
        epub_cache.inner(),
        input,
    )
    .await
}

#[tauri::command]
pub async fn export_hoshi_android_archive_cmd(
    db: State<'_, DbHandle>,
    input: crate::hoshi_android::ExportHoshiArchiveInput,
) -> Result<crate::hoshi_android::ExportHoshiArchiveResult, DbError> {
    crate::hoshi_android::export_hoshi_android_archive(db.inner(), input).await
}

#[tauri::command]
pub async fn inspect_webnovel_url_cmd(
    webnovels: State<'_, crate::webnovel::WebnovelController>,
    url: String,
) -> Result<crate::webnovel::WebnovelInspectResult, DbError> {
    webnovels.inspect_url(&url).await
}

#[tauri::command]
pub async fn download_webnovel_cmd(
    webnovels: State<'_, crate::webnovel::WebnovelController>,
    request: crate::webnovel::WebnovelDownloadRequest,
) -> Result<crate::webnovel::WebnovelDownloadResult, DbError> {
    webnovels.download_and_import(request).await
}

#[tauri::command]
pub async fn check_webnovel_updates_cmd(
    webnovels: State<'_, crate::webnovel::WebnovelController>,
    work_uid: String,
) -> Result<crate::webnovel::WebnovelCheckUpdateResult, DbError> {
    webnovels.check_for_updates(&work_uid).await
}

#[tauri::command]
pub async fn update_webnovel_cmd(
    webnovels: State<'_, crate::webnovel::WebnovelController>,
    request: crate::webnovel::WebnovelUpdateRequest,
) -> Result<crate::webnovel::WebnovelDownloadResult, DbError> {
    webnovels.update_work(request).await
}

#[tauri::command]
pub fn cancel_webnovel_job_cmd(
    webnovels: State<'_, crate::webnovel::WebnovelController>,
    job_id: String,
) -> bool {
    webnovels.cancel_job(&job_id)
}

// ---------------------------------------------------------------------------
// Self-Hosted Media Servers (Jellyfin & Plex)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_media_servers_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
) -> Result<Vec<crate::media_server::MediaServerSummary>, DbError> {
    media_servers.list_servers().await
}

#[tauri::command]
pub async fn save_media_server_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    sync: State<'_, crate::sync::SyncController>,
    input: crate::media_server::SaveMediaServerInput,
) -> Result<crate::media_server::MediaServerSummary, DbError> {
    let res = media_servers.save_server(input).await?;
    sync.mark_dirty_if_opt_in(true, false).await;
    Ok(res)
}

#[tauri::command]
pub async fn delete_media_server_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    sync: State<'_, crate::sync::SyncController>,
    server_uid: String,
) -> Result<(), DbError> {
    media_servers.delete_server(&server_uid).await?;
    sync.mark_dirty_if_opt_in(true, false).await;
    Ok(())
}

#[tauri::command]
pub async fn test_media_server_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    server_uid: String,
) -> Result<crate::media_server::MediaServerTestResult, DbError> {
    media_servers.test_server(&server_uid).await
}

#[tauri::command]
pub async fn sign_in_jellyfin_server_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    sync: State<'_, crate::sync::SyncController>,
    input: crate::media_server::JellyfinSignInInput,
) -> Result<crate::media_server::MediaServerSummary, DbError> {
    let res = media_servers.sign_in_jellyfin(input).await?;
    sync.mark_dirty_if_opt_in(true, false).await;
    Ok(res)
}

#[tauri::command]
pub async fn list_jellyfin_users_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    input: crate::media_server::ListJellyfinUsersInput,
) -> Result<Vec<crate::media_server::JellyfinUserOption>, DbError> {
    media_servers.list_jellyfin_users(input).await
}

#[tauri::command]
pub async fn start_plex_pin_auth_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
) -> Result<crate::media_server::PlexPinStartResult, DbError> {
    media_servers.start_plex_pin().await
}

#[tauri::command]
pub async fn poll_plex_pin_auth_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    pin_id: u64,
) -> Result<crate::media_server::PlexPinPollResult, DbError> {
    media_servers.poll_plex_pin(pin_id).await
}

#[tauri::command]
pub async fn complete_plex_pin_server_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    sync: State<'_, crate::sync::SyncController>,
    input: crate::media_server::CompletePlexPinServerInput,
) -> Result<crate::media_server::MediaServerSummary, DbError> {
    let res = media_servers.complete_plex_pin_server(input).await?;
    sync.mark_dirty_if_opt_in(true, false).await;
    Ok(res)
}

#[tauri::command]
pub async fn list_media_server_libraries_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    server_uid: String,
) -> Result<Vec<crate::media_server::MediaServerLibrary>, DbError> {
    media_servers.list_libraries(&server_uid).await
}

#[tauri::command]
pub async fn list_media_server_series_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    server_uid: String,
    library_id: String,
    search_query: Option<String>,
) -> Result<Vec<crate::media_server::MediaServerSeries>, DbError> {
    media_servers
        .list_series(&server_uid, &library_id, search_query.as_deref())
        .await
}

#[tauri::command]
pub async fn get_media_server_series_detail_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    server_uid: String,
    series_id: String,
) -> Result<crate::media_server::MediaServerSeriesDetail, DbError> {
    media_servers.get_series_detail(&server_uid, &series_id).await
}

#[tauri::command]
pub async fn get_media_server_poster_url_cmd(
    media_server: State<'_, crate::media_stream_server::LocalMediaStreamServer>,
    server_uid: String,
    item_id: String,
) -> Result<String, DbError> {
    media_server.poster_url(&server_uid, &item_id).await
}

#[tauri::command]
pub async fn import_media_server_series_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    input: crate::media_server::ImportMediaServerSeriesInput,
) -> Result<crate::media_server::ImportMediaServerSeriesResult, DbError> {
    media_servers.import_series(input).await
}

#[tauri::command]
pub async fn refresh_media_server_work_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    work_uid: String,
) -> Result<crate::media_server::RefreshMediaServerWorkResult, DbError> {
    media_servers.refresh_work_episodes(&work_uid).await
}

#[tauri::command]
pub async fn prepare_media_server_playback_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    unit_uid: String,
) -> Result<crate::media_server::MediaServerPlaybackContext, DbError> {
    media_servers.prepare_episode_playback(&unit_uid).await
}

#[tauri::command]
pub async fn fetch_media_server_subtitle_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    input: crate::media_server::FetchMediaServerSubtitleInput,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    media_servers.fetch_and_attach_subtitle_track(input).await
}

#[tauri::command]
pub async fn report_media_server_progress_cmd(
    media_servers: State<'_, crate::media_server::MediaServerController>,
    input: crate::media_server::ReportMediaServerProgressInput,
) -> Result<(), DbError> {
    media_servers.report_playback_progress(input).await
}

// ---------------------------------------------------------------------------
// Jimaku Japanese Subtitle Search & User API Key Config
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_jimaku_config_cmd(
    db: State<'_, DbHandle>,
) -> Result<crate::jimaku::JimakuConfigSummary, DbError> {
    crate::jimaku::get_config(db.inner()).await
}

#[tauri::command]
pub async fn save_jimaku_config_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    input: crate::jimaku::SaveJimakuConfigInput,
) -> Result<crate::jimaku::JimakuConfigSummary, DbError> {
    let res = crate::jimaku::save_config(db.inner(), input).await?;
    sync.mark_dirty_if_opt_in(false, true).await;
    Ok(res)
}

#[tauri::command]
pub async fn test_jimaku_connection_cmd(
    db: State<'_, DbHandle>,
    input: Option<crate::jimaku::TestJimakuConnectionInput>,
) -> Result<crate::jimaku::JimakuTestResult, DbError> {
    let override_key = input.and_then(|i| i.api_key);
    crate::jimaku::test_connection(db.inner(), override_key).await
}

#[tauri::command]
pub async fn search_jimaku_entries_cmd(
    db: State<'_, DbHandle>,
    input: crate::jimaku::JimakuSearchInput,
) -> Result<Vec<crate::jimaku::JimakuEntry>, DbError> {
    crate::jimaku::search_entries(db.inner(), input).await
}

#[tauri::command]
pub async fn list_jimaku_entry_files_cmd(
    db: State<'_, DbHandle>,
    entry_id: u64,
    episode: Option<u32>,
    name_filter: Option<String>,
) -> Result<Vec<crate::jimaku::JimakuFile>, DbError> {
    crate::jimaku::list_entry_files(db.inner(), entry_id, episode, name_filter.as_deref()).await
}

#[tauri::command]
pub async fn inspect_jimaku_archive_cmd(
    input: crate::jimaku::JimakuInspectArchiveInput,
) -> Result<crate::jimaku::JimakuArchivePreview, DbError> {
    crate::jimaku::inspect_archive_file(input).await
}

#[tauri::command]
pub async fn download_jimaku_subtitle_cmd(
    db: State<'_, DbHandle>,
    media_store: State<'_, crate::media_assets::MediaAssetStore>,
    input: crate::jimaku::JimakuDownloadSubtitleInput,
) -> Result<crate::video::VideoSubtitleTrack, DbError> {
    crate::jimaku::download_and_attach_subtitle(db.inner(), media_store.inner(), input).await
}

// ---------------------------------------------------------------------------
// Embedded libmpv Plugins, Scripts & script-opts
// ---------------------------------------------------------------------------

async fn sync_mpv_plugin_plan(
    db: &DbHandle,
    sync: &crate::sync::SyncController,
    native_video: &crate::mpv::NativeVideoController,
) {
    if let Ok(cfg) = crate::mpv::plugins::get_config(db).await {
        let plan = crate::mpv::plugins::build_runtime_plan_from_config(sync.app_data_dir(), &cfg);
        native_video.set_plugin_plan(plan);
    }
}

#[tauri::command]
pub async fn get_mpv_plugins_overview_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
) -> Result<crate::mpv::plugins::MpvPluginsOverview, DbError> {
    crate::mpv::plugins::get_overview(db.inner(), sync.app_data_dir()).await
}

#[tauri::command]
pub async fn update_mpv_plugins_config_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    input: crate::mpv::plugins::UpdateMpvPluginsConfigInput,
) -> Result<crate::mpv::plugins::MpvPluginsOverview, DbError> {
    let _ = crate::mpv::plugins::update_config(db.inner(), input).await?;
    sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    crate::mpv::plugins::get_overview(db.inner(), sync.app_data_dir()).await
}

#[tauri::command]
pub async fn install_mpv_plugin_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    plugin_id: String,
) -> Result<crate::mpv::plugins::MpvPluginsOverview, DbError> {
    let overview =
        crate::mpv::plugins::install_curated_plugin(db.inner(), sync.app_data_dir(), &plugin_id)
            .await?;
    sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    Ok(overview)
}

#[tauri::command]
pub async fn set_mpv_plugin_enabled_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    plugin_id: String,
    enabled: bool,
) -> Result<crate::mpv::plugins::MpvPluginsOverview, DbError> {
    let _ = crate::mpv::plugins::set_plugin_enabled(db.inner(), &plugin_id, enabled).await?;
    sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    crate::mpv::plugins::get_overview(db.inner(), sync.app_data_dir()).await
}

#[tauri::command]
pub async fn uninstall_mpv_plugin_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    plugin_id: String,
) -> Result<crate::mpv::plugins::MpvPluginsOverview, DbError> {
    let overview =
        crate::mpv::plugins::uninstall_plugin(db.inner(), sync.app_data_dir(), &plugin_id).await?;
    sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    Ok(overview)
}

#[tauri::command]
pub async fn get_mpv_script_opt_cmd(
    sync: State<'_, crate::sync::SyncController>,
    name: String,
) -> Result<crate::mpv::plugins::MpvScriptOptFile, DbError> {
    crate::mpv::plugins::read_script_opt(sync.app_data_dir(), &name)
}

#[tauri::command]
pub async fn save_mpv_script_opt_cmd(
    db: State<'_, DbHandle>,
    sync: State<'_, crate::sync::SyncController>,
    native_video: State<'_, crate::mpv::NativeVideoController>,
    input: crate::mpv::plugins::SaveMpvScriptOptInput,
) -> Result<crate::mpv::plugins::MpvScriptOptFile, DbError> {
    let saved = crate::mpv::plugins::save_script_opt(sync.app_data_dir(), input)?;
    sync_mpv_plugin_plan(db.inner(), sync.inner(), native_video.inner()).await;
    Ok(saved)
}

pub(crate) fn validate_external_browser_url(raw: &str) -> Result<String, DbError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DbError::Validation("URL cannot be empty".to_string()));
    }
    if trimmed.len() > 4096 {
        return Err(DbError::Validation("URL is too long".to_string()));
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(DbError::Validation(
            "URL contains invalid control characters".to_string(),
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| DbError::Validation(format!("Invalid URL: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(DbError::Validation(format!(
                "Unsupported URL scheme '{other}'; only http and https are allowed"
            )));
        }
    }
    if parsed.host_str().is_none() {
        return Err(DbError::Validation(
            "URL must include a valid host".to_string(),
        ));
    }
    Ok(parsed.to_string())
}

#[cfg(target_os = "linux")]
fn configure_linux_browser_env(cmd: &mut std::process::Command) {
    // When running inside an AppImage, strip AppImage-injected library/GTK paths so
    // the user's system browser (Firefox, Brave, Chromium, Zen, etc.) launches cleanly.
    if std::env::var_os("APPIMAGE").is_some() {
        if let Some(orig) = std::env::var_os("APPIMAGE_ORIG_LD_LIBRARY_PATH") {
            cmd.env("LD_LIBRARY_PATH", orig);
        } else {
            cmd.env_remove("LD_LIBRARY_PATH");
        }
        cmd.env_remove("LD_PRELOAD");
        cmd.env_remove("GTK_PATH");
    }
}

#[cfg(target_os = "linux")]
fn try_spawn_launcher(program: &str, args: &[&str]) -> bool {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_linux_browser_env(&mut cmd);

    let Ok(mut child) = cmd.spawn() else {
        return false;
    };

    // Wait briefly for immediate launcher failures (e.g. xdg-open exiting with code 3/4)
    // without blocking if the launcher keeps the browser process attached.
    let deadline = Instant::now() + Duration::from_millis(200);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return true,
        }
    }
}

pub(crate) fn open_external_url_in_os_browser(raw_url: &str) -> Result<(), DbError> {
    let url = validate_external_browser_url(raw_url)?;

    #[cfg(target_os = "linux")]
    {
        if try_spawn_launcher("xdg-open", &[&url])
            || try_spawn_launcher("gio", &["open", &url])
            || try_spawn_launcher("kde-open5", &[&url])
            || try_spawn_launcher("kde-open", &[&url])
        {
            return Ok(());
        }
        if let Ok(browser_env) = std::env::var("BROWSER") {
            for candidate in browser_env.split(':').map(str::trim).filter(|s| !s.is_empty()) {
                let mut parts = candidate.split_whitespace();
                if let Some(bin) = parts.next() {
                    let mut args: Vec<&str> = parts.collect();
                    args.push(&url);
                    if try_spawn_launcher(bin, &args) {
                        return Ok(());
                    }
                }
            }
        }
        Err(DbError::Io(std::io::Error::other(
            "Could not launch the system browser (tried xdg-open, gio open, kde-open, and $BROWSER).",
        )))
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        Command::new("open")
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| DbError::Io(std::io::Error::other(format!("Failed to launch browser via open: {e}"))))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::process::{Command, Stdio};
        // Use rundll32 url.dll,FileProtocolHandler so '&' query parameters in OAuth URLs
        // are never interpreted as cmd.exe command separators.
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| DbError::Io(std::io::Error::other(format!("Failed to launch system browser: {e}"))))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = url;
        Err(DbError::Io(std::io::Error::other(
            "Opening external URLs is not supported on this platform",
        )))
    }
}

pub(crate) fn open_external_url_with_app(
    app: Option<&tauri::AppHandle>,
    raw_url: &str,
) -> Result<(), DbError> {
    let url = validate_external_browser_url(raw_url)?;

    #[cfg(target_os = "android")]
    {
        let handle = app.ok_or_else(|| {
            DbError::Io(std::io::Error::other(
                "AppHandle is unavailable to launch external browser on Android",
            ))
        })?;
        tauri_plugin_opener::OpenerExt::opener(handle)
            .open_url(url, None::<&str>)
            .map_err(|e| {
                DbError::Io(std::io::Error::other(format!(
                    "Failed to launch Android browser via opener: {e}"
                )))
            })?;
        Ok(())
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        open_external_url_in_os_browser(&url)
    }
}

#[tauri::command]
pub async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), DbError> {
    #[cfg(target_os = "android")]
    {
        open_external_url_with_app(Some(&app), &url)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        tokio::task::spawn_blocking(move || open_external_url_in_os_browser(&url))
            .await
            .map_err(|e| {
                DbError::Io(std::io::Error::other(format!(
                    "Browser launch task failed: {e}"
                )))
            })?
    }
}

// ---------------------------------------------------------------------------
// Kyaru Connect (Direct TLS Peer-to-Peer Sync, Streaming & Remote Dictionary)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_connect_status_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<crate::connect::ConnectStatus, DbError> {
    Ok(connect.get_status().await)
}

#[tauri::command]
pub async fn update_connect_config_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectConfigUpdate,
) -> Result<crate::connect::ConnectStatus, DbError> {
    connect.update_config(input).await
}

#[tauri::command]
pub async fn create_connect_pairing_ticket_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<crate::connect::PairingTicketInfo, DbError> {
    connect.create_pairing_ticket().await
}

#[tauri::command]
pub async fn respond_connect_pairing_request_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectApprovePairingInput,
) -> Result<crate::connect::PendingPairingRequest, DbError> {
    connect.respond_pairing_request(input).await
}

#[tauri::command]
pub async fn revoke_connect_client_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    device_id: String,
) -> Result<crate::connect::ConnectStatus, DbError> {
    connect.revoke_client(&device_id).await
}

#[tauri::command]
pub async fn regenerate_connect_host_cert_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<crate::connect::ConnectStatus, DbError> {
    connect.regenerate_host_cert().await
}

#[tauri::command]
pub async fn discover_connect_lan_hosts_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<Vec<crate::connect::DiscoveredLanHost>, DbError> {
    connect.discover_lan_hosts().await
}

#[tauri::command]
pub async fn pair_connect_with_uri_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectPairingUriInput,
) -> Result<crate::connect::PairedHostSummary, DbError> {
    connect.pair_with_uri(input).await
}

#[tauri::command]
pub async fn request_connect_pairing_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectPairRequestInput,
) -> Result<crate::connect::ConnectPairRequestResult, DbError> {
    connect.request_pairing(input).await
}

#[tauri::command]
pub async fn poll_connect_pairing_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    host_url: String,
    request_id: String,
) -> Result<crate::connect::ConnectPairRequestResult, DbError> {
    connect.poll_pairing(&host_url, &request_id).await
}

#[tauri::command]
pub async fn complete_connect_pin_pairing_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectCompletePinInput,
) -> Result<crate::connect::PairedHostSummary, DbError> {
    connect.complete_pin_pairing(input).await
}

#[tauri::command]
pub async fn switch_connect_host_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    host_id: Option<String>,
) -> Result<crate::connect::ConnectStatus, DbError> {
    connect.switch_host(host_id).await
}

#[tauri::command]
pub async fn remove_connect_host_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    host_id: String,
) -> Result<crate::connect::ConnectStatus, DbError> {
    connect.remove_host(&host_id).await
}

#[tauri::command]
pub async fn run_connect_sync_now_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    reason: Option<String>,
) -> Result<crate::sync::SyncRunResult, String> {
    connect
        .run_sync_now(reason)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn refresh_connect_watch_shelf_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<Vec<crate::video::WatchShelfWork>, DbError> {
    connect.refresh_watch_shelf(false).await
}

#[tauri::command]
pub async fn download_connect_video_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    unit_uid: String,
) -> Result<crate::connect::DownloadConnectVideoResult, DbError> {
    connect.download_connect_video(&unit_uid).await
}

#[tauri::command]
pub async fn lookup_connect_host_dictionary_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    text: String,
    scan_length: Option<usize>,
) -> Result<crate::dictionary::DictionaryLookupResponse, DbError> {
    connect.lookup_host_dictionary(&text, scan_length).await
}

#[tauri::command]
pub async fn respond_connect_dictionary_lookup_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::ConnectDictLookupResponseInput,
) -> Result<crate::connect::ConnectAck, DbError> {
    connect.respond_dictionary_lookup(input)?;
    Ok(crate::connect::ConnectAck { ok: true })
}

// =========================================================================
// Play — Game Hooking, Engine Manager & Workbench (M9a)
// =========================================================================

#[tauri::command]
pub async fn list_play_shelf_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::PlayShelfGame>, DbError> {
    play.list_play_shelf(false).await
}

#[tauri::command]
pub async fn save_play_game_profile_cmd(
    play: State<'_, crate::play::PlayController>,
    input: crate::play::SaveGameProfileInput,
) -> Result<crate::play::GameLaunchProfile, DbError> {
    play.save_game_profile(input).await
}

#[tauri::command]
pub async fn delete_play_game_profile_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<(), DbError> {
    play.delete_game_profile(&work_uid)
}

#[tauri::command]
pub async fn get_play_engines_overview_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::HookEnginesOverview, DbError> {
    Ok(play.get_engines_overview(false))
}

#[tauri::command]
pub async fn install_play_engine_cmd(
    play: State<'_, crate::play::PlayController>,
    package_id: crate::play::EnginePackageId,
) -> Result<crate::play::EnginePackageStatus, DbError> {
    play.install_engine(package_id).await
}

#[tauri::command]
pub async fn uninstall_play_engine_cmd(
    play: State<'_, crate::play::PlayController>,
    package_id: crate::play::EnginePackageId,
) -> Result<crate::play::EnginePackageStatus, DbError> {
    play.uninstall_engine(package_id)
}

#[tauri::command]
pub async fn cancel_play_engine_install_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<bool, DbError> {
    Ok(play.cancel_engine_install())
}

#[tauri::command]
pub async fn list_running_game_processes_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::RunningGameProcess>, DbError> {
    Ok(play.list_running_processes())
}

#[tauri::command]
pub async fn search_play_agent_scripts_cmd(
    play: State<'_, crate::play::PlayController>,
    query: Option<String>,
    process_hint: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<crate::play::AgentScriptEntry>, DbError> {
    Ok(play.search_agent_scripts(
        query.as_deref(),
        process_hint.as_deref(),
        limit.unwrap_or(50),
    ))
}

#[tauri::command]
pub async fn get_play_session_snapshot_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    Ok(play.session_snapshot())
}

#[tauri::command]
pub async fn start_play_hook_session_cmd(
    play: State<'_, crate::play::PlayController>,
    input: crate::play::StartPlayHookInput,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    play.start_hook_session(input).await
}

#[tauri::command]
pub async fn stop_play_hook_session_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    play.stop_hook_session().await
}

#[tauri::command]
pub async fn select_play_hook_thread_cmd(
    play: State<'_, crate::play::PlayController>,
    thread_key: String,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    play.select_thread(&thread_key)
}

#[tauri::command]
pub async fn insert_play_manual_hcode_cmd(
    play: State<'_, crate::play::PlayController>,
    code: String,
) -> Result<(), DbError> {
    play.insert_manual_hcode(&code)
}

#[tauri::command]
pub async fn ingest_play_hook_text_cmd(
    play: State<'_, crate::play::PlayController>,
    text: String,
    thread_key: Option<String>,
) -> Result<Option<crate::play::PlayLineEvent>, DbError> {
    let key = thread_key.unwrap_or_else(|| "external:manual".to_string());
    play.ingest_hook_thread_text(0, &key, 0, "External", "", 0, 0, &text)
        .await
}

#[tauri::command]
pub async fn list_play_capture_sources_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::CaptureSourceInfo>, DbError> {
    Ok(play.list_capture_sources())
}

#[tauri::command]
pub async fn get_play_capture_status_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::CaptureStatusOverview, DbError> {
    Ok(play.get_capture_status())
}

#[tauri::command]
pub async fn request_play_capture_permission_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::CaptureStatusOverview, DbError> {
    let ctrl = play.inner().clone();
    tokio::task::spawn_blocking(move || ctrl.request_capture_permission())
        .await
        .map_err(|e| DbError::Validation(format!("Capture permission task failed: {e}")))
}

#[tauri::command]
pub async fn capture_play_source_frame_cmd(
    play: State<'_, crate::play::PlayController>,
    request: crate::play::CaptureRequest,
) -> Result<crate::play::CapturePreviewSnapshot, DbError> {
    let ctrl = play.inner().clone();
    tokio::task::spawn_blocking(move || ctrl.capture_source_frame(request))
        .await
        .map_err(|e| DbError::Validation(format!("Capture frame task failed: {e}")))?
}

#[tauri::command]
pub async fn get_play_capture_preview_meta_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Option<crate::play::CapturePreviewSnapshot>, DbError> {
    Ok(play.get_capture_preview_meta())
}

#[tauri::command]
pub async fn probe_play_hook_targets_cmd(
    play: State<'_, crate::play::PlayController>,
    source_ids: Vec<String>,
) -> Result<std::collections::BTreeMap<String, crate::play::HookTargetInfo>, DbError> {
    let ctrl = play.inner().clone();
    tokio::task::spawn_blocking(move || ctrl.probe_hook_targets(&source_ids))
        .await
        .map_err(|e| DbError::Validation(format!("Probe hook targets task failed: {e}")))
}

#[tauri::command]
pub async fn list_play_hook_processes_cmd(
    play: State<'_, crate::play::PlayController>,
    source_id: Option<String>,
) -> Result<crate::play::HookProcessesResponse, DbError> {
    let ctrl = play.inner().clone();
    tokio::task::spawn_blocking(move || ctrl.list_hook_processes(source_id.as_deref()))
        .await
        .map_err(|e| DbError::Validation(format!("List hook processes task failed: {e}")))
}

#[tauri::command]
pub async fn set_play_custom_hook_process_cmd(
    play: State<'_, crate::play::PlayController>,
    window_app: String,
    target_program: Option<String>,
) -> Result<(), DbError> {
    play.set_custom_hook_process(&window_app, target_program.as_deref())
}

#[tauri::command]
pub async fn start_play_hook_from_source_cmd(
    play: State<'_, crate::play::PlayController>,
    source_id: String,
    work_uid: Option<String>,
    engine_override: Option<crate::play::HookEngineKind>,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    play.start_hook_from_source(source_id, work_uid, engine_override)
        .await
}

#[tauri::command]
pub async fn select_play_hook_thread_optional_cmd(
    play: State<'_, crate::play::PlayController>,
    thread_key: Option<String>,
) -> Result<crate::play::PlaySessionSnapshot, DbError> {
    play.select_thread_optional(thread_key.as_deref())
}

#[tauri::command]
pub async fn get_play_text_replacements_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::TextReplacementRule>, DbError> {
    Ok(play.get_text_replacements())
}

#[tauri::command]
pub async fn save_play_text_replacements_cmd(
    play: State<'_, crate::play::PlayController>,
    rules: Vec<crate::play::TextReplacementRule>,
) -> Result<Vec<crate::play::TextReplacementRule>, DbError> {
    play.save_text_replacements(rules)
}

#[tauri::command]
pub async fn get_play_texthooker_settings_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::TexthookerSettingsSnapshot, DbError> {
    Ok(play.get_texthooker_settings())
}

#[tauri::command]
pub async fn save_play_texthooker_settings_cmd(
    play: State<'_, crate::play::PlayController>,
    settings: crate::play::TexthookerSettingsSnapshot,
) -> Result<crate::play::TexthookerSettingsSnapshot, DbError> {
    play.save_texthooker_settings(settings)
}

#[tauri::command]
pub async fn get_play_ocr_overview_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::OcrOverviewSnapshot, DbError> {
    Ok(play.get_ocr_overview())
}

#[tauri::command]
pub async fn list_play_ocr_models_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::OcrModelStatus>, DbError> {
    Ok(play.list_ocr_models())
}

#[tauri::command]
pub async fn get_play_ocr_model_status_cmd(
    play: State<'_, crate::play::PlayController>,
    engine: String,
) -> Result<crate::play::OcrModelStatus, DbError> {
    play.get_ocr_model_status(&engine)
}

#[tauri::command]
pub async fn start_play_ocr_model_download_cmd(
    play: State<'_, crate::play::PlayController>,
    engine: String,
) -> Result<crate::play::OcrModelStatus, DbError> {
    play.start_ocr_model_download(&engine)
}

#[tauri::command]
pub async fn pause_play_ocr_model_download_cmd(
    play: State<'_, crate::play::PlayController>,
    engine: String,
) -> Result<crate::play::OcrModelStatus, DbError> {
    play.pause_ocr_model_download(&engine)
}

#[tauri::command]
pub async fn cancel_play_ocr_model_download_cmd(
    play: State<'_, crate::play::PlayController>,
    engine: String,
) -> Result<crate::play::OcrModelStatus, DbError> {
    play.cancel_ocr_model_download(&engine)
}

#[tauri::command]
pub async fn delete_play_ocr_model_cmd(
    play: State<'_, crate::play::PlayController>,
    engine: String,
) -> Result<crate::play::OcrModelStatus, DbError> {
    play.delete_ocr_model(&engine)
}

#[tauri::command]
pub async fn save_play_ocr_settings_cmd(
    play: State<'_, crate::play::PlayController>,
    settings: crate::play::OcrSettings,
) -> Result<crate::play::OcrOverviewSnapshot, DbError> {
    play.save_ocr_settings(settings)
}

#[tauri::command]
pub async fn set_play_source_crop_cmd(
    play: State<'_, crate::play::PlayController>,
    source_key: String,
    crop: Option<crate::play::NormalizedRect>,
) -> Result<crate::play::OcrOverviewSnapshot, DbError> {
    play.set_source_crop(&source_key, crop)
}

#[tauri::command]
pub async fn scan_play_ocr_cmd(
    play: State<'_, crate::play::PlayController>,
    source_id: String,
    force: Option<bool>,
) -> Result<crate::play::OcrScanResult, DbError> {
    play.scan_ocr_once(&source_id, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn set_play_auto_ocr_cmd(
    play: State<'_, crate::play::PlayController>,
    enabled: bool,
    source_id: Option<String>,
) -> Result<crate::play::OcrAutoStatus, DbError> {
    Ok(play.set_auto_ocr_enabled(enabled, source_id))
}

#[tauri::command]
pub async fn auto_pick_play_hook_thread_cmd(
    play: State<'_, crate::play::PlayController>,
    lines: Vec<crate::play::OcrLine>,
) -> Result<Option<crate::play::ThreadPickResult>, DbError> {
    play.auto_pick_thread_from_ocr(lines)
}

#[tauri::command]
pub async fn ingest_play_ocr_observation_cmd(
    play: State<'_, crate::play::PlayController>,
    lines: Vec<crate::play::OcrLine>,
) -> Result<Option<crate::play::PlayLineEvent>, DbError> {
    play.ingest_ocr_observation(lines).await
}

#[tauri::command]
pub async fn get_play_overlay_state_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    Ok(play.get_overlay_state())
}

#[tauri::command]
pub async fn update_play_overlay_config_cmd(
    play: State<'_, crate::play::PlayController>,
    patch: crate::play::UpdateOverlayConfigInput,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    Ok(play.update_overlay_config(patch))
}

#[tauri::command]
pub async fn toggle_play_overlay_cmd(
    play: State<'_, crate::play::PlayController>,
    visible: Option<bool>,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    Ok(play.toggle_overlay(visible))
}

#[tauri::command]
pub async fn align_play_overlay_ocr_cmd(
    play: State<'_, crate::play::PlayController>,
    lines: Vec<crate::play::OcrLine>,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    Ok(play.align_overlay_with_ocr(lines))
}

#[tauri::command]
pub async fn set_play_overlay_hit_regions_cmd(
    play: State<'_, crate::play::PlayController>,
    rects: Vec<crate::play::OverlayPixelRect>,
    allow_click_through: bool,
) -> Result<(), DbError> {
    play.set_overlay_hit_regions(rects, allow_click_through)
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn set_play_auto_ocr_hover_paused_cmd(
    play: State<'_, crate::play::PlayController>,
    paused: bool,
) -> Result<(), DbError> {
    play.set_auto_ocr_hover_paused(paused);
    Ok(())
}

#[tauri::command]
pub async fn list_play_line_snapshots_cmd(
    play: State<'_, crate::play::PlayController>,
    limit: Option<usize>,
) -> Result<Vec<crate::play::LineSnapshotEntry>, DbError> {
    Ok(play.list_line_snapshots(limit.unwrap_or(50)))
}

#[tauri::command]
pub async fn mine_play_line_cmd(
    play: State<'_, crate::play::PlayController>,
    input: crate::play::MinePlayLineInput,
) -> Result<crate::play::MinePlayLineResult, DbError> {
    play.mine_play_line(input).await
}

#[tauri::command]
pub async fn set_play_lookup_pause_cmd(
    play: State<'_, crate::play::PlayController>,
    paused: bool,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    play.set_lookup_pause(paused)
}

#[tauri::command]
pub async fn get_play_pause_status_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::PauseStatusSnapshot, DbError> {
    Ok(play.get_pause_status())
}

#[tauri::command]
pub async fn set_play_pause_reason_cmd(
    play: State<'_, crate::play::PlayController>,
    reason: crate::play::PauseReason,
    active: bool,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    play.set_pause_reason(reason, active)
}

#[tauri::command]
pub async fn toggle_play_pause_cmd(
    play: State<'_, crate::play::PlayController>,
    reason: Option<crate::play::PauseReason>,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    play.toggle_pause(reason.unwrap_or(crate::play::PauseReason::Manual))
}

#[tauri::command]
pub async fn resume_paused_game_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::OverlayStateSnapshot, DbError> {
    play.resume_paused_game()
}

#[tauri::command]
pub async fn get_play_overlay_vocab_marks_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: Option<String>,
) -> Result<Vec<crate::play::OverlayVocabMark>, DbError> {
    play.get_overlay_vocab_marks(work_uid.as_deref()).await
}

#[tauri::command]
pub async fn open_play_texthooker_settings_cmd(
    app: tauri::AppHandle,
    app_key: Option<String>,
) -> Result<(), DbError> {
    use tauri::{Emitter, Manager};
    let _ = app.emit(
        "kyaru:open-texthooker-settings",
        serde_json::json!({ "appKey": app_key }),
    );
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub async fn get_play_gamepad_status_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::PlayGamepadStatus, DbError> {
    Ok(play.get_gamepad_status())
}

#[tauri::command]
pub async fn show_kyaru_main_window_cmd(app: tauri::AppHandle) -> Result<(), DbError> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopQolSettings {
    pub discord: crate::discord::DiscordPresenceSettings,
    pub blur_nsfw_covers: bool,
    pub minimize_to_tray_on_close: bool,
}

pub(crate) fn load_desktop_qol_settings_sync(conn: &rusqlite::Connection) -> DesktopQolSettings {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'desktop_qol_settings'",
            [],
            |row| row.get(0),
        )
        .ok();
    raw.and_then(|s| serde_json::from_str::<DesktopQolSettings>(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn get_desktop_qol_settings_cmd(
    db: State<'_, DbHandle>,
) -> Result<DesktopQolSettings, DbError> {
    db.read(|conn| Ok(load_desktop_qol_settings_sync(conn))).await
}

#[tauri::command]
pub async fn save_desktop_qol_settings_cmd(
    db: State<'_, DbHandle>,
    discord: State<'_, crate::discord::DiscordRpcManager>,
    tray_state: State<'_, crate::tray::TrayMinimizeState>,
    settings: DesktopQolSettings,
) -> Result<DesktopQolSettings, DbError> {
    let serialized = serde_json::to_string(&settings)
        .map_err(|e| DbError::Validation(format!("Serialize desktop QoL settings: {e}")))?;
    db.write(DbPriority::High, move |conn| {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('desktop_qol_settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [serialized],
        )?;
        Ok(())
    })
    .await?;
    discord.update_settings(settings.discord.clone());
    tray_state.set_enabled(settings.minimize_to_tray_on_close);
    Ok(settings)
}

#[tauri::command]
pub async fn set_discord_activity_cmd(
    discord: State<'_, crate::discord::DiscordRpcManager>,
    activity: Option<crate::discord::DiscordActivityPayload>,
) -> Result<(), DbError> {
    discord.set_activity(activity);
    Ok(())
}

#[tauri::command]
pub async fn preview_play_launch_command_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<crate::play::launcher::LaunchCommandPreview, DbError> {
    play.preview_launch_command(&work_uid)
}

#[tauri::command]
pub async fn launch_play_game_cmd(
    play: State<'_, crate::play::PlayController>,
    discord: State<'_, crate::discord::DiscordRpcManager>,
    work_uid: String,
    auto_hook: Option<bool>,
) -> Result<crate::play::launcher::LaunchGameResult, DbError> {
    let shelf = play.list_play_shelf(false).await.unwrap_or_default();
    let meta = shelf.into_iter().find(|g| g.work_uid == work_uid);
    let res = play
        .launch_game(&work_uid, auto_hook.unwrap_or(true))
        .await?;
    if let Some(game) = meta {
        discord.set_activity(Some(crate::discord::DiscordActivityPayload {
            title: game.title,
            is_nsfw: game.is_nsfw,
            chars_read: None,
            started_at_secs: Some(chrono::Utc::now().timestamp()),
        }));
    }
    Ok(res)
}

#[tauri::command]
pub async fn stop_play_launched_game_cmd(
    play: State<'_, crate::play::PlayController>,
    discord: State<'_, crate::discord::DiscordRpcManager>,
    work_uid: String,
) -> Result<bool, DbError> {
    let stopped = play.stop_launched_game(&work_uid).await?;
    if stopped {
        discord.clear();
    }
    Ok(stopped)
}

#[tauri::command]
pub async fn list_play_running_games_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<String>, DbError> {
    Ok(play.list_running_work_uids())
}

#[tauri::command]
pub async fn get_play_launch_logs_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<Vec<crate::play::launcher::LaunchLogEntry>, DbError> {
    Ok(play.get_launch_logs(&work_uid))
}

#[tauri::command]
pub async fn clear_play_launch_logs_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<(), DbError> {
    play.clear_launch_logs(&work_uid);
    Ok(())
}

#[tauri::command]
pub async fn list_play_env_presets_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::env_presets::EnvPreset>, DbError> {
    Ok(crate::play::env_presets::list_env_presets(play.app_data_dir()))
}

#[tauri::command]
pub async fn save_play_custom_env_preset_cmd(
    play: State<'_, crate::play::PlayController>,
    key: String,
    value: String,
    description: String,
    scope: crate::play::env_presets::EnvPresetScope,
) -> Result<Vec<crate::play::env_presets::EnvPreset>, DbError> {
    crate::play::env_presets::save_custom_env_preset(
        play.app_data_dir(),
        &key,
        &value,
        &description,
        scope,
    )
}

#[tauri::command]
pub async fn delete_play_custom_env_preset_cmd(
    play: State<'_, crate::play::PlayController>,
    key: String,
) -> Result<Vec<crate::play::env_presets::EnvPreset>, DbError> {
    crate::play::env_presets::delete_custom_env_preset(play.app_data_dir(), &key)
}

#[tauri::command]
pub async fn get_play_system_dependencies_cmd() -> Result<crate::play::runtime::SystemDependencyStatus, DbError> {
    Ok(crate::play::runtime::check_system_dependencies())
}

#[tauri::command]
pub async fn get_play_runtime_settings_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::runtime::RuntimeSettings, DbError> {
    Ok(crate::play::runtime::load_runtime_settings(play.app_data_dir()))
}

#[tauri::command]
pub async fn get_play_resolved_runtime_paths_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::runtime::ResolvedRuntimePaths, DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    Ok(crate::play::runtime::resolve_runtime_paths(
        play.app_data_dir(),
        &settings,
    ))
}

#[tauri::command]
pub async fn save_play_runtime_settings_cmd(
    play: State<'_, crate::play::PlayController>,
    settings: crate::play::runtime::RuntimeSettings,
) -> Result<crate::play::runtime::ResolvedRuntimePaths, DbError> {
    crate::play::runtime::save_runtime_settings(play.app_data_dir(), &settings)?;
    Ok(crate::play::runtime::resolve_runtime_paths(
        play.app_data_dir(),
        &settings,
    ))
}

#[tauri::command]
pub async fn list_play_installed_runners_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::runtime::runners::InstalledRunner>, DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    let paths = crate::play::runtime::resolve_runtime_paths(play.app_data_dir(), &settings);
    let prefixes = crate::play::runtime::prefixes::load_prefixes(play.app_data_dir());
    Ok(crate::play::runtime::runners::list_installed_runners(
        &paths, &prefixes,
    ))
}

#[tauri::command]
pub async fn fetch_play_runner_releases_cmd(
    source: crate::play::runtime::runners::RunnerSource,
) -> Result<Vec<crate::play::runtime::runners::RunnerRelease>, DbError> {
    crate::play::runtime::runners::fetch_runner_releases(source)
        .await
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn download_play_runner_cmd(
    play: State<'_, crate::play::PlayController>,
    req: crate::play::runtime::runners::DownloadRunnerRequest,
) -> Result<String, DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    let paths = crate::play::runtime::resolve_runtime_paths(play.app_data_dir(), &settings);
    let (task_id, cancel) = play.runtime_tasks().register();
    let emitter = crate::play::runtime::tasks::TaskEmitter::new(
        task_id.clone(),
        Some(play.runtime_event_sink()),
    );
    emitter.started(
        format!("Install {}", req.variant.label),
        vec![
            "Downloading runner".into(),
            "Verifying checksum".into(),
            "Extracting archive".into(),
        ],
    );
    let res = crate::play::runtime::runners::download_and_install_runner(
        &paths, &req, &cancel, &emitter,
    )
    .await;
    play.runtime_tasks().unregister(&task_id);
    match res {
        Ok(installed_path) => {
            emitter.finished(true, None);
            Ok(installed_path)
        }
        Err(err) => {
            emitter.finished(false, Some(err.clone()));
            Err(DbError::Validation(err))
        }
    }
}

#[tauri::command]
pub async fn delete_play_runner_cmd(
    play: State<'_, crate::play::PlayController>,
    runner_path: String,
) -> Result<(), DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    let paths = crate::play::runtime::resolve_runtime_paths(play.app_data_dir(), &settings);
    let prefixes = crate::play::runtime::prefixes::load_prefixes(play.app_data_dir());
    crate::play::runtime::runners::delete_installed_runner(&paths, &runner_path, &prefixes)
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn cancel_play_runtime_task_cmd(
    play: State<'_, crate::play::PlayController>,
    task_id: String,
) -> Result<bool, DbError> {
    Ok(play.runtime_tasks().cancel(&task_id))
}

#[tauri::command]
pub async fn get_play_codec_catalog_cmd() -> Result<Vec<crate::play::runtime::codecs::CodecInfo>, DbError> {
    Ok(crate::play::runtime::codecs::codec_catalog())
}

#[tauri::command]
pub async fn get_play_winetrick_presets_cmd() -> Result<Vec<crate::play::runtime::winetricks::WinetrickPreset>, DbError> {
    Ok(crate::play::runtime::winetricks::winetrick_presets())
}

#[tauri::command]
pub async fn list_play_prefixes_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<Vec<crate::play::runtime::prefixes::PrefixView>, DbError> {
    let prefixes = crate::play::runtime::prefixes::load_prefixes(play.app_data_dir());
    let profiles = play.profiles_snapshot();
    Ok(crate::play::runtime::prefixes::build_prefix_views(
        &prefixes, &profiles,
    ))
}

#[tauri::command]
pub async fn create_play_prefix_cmd(
    play: State<'_, crate::play::PlayController>,
    req: crate::play::runtime::prefixes::CreatePrefixRequest,
) -> Result<crate::play::runtime::prefixes::PrefixRecord, DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    let paths = crate::play::runtime::resolve_runtime_paths(play.app_data_dir(), &settings);
    let (task_id, cancel) = play.runtime_tasks().register();
    let emitter = crate::play::runtime::tasks::TaskEmitter::new(
        task_id.clone(),
        Some(play.runtime_event_sink()),
    );
    emitter.started(
        format!("Create prefix '{}'", req.name),
        vec![
            "Initializing Wine prefix".into(),
            "Linking CJK fonts".into(),
            "Configuring DPI & Wayland".into(),
            "Installing DXVK".into(),
            "Installing VN codecs".into(),
            "Running winetricks".into(),
        ],
    );
    let res = crate::play::runtime::prefixes::create_managed_prefix(
        play.app_data_dir(),
        &paths,
        req,
        &cancel,
        &emitter,
    )
    .await;
    play.runtime_tasks().unregister(&task_id);
    match res {
        Ok(rec) => {
            emitter.finished(true, None);
            Ok(rec)
        }
        Err(err) => {
            emitter.finished(false, Some(err.clone()));
            Err(DbError::Validation(err))
        }
    }
}

#[tauri::command]
pub async fn edit_play_prefix_cmd(
    play: State<'_, crate::play::PlayController>,
    req: crate::play::runtime::prefixes::EditPrefixRequest,
) -> Result<crate::play::runtime::prefixes::PrefixRecord, DbError> {
    let settings = crate::play::runtime::load_runtime_settings(play.app_data_dir());
    let paths = crate::play::runtime::resolve_runtime_paths(play.app_data_dir(), &settings);
    let (task_id, cancel) = play.runtime_tasks().register();
    let emitter = crate::play::runtime::tasks::TaskEmitter::new(
        task_id.clone(),
        Some(play.runtime_event_sink()),
    );
    emitter.started(
        format!("Update prefix '{}'", req.name),
        vec![
            "Linking CJK fonts".into(),
            "Updating DPI & Wayland".into(),
            "Installing DXVK & codecs".into(),
            "Running winetricks".into(),
        ],
    );
    let res = crate::play::runtime::prefixes::edit_managed_prefix(
        play.app_data_dir(),
        &paths,
        req,
        &cancel,
        &emitter,
    )
    .await;
    play.runtime_tasks().unregister(&task_id);
    match res {
        Ok(rec) => {
            emitter.finished(true, None);
            Ok(rec)
        }
        Err(err) => {
            emitter.finished(false, Some(err.clone()));
            Err(DbError::Validation(err))
        }
    }
}

#[tauri::command]
pub async fn rename_play_prefix_cmd(
    play: State<'_, crate::play::PlayController>,
    old_name: String,
    new_name: String,
) -> Result<crate::play::runtime::prefixes::PrefixRecord, DbError> {
    crate::play::runtime::prefixes::rename_managed_prefix(
        play.app_data_dir(),
        &old_name,
        &new_name,
    )
    .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn delete_play_prefix_cmd(
    play: State<'_, crate::play::PlayController>,
    name: String,
    delete_files: bool,
) -> Result<(), DbError> {
    crate::play::runtime::prefixes::delete_managed_prefix(play.app_data_dir(), &name, delete_files)
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn run_play_prefix_utility_cmd(
    play: State<'_, crate::play::PlayController>,
    prefix_name: String,
    utility: crate::play::runtime::prefixes::PrefixUtility,
) -> Result<(), DbError> {
    crate::play::runtime::prefixes::run_prefix_utility(play.app_data_dir(), &prefix_name, utility)
        .await
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn open_play_prefix_terminal_cmd(
    play: State<'_, crate::play::PlayController>,
    prefix_name: String,
) -> Result<(), DbError> {
    crate::play::runtime::prefixes::open_prefix_terminal(play.app_data_dir(), &prefix_name)
        .await
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn get_play_emulators_settings_cmd(
    play: State<'_, crate::play::PlayController>,
) -> Result<crate::play::emulator::EmulatorsSettings, DbError> {
    Ok(crate::play::emulator::load_emulators_settings(
        play.app_data_dir(),
    ))
}

#[tauri::command]
pub async fn save_play_emulators_settings_cmd(
    play: State<'_, crate::play::PlayController>,
    settings: crate::play::emulator::EmulatorsSettings,
) -> Result<crate::play::emulator::EmulatorsSettings, DbError> {
    crate::play::emulator::save_emulators_settings(play.app_data_dir(), &settings)?;
    Ok(settings)
}

#[tauri::command]
pub async fn get_play_pc98_bios_status_cmd(
    play: State<'_, crate::play::PlayController>,
    system_path: Option<String>,
) -> Result<crate::play::emulator::Pc98BiosStatus, DbError> {
    let resolved_path = match system_path {
        Some(p) => p,
        None => crate::play::emulator::load_emulators_settings(play.app_data_dir())
            .pc98
            .system_path,
    };
    Ok(crate::play::emulator::inspect_pc98_bios(
        play.app_data_dir(),
        &resolved_path,
    ))
}

#[tauri::command]
pub async fn detect_play_game_registry_keys_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
    prefix_name: Option<String>,
) -> Result<Vec<crate::play::regedit::DetectedRegistryKey>, DbError> {
    let shelf = play.list_play_shelf(false).await?;
    let game = shelf
        .into_iter()
        .find(|g| g.work_uid == work_uid)
        .ok_or_else(|| DbError::NotFound(format!("Work '{work_uid}' not found on Play shelf")))?;
    let target_prefix = prefix_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| game.profile.as_ref().and_then(|p| p.managed_prefix.clone()));
    let prefix_path = if let Some(name) = target_prefix {
        crate::play::runtime::prefixes::load_prefixes(play.app_data_dir())
            .into_iter()
            .find(|p| p.name == name)
            .map(|p| std::path::PathBuf::from(p.path))
    } else {
        game.profile
            .as_ref()
            .and_then(|p| p.wine_prefix.as_ref())
            .map(std::path::PathBuf::from)
    };
    let Some(pfx_dir) = prefix_path else {
        return Ok(Vec::new());
    };
    let exe_path = game
        .profile
        .as_ref()
        .map(|p| p.exe_path.as_str())
        .unwrap_or("");
    Ok(crate::play::regedit::detect_game_registry_keys(
        &pfx_dir,
        &game.title,
        exe_path,
    ))
}

#[tauri::command]
pub async fn migrate_play_game_prefix_cmd(
    play: State<'_, crate::play::PlayController>,
    req: crate::play::regedit::PrefixMigrationRequest,
) -> Result<crate::play::regedit::PrefixMigrationResult, DbError> {
    crate::play::regedit::migrate_game_between_prefixes(play.app_data_dir(), req)
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn export_play_game_config_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
    dest_path: String,
    format: crate::play::config_io::ExportFormat,
    include_prefix: bool,
) -> Result<crate::play::config_io::ExportSummary, DbError> {
    let shelf = play.list_play_shelf(false).await?;
    let title = shelf
        .into_iter()
        .find(|g| g.work_uid == work_uid)
        .map(|g| g.title)
        .unwrap_or_else(|| work_uid.clone());
    crate::play::config_io::export_game_config(
        play.app_data_dir(),
        &work_uid,
        &title,
        std::path::Path::new(&dest_path),
        format,
        include_prefix,
    )
    .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn inspect_play_config_file_cmd(
    play: State<'_, crate::play::PlayController>,
    file_path: String,
) -> Result<crate::play::config_io::ConfigImportPreview, DbError> {
    crate::play::config_io::inspect_config_file(
        play.app_data_dir(),
        std::path::Path::new(&file_path),
    )
    .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn import_play_game_config_cmd(
    play: State<'_, crate::play::PlayController>,
    req: crate::play::config_io::ImportGameConfigRequest,
) -> Result<crate::play::GameLaunchProfile, DbError> {
    crate::play::config_io::import_game_config(play.app_data_dir(), req)
        .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn get_play_game_savedata_config_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<crate::play::savedata::GameSavedataConfig, DbError> {
    Ok(crate::play::savedata::get_game_savedata_config(
        play.app_data_dir(),
        &work_uid,
    ))
}

#[tauri::command]
pub async fn save_play_game_savedata_config_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
    config: crate::play::savedata::GameSavedataConfig,
) -> Result<crate::play::savedata::GameSavedataConfig, DbError> {
    crate::play::savedata::save_game_savedata_config(play.app_data_dir(), &work_uid, config)
}

#[tauri::command]
pub async fn auto_detect_play_game_savedata_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<Vec<crate::play::savedata::DetectedSavedataCandidate>, DbError> {
    let shelf = play.list_play_shelf(false).await?;
    let game = shelf
        .into_iter()
        .find(|g| g.work_uid == work_uid)
        .ok_or_else(|| DbError::NotFound(format!("Work '{work_uid}' not found on Play shelf")))?;
    let exe_path = game
        .profile
        .as_ref()
        .map(|p| p.exe_path.as_str())
        .unwrap_or("");
    let prefix_path = game.profile.as_ref().and_then(|p| {
        if let Some(ref name) = p.managed_prefix {
            crate::play::runtime::prefixes::load_prefixes(play.app_data_dir())
                .into_iter()
                .find(|pfx| pfx.name == *name)
                .map(|pfx| pfx.path)
        } else {
            p.wine_prefix.clone()
        }
    });
    Ok(crate::play::savedata::auto_detect_game_savedata(
        exe_path,
        prefix_path.as_deref(),
        &game.title,
    ))
}

#[tauri::command]
pub async fn sync_play_game_savedata_cmd(
    play: State<'_, crate::play::PlayController>,
    sync: State<'_, crate::sync::SyncController>,
    work_uid: String,
    resolution: Option<crate::play::savedata::ConflictResolution>,
) -> Result<crate::play::savedata::SavedataSyncResult, DbError> {
    let transport = sync
        .open_active_transport()
        .await
        .map_err(|e| DbError::Validation(format!("Sync transport unavailable: {e}")))?;
    crate::play::savedata::sync_game_savedata(
        play.app_data_dir(),
        &work_uid,
        transport.as_ref(),
        resolution.unwrap_or_default(),
    )
    .await
    .map_err(DbError::Validation)
}

#[tauri::command]
pub async fn reset_play_game_sync_manifest_cmd(
    play: State<'_, crate::play::PlayController>,
    work_uid: String,
) -> Result<(), DbError> {
    crate::play::savedata::reset_game_sync_manifest(play.app_data_dir(), &work_uid)
}

#[tauri::command]
pub async fn list_remote_play_catalog_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<Vec<crate::connect::RemotePlayCatalogItem>, DbError> {
    connect.list_remote_play_catalog().await
}

#[tauri::command]
pub async fn get_remote_play_status_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<crate::connect::RemotePlaySessionState, DbError> {
    Ok(connect.get_remote_play_status())
}

#[tauri::command]
pub async fn start_remote_play_session_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    input: crate::connect::StartRemotePlayInput,
) -> Result<crate::connect::RemotePlaySessionState, DbError> {
    Ok(connect.start_remote_play_session(input, None))
}

#[tauri::command]
pub async fn stop_remote_play_session_cmd(
    connect: State<'_, crate::connect::ConnectController>,
) -> Result<crate::connect::RemotePlaySessionState, DbError> {
    Ok(connect.stop_remote_play_session())
}

#[tauri::command]
pub async fn send_remote_play_input_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    event: crate::connect::RemotePlayInputEvent,
) -> Result<crate::connect::RemotePlaySessionState, DbError> {
    Ok(connect.send_remote_play_input(event))
}

#[tauri::command]
pub async fn fallback_remote_play_to_tls_ws_cmd(
    connect: State<'_, crate::connect::ConnectController>,
    reason: String,
) -> Result<crate::connect::RemotePlaySessionState, DbError> {
    Ok(connect.fallback_remote_play_to_tls_ws(&reason))
}

#[cfg(test)]
mod external_url_tests {
    use super::validate_external_browser_url;

    #[test]
    fn validates_http_and_https_external_urls_and_rejects_unsafe_schemes() {
        assert_eq!(
            validate_external_browser_url("https://jimaku.cc/account").unwrap(),
            "https://jimaku.cc/account"
        );
        assert_eq!(
            validate_external_browser_url("  https://app.plex.tv/auth#?clientID=1&code=KYRU  ")
                .unwrap(),
            "https://app.plex.tv/auth#?clientID=1&code=KYRU"
        );
        assert!(validate_external_browser_url("http://127.0.0.1:8096").is_ok());

        assert!(validate_external_browser_url("").is_err());
        assert!(validate_external_browser_url("file:///etc/passwd").is_err());
        assert!(validate_external_browser_url("javascript:alert(1)").is_err());
        assert!(validate_external_browser_url("data:text/html,hi").is_err());
        assert!(validate_external_browser_url("https://jimaku.cc/\nfoo").is_err());
        assert!(validate_external_browser_url("--exec=bad").is_err());
    }
}

