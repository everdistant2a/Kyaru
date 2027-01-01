use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::backup::create_emergency_zip_backup;
use crate::covers::CoverStore;
use crate::db::error::DbError;
use crate::db::priority_writer::{DbHandle, DbPriority};
use crate::telemetry::rollups::rebuild_stale_rollups;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateWorkGroupPreview {
    pub normalized_title: String,
    pub variant: String,
    pub category: String,
    pub keep_work_uid: String,
    pub keep_title: String,
    pub merge_work_uids: Vec<String>,
    pub merge_titles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateSessionSample {
    pub work_title: String,
    pub anchor_date: String,
    pub duplicate_count: usize,
    pub characters_read: i64,
    pub active_reading_seconds: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeduplicateScanResult {
    pub duplicate_sessions: usize,
    pub duplicate_reading_events: usize,
    pub duplicate_lookup_events: usize,
    pub duplicate_mining_events: usize,
    pub duplicate_milestones: usize,
    pub duplicate_work_groups: Vec<DuplicateWorkGroupPreview>,
    pub duplicate_works_count: usize,
    pub total_duplicates: usize,
    pub session_samples: Vec<DuplicateSessionSample>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeduplicateOptions {
    #[serde(default = "default_true")]
    pub sessions: bool,
    #[serde(default = "default_true")]
    pub reading_events: bool,
    #[serde(default = "default_true")]
    pub lookup_events: bool,
    #[serde(default = "default_true")]
    pub mining_events: bool,
    #[serde(default = "default_true")]
    pub milestones: bool,
    #[serde(default)]
    pub merge_duplicate_works: bool,
}

fn default_true() -> bool {
    true
}

impl Default for DeduplicateOptions {
    fn default() -> Self {
        Self {
            sessions: true,
            reading_events: true,
            lookup_events: true,
            mining_events: true,
            milestones: true,
            merge_duplicate_works: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeduplicateApplyResult {
    pub removed_sessions: usize,
    pub removed_reading_events: usize,
    pub removed_lookup_events: usize,
    pub removed_mining_events: usize,
    pub removed_milestones: usize,
    pub merged_works: usize,
    pub total_removed: usize,
    pub emergency_backup_filename: Option<String>,
    pub rollups_rebuilt: usize,
}

fn is_gsm_or_import_source(source: &str, notes: &str) -> bool {
    let s = source.trim().to_ascii_lowercase();
    s.contains("gsm")
        || s.contains("kechimochi")
        || s.contains("csv")
        || s == "api"
        || notes.contains("[GSM sync:")
        || notes.contains("Imported from GameSentenceMiner")
}

fn find_duplicate_session_ids(
    conn: &Connection,
) -> Result<(Vec<i64>, Vec<DuplicateSessionSample>), DbError> {
    // Pass 1: exact duplicate (source, source_external_id) when non-empty
    // Pass 2: exact duplicate content signature
    // Pass 3: cross-source / import overlap on the same (work_id, anchor_date, date_precision)
    //         e.g. gsm_import (2h 48m, 24,779 ch, event-backed) vs API [GSM sync:...] (2h 4m, 24,779 ch)
    let mut stmt = conn.prepare(
        "SELECT s.id, s.work_id, COALESCE(w.title, ''), COALESCE(s.unit_id, -1),
                s.source, s.source_external_id, s.category, s.anchor_date, s.date_precision,
                COALESCE(s.started_at_ms, -1), COALESCE(s.ended_at_ms, -1),
                ROUND(s.active_reading_seconds, 1), ROUND(s.lookup_seconds, 1),
                ROUND(s.raw_seconds, 1), s.characters_read, s.pages_read,
                s.lines_count, s.notes, s.is_event_backed
         FROM sessions s
         LEFT JOIN works w ON w.id = s.work_id
         ORDER BY s.is_event_backed DESC, s.lines_count DESC, s.id ASC",
    )?;

    #[derive(Clone)]
    struct SessionRow {
        id: i64,
        work_id: i64,
        work_title: String,
        unit_id: i64,
        source: String,
        source_external_id: String,
        category: String,
        anchor_date: String,
        date_precision: String,
        started_at_ms: i64,
        ended_at_ms: i64,
        active_tenths: i64,
        lookup_tenths: i64,
        raw_tenths: i64,
        characters_read: i64,
        pages_read: i64,
        lines_count: i64,
        notes: String,
        is_event_backed: bool,
    }

    let rows: Vec<SessionRow> = stmt
        .query_map([], |row| {
            let active_sec: f64 = row.get(11)?;
            let lookup_sec: f64 = row.get(12)?;
            let raw_sec: f64 = row.get(13)?;
            let event_backed_int: i64 = row.get(18)?;
            Ok(SessionRow {
                id: row.get(0)?,
                work_id: row.get(1)?,
                work_title: row.get(2)?,
                unit_id: row.get(3)?,
                source: row.get(4)?,
                source_external_id: row.get(5)?,
                category: row.get(6)?,
                anchor_date: row.get(7)?,
                date_precision: row.get(8)?,
                started_at_ms: row.get(9)?,
                ended_at_ms: row.get(10)?,
                active_tenths: (active_sec * 10.0).round() as i64,
                lookup_tenths: (lookup_sec * 10.0).round() as i64,
                raw_tenths: (raw_sec * 10.0).round() as i64,
                characters_read: row.get(14)?,
                pages_read: row.get(15)?,
                lines_count: row.get(16)?,
                notes: row.get(17)?,
                is_event_backed: event_backed_int != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut seen_ext: HashMap<(String, String), i64> = HashMap::new();
    let mut seen_sig: HashMap<String, usize> = HashMap::new();
    // Kept sessions indexed by (work_id, anchor_date, date_precision) for cross-source overlap checks
    let mut kept_by_day: HashMap<(i64, String, String), Vec<SessionRow>> = HashMap::new();
    let mut dup_ids = Vec::new();
    let mut sample_map: BTreeMap<(String, String, i64, i64), DuplicateSessionSample> =
        BTreeMap::new();

    for r in rows {
        let mut is_dup = false;

        // Pass 1: exact external ID match
        if !r.source_external_id.trim().is_empty() {
            let ext_key = (r.source.clone(), r.source_external_id.clone());
            if let std::collections::hash_map::Entry::Vacant(e) = seen_ext.entry(ext_key) {
                e.insert(r.id);
            } else {
                is_dup = true;
            }
        }

        // Pass 2: exact content signature match
        let sig = format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            r.work_id,
            r.unit_id,
            r.category,
            r.anchor_date,
            r.date_precision,
            r.started_at_ms,
            r.ended_at_ms,
            r.active_tenths,
            r.lookup_tenths,
            r.raw_tenths,
            r.characters_read,
            r.pages_read,
            r.lines_count,
            r.notes.trim(),
        );
        if !is_dup {
            if let std::collections::hash_map::Entry::Vacant(e) = seen_sig.entry(sig) {
                e.insert(1);
            } else {
                is_dup = true;
            }
        }

        // Pass 3: cross-source / import overlap on the same (work_id, anchor_date, date_precision)
        let day_key = (r.work_id, r.anchor_date.clone(), r.date_precision.clone());
        if !is_dup {
            if let Some(existing_list) = kept_by_day.get(&day_key) {
                let r_is_import = is_gsm_or_import_source(&r.source, &r.notes);
                for existing in existing_list {
                    let diff_origin = existing.source != r.source
                        || existing.is_event_backed != r.is_event_backed
                        || existing.notes.trim() != r.notes.trim();
                    if !diff_origin {
                        continue;
                    }
                    let both_import_like =
                        r_is_import && is_gsm_or_import_source(&existing.source, &existing.notes);

                    // 3a: Exact non-zero character count match across different sources
                    // (e.g. GSM DB import 24,779 ch vs Kechimochi API [GSM sync:...] 24,779 ch)
                    if r.characters_read > 0
                        && r.characters_read == existing.characters_read
                        && (both_import_like || r.characters_read >= 50)
                    {
                        is_dup = true;
                        break;
                    }

                    // 3b: Exact non-zero page count match when characters_read == 0
                    if r.characters_read == 0
                        && existing.characters_read == 0
                        && r.pages_read > 0
                        && r.pages_read == existing.pages_read
                    {
                        is_dup = true;
                        break;
                    }

                    // 3c: Exact minute-rounded duration match for time-only sessions (Watching/Listening/Playing)
                    if r.characters_read == 0
                        && existing.characters_read == 0
                        && r.pages_read == 0
                        && existing.pages_read == 0
                        && r.active_tenths >= 600
                        && (r.active_tenths - existing.active_tenths).abs() <= 600
                    {
                        is_dup = true;
                        break;
                    }
                }

                // 3d: Summary-only imported session whose character count equals the sum of
                // multiple kept event-backed sessions on the same work & day (e.g. daily rollup vs split GSM sessions).
                if !is_dup && !r.is_event_backed && r.characters_read > 0 && r_is_import {
                    let event_backed_sessions: Vec<&SessionRow> = existing_list
                        .iter()
                        .filter(|e| e.is_event_backed && e.characters_read > 0)
                        .collect();
                    if event_backed_sessions.len() >= 2 {
                        let sum_chars: i64 =
                            event_backed_sessions.iter().map(|e| e.characters_read).sum();
                        if sum_chars == r.characters_read {
                            is_dup = true;
                        }
                    }
                }
            }
        }

        if is_dup {
            dup_ids.push(r.id);
            let sample_key = (
                r.anchor_date.clone(),
                r.work_title.clone(),
                r.characters_read,
                r.active_tenths,
            );
            let entry = sample_map
                .entry(sample_key)
                .or_insert_with(|| DuplicateSessionSample {
                    work_title: r.work_title.clone(),
                    anchor_date: r.anchor_date.clone(),
                    duplicate_count: 0,
                    characters_read: r.characters_read,
                    active_reading_seconds: r.active_tenths as f64 / 10.0,
                });
            entry.duplicate_count += 1;
        } else {
            kept_by_day.entry(day_key).or_default().push(r);
        }
    }

    let samples: Vec<DuplicateSessionSample> = sample_map.into_values().rev().take(8).collect();
    Ok((dup_ids, samples))
}

fn find_duplicate_reading_event_ids(conn: &Connection) -> Result<Vec<i64>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                       PARTITION BY work_id, timestamp_ms, raw_text
                       ORDER BY id ASC
                   ) AS rn
            FROM reading_events
            WHERE timestamp_ms > 0
        ) WHERE rn > 1",
    )?;
    let ids = stmt
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

fn find_duplicate_lookup_event_ids(conn: &Connection) -> Result<Vec<i64>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                       PARTITION BY work_id, timestamp_ms, headword, reading, surface
                       ORDER BY CASE WHEN mined_event_uid IS NOT NULL THEN 0 ELSE 1 END, id ASC
                   ) AS rn
            FROM lookup_events
        ) WHERE rn > 1",
    )?;
    let ids = stmt
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

fn find_duplicate_mining_event_ids(conn: &Connection) -> Result<Vec<i64>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                       PARTITION BY work_id, timestamp_ms, headword, COALESCE(anki_note_id, -1)
                       ORDER BY id ASC
                   ) AS rn
            FROM mining_events
        ) WHERE rn > 1",
    )?;
    let ids = stmt
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

fn find_duplicate_milestone_ids(conn: &Connection) -> Result<Vec<i64>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                       PARTITION BY work_id, name, COALESCE(date, ''), duration_minutes, characters
                       ORDER BY id ASC
                   ) AS rn
            FROM milestones
        ) WHERE rn > 1",
    )?;
    let ids = stmt
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

struct WorkCandidate {
    id: i64,
    uid: String,
    title: String,
    variant: String,
    category: String,
    activity_weight: i64,
}

fn find_duplicate_work_groups(
    conn: &Connection,
) -> Result<Vec<(WorkCandidate, Vec<WorkCandidate>)>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT w.id, w.uid, w.title, w.variant, w.category,
                (SELECT COUNT(*) FROM sessions s WHERE s.work_id = w.id)
                + (SELECT COUNT(*) FROM units u WHERE u.work_id = w.id) AS weight
         FROM works w
         ORDER BY weight DESC, w.id ASC",
    )?;
    let rows: Vec<WorkCandidate> = stmt
        .query_map([], |row| {
            Ok(WorkCandidate {
                id: row.get(0)?,
                uid: row.get(1)?,
                title: row.get(2)?,
                variant: row.get(3)?,
                category: row.get(4)?,
                activity_weight: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut grouped: BTreeMap<(String, String, String), Vec<WorkCandidate>> = BTreeMap::new();
    for w in rows {
        let key = (
            w.title.trim().to_lowercase(),
            w.variant.trim().to_lowercase(),
            w.category.clone(),
        );
        grouped.entry(key).or_default().push(w);
    }

    let mut out = Vec::new();
    for (_key, mut list) in grouped {
        if list.len() > 1 {
            list.sort_by(|a, b| {
                b.activity_weight
                    .cmp(&a.activity_weight)
                    .then_with(|| a.id.cmp(&b.id))
            });
            let keep = list.remove(0);
            out.push((keep, list));
        }
    }
    Ok(out)
}

pub fn scan_duplicates(conn: &Connection) -> Result<DeduplicateScanResult, DbError> {
    let (dup_sessions, session_samples) = find_duplicate_session_ids(conn)?;
    let dup_reading = find_duplicate_reading_event_ids(conn)?;
    let dup_lookup = find_duplicate_lookup_event_ids(conn)?;
    let dup_mining = find_duplicate_mining_event_ids(conn)?;
    let dup_milestones = find_duplicate_milestone_ids(conn)?;
    let work_groups = find_duplicate_work_groups(conn)?;

    let duplicate_works_count: usize = work_groups.iter().map(|(_, dups)| dups.len()).sum();
    let duplicate_work_groups: Vec<DuplicateWorkGroupPreview> = work_groups
        .into_iter()
        .map(|(keep, dups)| DuplicateWorkGroupPreview {
            normalized_title: keep.title.trim().to_lowercase(),
            variant: keep.variant.clone(),
            category: keep.category.clone(),
            keep_work_uid: keep.uid,
            keep_title: keep.title,
            merge_work_uids: dups.iter().map(|d| d.uid.clone()).collect(),
            merge_titles: dups.into_iter().map(|d| d.title).collect(),
        })
        .collect();

    let total_duplicates = dup_sessions.len()
        + dup_reading.len()
        + dup_lookup.len()
        + dup_mining.len()
        + dup_milestones.len()
        + duplicate_works_count;

    Ok(DeduplicateScanResult {
        duplicate_sessions: dup_sessions.len(),
        duplicate_reading_events: dup_reading.len(),
        duplicate_lookup_events: dup_lookup.len(),
        duplicate_mining_events: dup_mining.len(),
        duplicate_milestones: dup_milestones.len(),
        duplicate_work_groups,
        duplicate_works_count,
        total_duplicates,
        session_samples,
    })
}

fn delete_ids_in_chunks(
    tx: &rusqlite::Transaction<'_>,
    table: &str,
    ids: &[i64],
) -> Result<usize, DbError> {
    if ids.is_empty() {
        return Ok(0);
    }
    let mut removed = 0usize;
    for chunk in ids.chunks(400) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("DELETE FROM {table} WHERE id IN ({placeholders})");
        let params_vec: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
        removed += tx.execute(&sql, params_vec.as_slice())?;
    }
    Ok(removed)
}

fn merge_work_into_keep(
    tx: &rusqlite::Transaction<'_>,
    keep_id: i64,
    keep_uid: &str,
    dup_id: i64,
) -> Result<(), DbError> {
    // 1. Re-point or merge units cleanly without hitting UNIQUE(work_id, unit_kind, number_label, title)
    let dup_units: Vec<(i64, String, String, String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT id, uid, unit_kind, number_label, title FROM units WHERE work_id = ?1",
        )?;
        let rows = stmt
            .query_map([dup_id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    for (unit_id, _unit_uid, unit_kind, number_label, title) in dup_units {
        let existing_keep_unit: Option<(i64, String)> = tx
            .query_row(
                "SELECT id, uid FROM units
                 WHERE work_id = ?1 AND unit_kind = ?2 AND number_label = ?3 AND title = ?4",
                params![keep_id, unit_kind, number_label, title],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();

        if let Some((target_unit_id, target_unit_uid)) = existing_keep_unit {
            tx.execute(
                "UPDATE sessions SET unit_id = ?1, unit_uid = ?2 WHERE unit_id = ?3",
                params![target_unit_id, target_unit_uid, unit_id],
            )?;
            tx.execute(
                "UPDATE reading_events SET unit_id = ?1 WHERE unit_id = ?2",
                params![target_unit_id, unit_id],
            )?;
            tx.execute(
                "UPDATE lookup_events SET unit_id = ?1 WHERE unit_id = ?2",
                params![target_unit_id, unit_id],
            )?;
            tx.execute(
                "UPDATE mining_events SET unit_id = ?1 WHERE unit_id = ?2",
                params![target_unit_id, unit_id],
            )?;
            tx.execute("DELETE FROM units WHERE id = ?1", [unit_id])?;
        } else {
            tx.execute(
                "UPDATE units SET work_id = ?1, work_uid = ?2 WHERE id = ?3",
                params![keep_id, keep_uid, unit_id],
            )?;
        }
    }

    // 2. Re-point child telemetry, milestones, and tags
    tx.execute(
        "UPDATE sessions SET work_id = ?1, work_uid = ?2 WHERE work_id = ?3",
        params![keep_id, keep_uid, dup_id],
    )?;
    tx.execute(
        "UPDATE reading_events SET work_id = ?1 WHERE work_id = ?2",
        params![keep_id, dup_id],
    )?;
    tx.execute(
        "UPDATE lookup_events SET work_id = ?1 WHERE work_id = ?2",
        params![keep_id, dup_id],
    )?;
    tx.execute(
        "UPDATE mining_events SET work_id = ?1 WHERE work_id = ?2",
        params![keep_id, dup_id],
    )?;
    tx.execute(
        "UPDATE milestones SET work_id = ?1, work_uid = ?2 WHERE work_id = ?3",
        params![keep_id, keep_uid, dup_id],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO work_tags (work_id, tag_id, updated_at)
         SELECT ?1, tag_id, updated_at FROM work_tags WHERE work_id = ?2",
        params![keep_id, dup_id],
    )?;
    tx.execute(
        "UPDATE words SET first_seen_work_id = ?1 WHERE first_seen_work_id = ?2",
        params![keep_id, dup_id],
    )?;

    // 3. Delete the duplicate work (AFTER DELETE triggers emit sync_tombstones automatically)
    tx.execute("DELETE FROM works WHERE id = ?1", [dup_id])?;
    Ok(())
}

pub async fn apply_deduplication(
    db: &DbHandle,
    covers: &CoverStore,
    app_data_dir: &Path,
    options: DeduplicateOptions,
) -> Result<DeduplicateApplyResult, DbError> {
    let preview = db.read(scan_duplicates).await?;
    let selected_work = (options.sessions && preview.duplicate_sessions > 0)
        || (options.reading_events && preview.duplicate_reading_events > 0)
        || (options.lookup_events && preview.duplicate_lookup_events > 0)
        || (options.mining_events && preview.duplicate_mining_events > 0)
        || (options.milestones && preview.duplicate_milestones > 0)
        || (options.merge_duplicate_works && preview.duplicate_works_count > 0);

    if !selected_work {
        return Ok(DeduplicateApplyResult {
            removed_sessions: 0,
            removed_reading_events: 0,
            removed_lookup_events: 0,
            removed_mining_events: 0,
            removed_milestones: 0,
            merged_works: 0,
            total_removed: 0,
            emergency_backup_filename: None,
            rollups_rebuilt: 0,
        });
    }

    // Create an atomic emergency ZIP backup before mutating user data.
    let backup_filename =
        create_emergency_zip_backup(db, covers, app_data_dir, "pre-deduplicate").await?;

    let opts = options.clone();
    let (
        merged_works,
        removed_sessions,
        removed_reading_events,
        removed_lookup_events,
        removed_mining_events,
        removed_milestones,
    ) = db
        .write(DbPriority::High, move |conn| {
            let tx = conn.transaction()?;

            // Merge duplicate works FIRST so newly combined works can also have
            // their duplicate sessions/events deduplicated in the same pass!
            let mut merged_w = 0usize;
            if opts.merge_duplicate_works {
                let groups = find_duplicate_work_groups(&tx)?;
                for (keep, dups) in groups {
                    for dup in dups {
                        merge_work_into_keep(&tx, keep.id, &keep.uid, dup.id)?;
                        merged_w += 1;
                    }
                }
            }

            let rem_sessions = if opts.sessions {
                let (ids, _) = find_duplicate_session_ids(&tx)?;
                delete_ids_in_chunks(&tx, "sessions", &ids)?
            } else {
                0
            };

            let rem_reading = if opts.reading_events {
                let ids = find_duplicate_reading_event_ids(&tx)?;
                delete_ids_in_chunks(&tx, "reading_events", &ids)?
            } else {
                0
            };

            let rem_lookup = if opts.lookup_events {
                let ids = find_duplicate_lookup_event_ids(&tx)?;
                delete_ids_in_chunks(&tx, "lookup_events", &ids)?
            } else {
                0
            };

            let rem_mining = if opts.mining_events {
                let ids = find_duplicate_mining_event_ids(&tx)?;
                delete_ids_in_chunks(&tx, "mining_events", &ids)?
            } else {
                0
            };

            let rem_milestones = if opts.milestones {
                let ids = find_duplicate_milestone_ids(&tx)?;
                delete_ids_in_chunks(&tx, "milestones", &ids)?
            } else {
                0
            };

            if merged_w > 0 || rem_sessions > 0 || rem_reading > 0 || rem_lookup > 0 || rem_mining > 0 {
                tx.execute("DELETE FROM daily_rollups", [])?;
                tx.execute("DELETE FROM work_daily_rollups", [])?;
                tx.execute("DELETE FROM tag_daily_rollups", [])?;
            }

            tx.commit()?;
            Ok((
                merged_w,
                rem_sessions,
                rem_reading,
                rem_lookup,
                rem_mining,
                rem_milestones,
            ))
        })
        .await?;

    let total_removed = merged_works
        + removed_sessions
        + removed_reading_events
        + removed_lookup_events
        + removed_mining_events
        + removed_milestones;

    let rollups_rebuilt = if merged_works > 0
        || removed_sessions > 0
        || removed_reading_events > 0
        || removed_lookup_events > 0
        || removed_mining_events > 0
    {
        rebuild_stale_rollups(db).await.unwrap_or(0)
    } else {
        0
    };

    Ok(DeduplicateApplyResult {
        removed_sessions,
        removed_reading_events,
        removed_lookup_events,
        removed_mining_events,
        removed_milestones,
        merged_works,
        total_removed,
        emergency_backup_filename: Some(backup_filename),
        rollups_rebuilt,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::priority_writer::DbHandle;
    use tempfile::TempDir;

    #[tokio::test]
    async fn scan_and_apply_deduplicates_sessions_events_milestones_and_works() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("kyaru.db");
        let covers = CoverStore::new(tmp.path().join("covers")).unwrap();
        let db = DbHandle::open(&db_path).unwrap();

        db.write(DbPriority::High, |conn| {
            let now = 1_700_000_000_000i64;
            conn.execute(
                "INSERT INTO works (uid, title, variant, category, created_at, updated_at, updated_by_device_id)
                 VALUES ('w1', 'Tsukihime', '', 'Playing', ?1, ?1, 'dev1'),
                        ('w2', 'tsukihime', '', 'Playing', ?1, ?1, 'dev1')",
                [now],
            )?;
            let w1: i64 = conn.query_row("SELECT id FROM works WHERE uid = 'w1'", [], |r| r.get(0))?;
            let w2: i64 = conn.query_row("SELECT id FROM works WHERE uid = 'w2'", [], |r| r.get(0))?;

            // Two exact duplicate sessions on w1, plus one on w2 that becomes a duplicate after work merge
            conn.execute(
                "INSERT INTO sessions (uid, work_id, work_uid, source, source_external_id, category, anchor_date, active_reading_seconds, characters_read, updated_at, updated_by_device_id)
                 VALUES ('s1', ?1, 'w1', 'csv', '', 'Playing', '2026-01-10', 600.0, 4200, ?3, 'dev1'),
                        ('s2', ?1, 'w1', 'csv', '', 'Playing', '2026-01-10', 600.0, 4200, ?3, 'dev1'),
                        ('s3', ?2, 'w2', 'csv', '', 'Playing', '2026-01-10', 600.0, 4200, ?3, 'dev1')",
                params![w1, w2, now],
            )?;

            // Duplicate reading events
            conn.execute(
                "INSERT INTO reading_events (uid, session_uid, work_id, timestamp_ms, logical_date, raw_text, cleaned_char_count)
                 VALUES ('re1', 's1', ?1, 1700000001000, '2026-01-10', 'こんにちは', 5),
                        ('re2', 's1', ?1, 1700000001000, '2026-01-10', 'こんにちは', 5)",
                [w1],
            )?;

            // Duplicate lookup events
            conn.execute(
                "INSERT INTO lookup_events (uid, session_uid, work_id, headword, reading, surface, timestamp_ms, logical_date)
                 VALUES ('le1', 's1', ?1, '月', 'つき', '月', 1700000002000, '2026-01-10'),
                        ('le2', 's1', ?1, '月', 'つき', '月', 1700000002000, '2026-01-10')",
                [w1],
            )?;

            // Duplicate milestones
            conn.execute(
                "INSERT INTO milestones (uid, work_id, work_uid, name, duration_minutes, characters, date, updated_at, updated_by_device_id)
                 VALUES ('m1', ?1, 'w1', 'Route 1', 120, 50000, '2026-01-10', ?2, 'dev1'),
                        ('m2', ?1, 'w1', 'Route 1', 120, 50000, '2026-01-10', ?2, 'dev1')",
                params![w1, now],
            )?;

            Ok(())
        })
        .await
        .unwrap();

        let scan = db.read(scan_duplicates).await.unwrap();
        assert_eq!(scan.duplicate_sessions, 1);
        assert_eq!(scan.duplicate_reading_events, 1);
        assert_eq!(scan.duplicate_lookup_events, 1);
        assert_eq!(scan.duplicate_milestones, 1);
        assert_eq!(scan.duplicate_works_count, 1);

        let res = apply_deduplication(
            &db,
            &covers,
            tmp.path(),
            DeduplicateOptions {
                merge_duplicate_works: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(res.merged_works, 1);
        // After merging w2 -> w1, s3 also becomes a duplicate of s1!
        assert_eq!(res.removed_sessions, 2);
        assert_eq!(res.removed_reading_events, 1);
        assert_eq!(res.removed_lookup_events, 1);
        assert_eq!(res.removed_milestones, 1);
        assert!(res.emergency_backup_filename.is_some());

        let post_scan = db.read(scan_duplicates).await.unwrap();
        assert_eq!(post_scan.total_duplicates, 0);
    }

    #[tokio::test]
    async fn detects_cross_source_gsm_import_vs_api_duplicates_and_keeps_event_backed() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("kyaru.db");
        let covers = CoverStore::new(tmp.path().join("covers")).unwrap();
        let db = DbHandle::open(&db_path).unwrap();

        db.write(DbPriority::High, |conn| {
            let now = 1_700_000_000_000i64;
            conn.execute(
                "INSERT INTO works (uid, title, variant, category, created_at, updated_at, updated_by_device_id)
                 VALUES ('w1', 'Test VN', '', 'Playing', ?1, ?1, 'dev1')",
                [now],
            )?;
            let w1: i64 =
                conn.query_row("SELECT id FROM works WHERE uid = 'w1'", [], |r| r.get(0))?;

            // Reproduces exact user screenshot:
            // 1. GSM DB import (event-backed, 2h 48m = 10080s, 24,779 ch) -> KEEP
            // 2. GSM DB import (event-backed, 1h 12m = 4320s, 11,322 ch) -> KEEP
            // 3. Kechimochi API [GSM sync:...] (summary-only, 2h 4m = 7440s, 24,779 ch) -> DUPLICATE
            // 4. Daily aggregate CSV summary (summary-only, 36,101 ch = 24,779 + 11,322) -> DUPLICATE
            conn.execute(
                "INSERT INTO sessions (uid, work_id, work_uid, source, source_external_id, category, anchor_date, active_reading_seconds, characters_read, lines_count, notes, is_event_backed, updated_at, updated_by_device_id)
                 VALUES ('s_gsm_1', ?1, 'w1', 'gsm_import', '', 'Playing', '2026-11-27', 10080.0, 24779, 500, 'Imported from GameSentenceMiner (gsm.db)', 1, ?2, 'dev1'),
                        ('s_gsm_2', ?1, 'w1', 'gsm_import', '', 'Playing', '2026-11-27', 4320.0, 11322, 220, 'Imported from GameSentenceMiner (gsm.db)', 1, ?2, 'dev1'),
                        ('s_api_dup', ?1, 'w1', 'kechimochi_api', '', 'Playing', '2026-11-27', 7440.0, 24779, 0, '[GSM sync:9ab1703885b245459]', 0, ?2, 'dev1'),
                        ('s_csv_sum_dup', ?1, 'w1', 'csv_import', '', 'Playing', '2026-11-27', 14400.0, 36101, 0, 'Daily rollup', 0, ?2, 'dev1')",
                params![w1, now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let scan = db.read(scan_duplicates).await.unwrap();
        assert_eq!(scan.duplicate_sessions, 2);

        let res = apply_deduplication(&db, &covers, tmp.path(), DeduplicateOptions::default())
            .await
            .unwrap();
        assert_eq!(res.removed_sessions, 2);

        let remaining_uids: Vec<String> = db
            .read(|conn| {
                let mut stmt = conn.prepare("SELECT uid FROM sessions ORDER BY uid ASC")?;
                let rows = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .unwrap();
        assert_eq!(remaining_uids, vec!["s_gsm_1", "s_gsm_2"]);
    }
}
