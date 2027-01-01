//! Game savedata auto-detection, portable location references, and two-way
//! cloud sync reusing Kyaru's existing `SyncTransport` (`LocalFolderTransport`
//! and `GoogleDriveTransport`) with a 70% deletion safety threshold (Phase D).

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;
use crate::sync::transport::{SyncNamespace, SyncTransport};

pub const DELETION_SAFETY_THRESHOLD: f64 = 0.7;
pub const MTIME_TOLERANCE_SECS: f64 = 1.0;

const SAVEDATA_FOLDER_NAMES: &[&str] = &["savedata", "userdata", "save", "saves"];
const KNOWN_FOLDER_PARTS: &[(&str, &[&str])] = &[
    ("saved_games", &["Saved Games"]),
    ("documents", &["Documents"]),
    ("roaming_app_data", &["AppData", "Roaming"]),
    ("local_app_data_low", &["AppData", "LocalLow"]),
    ("local_app_data", &["AppData", "Local"]),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SavedataMode {
    #[default]
    Folders,
    Files,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedataFolder {
    pub path: String,
    pub excluded: Vec<String>,
    pub source_id: String,
}

impl Default for SavedataFolder {
    fn default() -> Self {
        Self {
            path: String::new(),
            excluded: Vec::new(),
            source_id: "primary".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GameSavedataConfig {
    pub version: u32,
    pub mode: SavedataMode,
    pub folders: Vec<SavedataFolder>,
    pub sync_enabled: bool,
    pub auto_sync_on_exit: bool,
}

impl Default for GameSavedataConfig {
    fn default() -> Self {
        Self {
            version: 1,
            mode: SavedataMode::Folders,
            folders: Vec::new(),
            sync_enabled: false,
            auto_sync_on_exit: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolution {
    #[default]
    Defer,
    PreferLocal,
    PreferRemote,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflict {
    pub rel_path: String,
    pub local_mtime: f64,
    pub remote_mtime: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedSavedataCandidate {
    pub path: String,
    pub reason: String,
    pub score: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedataSyncResult {
    pub work_uid: String,
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    pub deleted_local: Vec<String>,
    pub deleted_remote: Vec<String>,
    pub skipped: Vec<String>,
    pub deferred_conflicts: Vec<SyncConflict>,
    pub synced_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PortableLocationRef {
    Install { rel_path: String },
    WindowsUserFolder { folder: String, rel_path: String },
    Prefix { rel_path: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSaveEntry {
    rel_path: String,
    sha256: String,
    mtime_secs: f64,
    size_bytes: u64,
    blob_key: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RemoteSavedataManifest {
    version: u32,
    work_uid: String,
    updated_at: String,
    entries: BTreeMap<String, RemoteSaveEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SavedataStoreDocument {
    configs: BTreeMap<String, GameSavedataConfig>,
    last_synced_mtimes: BTreeMap<String, BTreeMap<String, f64>>,
}

pub fn savedata_store_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("savedata.json")
}

fn load_store(app_data_dir: &Path) -> SavedataStoreDocument {
    let path = savedata_store_path(app_data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return SavedataStoreDocument::default();
    };
    serde_json::from_str::<SavedataStoreDocument>(&raw).unwrap_or_default()
}

fn save_store(app_data_dir: &Path, doc: &SavedataStoreDocument) -> Result<(), DbError> {
    let path = savedata_store_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(doc)
        .map_err(|e| DbError::Validation(format!("Serialize savedata store failed: {e}")))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    rename_with_retry(&tmp, &path)?;
    Ok(())
}

pub fn get_game_savedata_config(app_data_dir: &Path, work_uid: &str) -> GameSavedataConfig {
    load_store(app_data_dir)
        .configs
        .get(work_uid)
        .cloned()
        .unwrap_or_default()
}

pub fn save_game_savedata_config(
    app_data_dir: &Path,
    work_uid: &str,
    config: GameSavedataConfig,
) -> Result<GameSavedataConfig, DbError> {
    let mut doc = load_store(app_data_dir);
    doc.configs.insert(work_uid.to_string(), config.clone());
    save_store(app_data_dir, &doc)?;
    Ok(config)
}

pub fn reset_game_sync_manifest(app_data_dir: &Path, work_uid: &str) -> Result<(), DbError> {
    let mut doc = load_store(app_data_dir);
    doc.last_synced_mtimes.remove(work_uid);
    save_store(app_data_dir, &doc)
}

/// Scans the game's install directory and (if present) Wine prefix user folders
/// for likely savedata directories.
pub fn auto_detect_game_savedata(
    exe_path: &str,
    prefix_path: Option<&str>,
    work_title: &str,
) -> Vec<DetectedSavedataCandidate> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    let title_tokens: Vec<String> = work_title
        .split(|c: char| !c.is_alphanumeric())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() >= 3)
        .collect();

    if !exe_path.trim().is_empty() {
        if let Some(install_dir) = Path::new(exe_path.trim()).parent() {
            if install_dir.is_dir() {
                for entry in WalkDir::new(install_dir).max_depth(3).into_iter().flatten() {
                    let p = entry.path();
                    if !p.is_dir() || p == install_dir {
                        continue;
                    }
                    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    let lower = name.to_ascii_lowercase();
                    if SAVEDATA_FOLDER_NAMES.contains(&lower.as_str()) {
                        let p_str = p.to_string_lossy().into_owned();
                        if seen.insert(p_str.clone()) {
                            candidates.push(DetectedSavedataCandidate {
                                path: p_str,
                                reason: format!("Standard save folder '{name}' in install dir"),
                                score: 90,
                            });
                        }
                    }
                }
            }
        }
    }

    if let Some(pfx_raw) = prefix_path.filter(|s| !s.trim().is_empty()) {
        let users_dir = Path::new(pfx_raw).join("drive_c").join("users");
        if let Ok(user_entries) = fs::read_dir(&users_dir) {
            for user_entry in user_entries.flatten() {
                let user_dir = user_entry.path();
                if !user_dir.is_dir() {
                    continue;
                }
                let uname = user_entry.file_name().to_string_lossy().to_ascii_lowercase();
                if uname == "public" {
                    continue;
                }
                for (label, parts) in KNOWN_FOLDER_PARTS {
                    let mut root = user_dir.clone();
                    for part in *parts {
                        root = root.join(part);
                    }
                    if !root.is_dir() {
                        continue;
                    }
                    for entry in WalkDir::new(&root)
                        .min_depth(1)
                        .max_depth(2)
                        .into_iter()
                        .flatten()
                    {
                        let p = entry.path();
                        if !p.is_dir() {
                            continue;
                        }
                        let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
                        if matches!(
                            name_lower.as_str(),
                            "microsoft" | "windows" | "temp" | "internet explorer"
                        ) {
                            continue;
                        }
                        let matched = title_tokens
                            .iter()
                            .any(|tok| name_lower.contains(tok.as_str()));
                        if matched {
                            let p_str = p.to_string_lossy().into_owned();
                            if seen.insert(p_str.clone()) {
                                candidates.push(DetectedSavedataCandidate {
                                    path: p_str,
                                    reason: format!("Matched title in prefix {label}"),
                                    score: 80,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    candidates.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    candidates.truncate(20);
    candidates
}

fn manifest_key(work_uid: &str) -> String {
    let safe: String = work_uid
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("savedata-manifest-{safe}.json")
}

fn blob_key(sha256: &str) -> String {
    format!("savedata-blob-{sha256}.bin")
}

fn hash_file_and_mtime(path: &Path) -> Result<(String, f64, u64), String> {
    let bytes = fs::read(path).map_err(|e| format!("Read save file '{}': {e}", path.display()))?;
    let sha256 = hex::encode(Sha256::digest(&bytes));
    let meta = fs::metadata(path).map_err(|e| format!("Stat save file '{}': {e}", path.display()))?;
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    Ok((sha256, mtime_secs, bytes.len() as u64))
}

type LocalFileMap = BTreeMap<String, (PathBuf, String, f64, u64)>;

fn scan_local_files(folders: &[SavedataFolder]) -> Result<LocalFileMap, String> {
    let mut files = BTreeMap::new();
    for folder in folders {
        let root = Path::new(folder.path.trim());
        if !root.is_dir() {
            continue;
        }
        let prefix = if folder.source_id.trim().is_empty() || folder.source_id == "primary" {
            String::new()
        } else {
            format!("{}/", folder.source_id.trim())
        };
        for entry in WalkDir::new(root).into_iter().flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Ok(rel) = p.strip_prefix(root) else {
                continue;
            };
            let rel_str = format!(
                "{prefix}{}",
                rel.to_string_lossy().replace('\\', "/")
            );
            if folder
                .excluded
                .iter()
                .any(|ex| !ex.trim().is_empty() && rel_str.contains(ex.trim()))
            {
                continue;
            }
            let (sha, mtime, size) = hash_file_and_mtime(p)?;
            files.insert(rel_str, (p.to_path_buf(), sha, mtime, size));
        }
    }
    Ok(files)
}

fn resolve_local_dest(folders: &[SavedataFolder], rel_path: &str) -> Option<PathBuf> {
    if folders.is_empty() {
        return None;
    }
    // Check if rel_path has a secondary source_id prefix
    if let Some((first, rest)) = rel_path.split_once('/') {
        if let Some(folder) = folders.iter().find(|f| f.source_id == first) {
            return Some(Path::new(folder.path.trim()).join(rest));
        }
    }
    Some(Path::new(folders[0].path.trim()).join(rel_path))
}

/// Performs two-way savedata sync for `work_uid` over Kyaru's active `SyncTransport`
/// (`LocalFolderTransport` or `GoogleDriveTransport`), enforcing the 70% deletion
/// safety threshold and conflict resolution policy.
pub async fn sync_game_savedata(
    app_data_dir: &Path,
    work_uid: &str,
    transport: &dyn SyncTransport,
    resolution: ConflictResolution,
) -> Result<SavedataSyncResult, String> {
    let mut store = load_store(app_data_dir);
    let config = store
        .configs
        .get(work_uid)
        .cloned()
        .ok_or_else(|| "No savedata folders configured for this game".to_string())?;
    if config.folders.is_empty() {
        return Err("Configure at least one savedata folder before syncing".into());
    }

    let m_key = manifest_key(work_uid);
    let (mut remote_manifest, remote_etag) = match transport
        .get_bytes(SyncNamespace::Media, &m_key)
        .await
        .map_err(|e| format!("Fetch remote savedata manifest: {e}"))?
    {
        Some((bytes, etag)) => {
            let parsed = serde_json::from_slice::<RemoteSavedataManifest>(&bytes)
                .map_err(|e| format!("Parse remote savedata manifest: {e}"))?;
            (parsed, Some(etag))
        }
        None => (
            RemoteSavedataManifest {
                version: 1,
                work_uid: work_uid.to_string(),
                updated_at: String::new(),
                entries: BTreeMap::new(),
            },
            None,
        ),
    };

    let local_files = scan_local_files(&config.folders)?;
    let last_mtimes = store
        .last_synced_mtimes
        .get(work_uid)
        .cloned()
        .unwrap_or_default();

    // 70% Deletion Safety Guard: if local is empty/mostly missing compared to last sync,
    // refuse to delete remote files (treat as fresh/unmounted prefix and download instead).
    let prev_count = last_mtimes.len();
    let missing_local_count = last_mtimes
        .keys()
        .filter(|k| !local_files.contains_key(*k))
        .count();
    let deletion_guard_triggered = prev_count > 0
        && (missing_local_count as f64 / prev_count as f64) >= DELETION_SAFETY_THRESHOLD;

    let mut all_paths: HashSet<String> = HashSet::new();
    all_paths.extend(local_files.keys().cloned());
    all_paths.extend(remote_manifest.entries.keys().cloned());

    let mut result = SavedataSyncResult {
        work_uid: work_uid.to_string(),
        uploaded: Vec::new(),
        downloaded: Vec::new(),
        deleted_local: Vec::new(),
        deleted_remote: Vec::new(),
        skipped: Vec::new(),
        deferred_conflicts: Vec::new(),
        synced_at: chrono::Utc::now().to_rfc3339(),
    };
    let mut new_mtimes: BTreeMap<String, f64> = last_mtimes.clone();
    let mut manifest_dirty = false;

    let mut sorted_paths: Vec<String> = all_paths.into_iter().collect();
    sorted_paths.sort();

    for rel in sorted_paths {
        let local = local_files.get(&rel);
        let remote = remote_manifest.entries.get(&rel).cloned();
        let prev_mtime = last_mtimes.get(&rel).copied();

        match (local, remote) {
            (Some((l_path, l_sha, l_mtime, l_size)), Some(r_entry)) => {
                if *l_sha == r_entry.sha256 {
                    result.skipped.push(rel.clone());
                    new_mtimes.insert(rel, *l_mtime);
                    continue;
                }
                let local_changed = prev_mtime
                    .map(|pm| (*l_mtime - pm).abs() > MTIME_TOLERANCE_SECS)
                    .unwrap_or(true);
                let remote_changed = prev_mtime
                    .map(|pm| (r_entry.mtime_secs - pm).abs() > MTIME_TOLERANCE_SECS)
                    .unwrap_or(true);

                let action = if local_changed && remote_changed {
                    match resolution {
                        ConflictResolution::Defer => {
                            result.deferred_conflicts.push(SyncConflict {
                                rel_path: rel.clone(),
                                local_mtime: *l_mtime,
                                remote_mtime: r_entry.mtime_secs,
                            });
                            continue;
                        }
                        ConflictResolution::PreferLocal => "upload",
                        ConflictResolution::PreferRemote => "download",
                    }
                } else if local_changed {
                    "upload"
                } else {
                    "download"
                };

                if action == "upload" {
                    let b_key = blob_key(l_sha);
                    transport
                        .upload_file(SyncNamespace::Media, &b_key, l_path, None)
                        .await
                        .map_err(|e| format!("Upload save '{rel}': {e}"))?;
                    remote_manifest.entries.insert(
                        rel.clone(),
                        RemoteSaveEntry {
                            rel_path: rel.clone(),
                            sha256: l_sha.clone(),
                            mtime_secs: *l_mtime,
                            size_bytes: *l_size,
                            blob_key: b_key,
                        },
                    );
                    new_mtimes.insert(rel.clone(), *l_mtime);
                    result.uploaded.push(rel);
                    manifest_dirty = true;
                } else if let Some(dest) = resolve_local_dest(&config.folders, &rel) {
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).map_err(|e| format!("Create save dir: {e}"))?;
                    }
                    transport
                        .download_file(
                            SyncNamespace::Media,
                            &r_entry.blob_key,
                            &dest,
                            Some(&r_entry.sha256),
                            None,
                        )
                        .await
                        .map_err(|e| format!("Download save '{rel}': {e}"))?;
                    let (_, new_mt, _) = hash_file_and_mtime(&dest)?;
                    new_mtimes.insert(rel.clone(), new_mt);
                    result.downloaded.push(rel);
                }
            }
            (Some((l_path, l_sha, l_mtime, l_size)), None) => {
                if prev_mtime.is_some() && !deletion_guard_triggered {
                    // Deleted on remote since last sync
                    let _ = fs::remove_file(l_path);
                    new_mtimes.remove(&rel);
                    result.deleted_local.push(rel);
                } else {
                    let b_key = blob_key(l_sha);
                    transport
                        .upload_file(SyncNamespace::Media, &b_key, l_path, None)
                        .await
                        .map_err(|e| format!("Upload save '{rel}': {e}"))?;
                    remote_manifest.entries.insert(
                        rel.clone(),
                        RemoteSaveEntry {
                            rel_path: rel.clone(),
                            sha256: l_sha.clone(),
                            mtime_secs: *l_mtime,
                            size_bytes: *l_size,
                            blob_key: b_key,
                        },
                    );
                    new_mtimes.insert(rel.clone(), *l_mtime);
                    result.uploaded.push(rel);
                    manifest_dirty = true;
                }
            }
            (None, Some(r_entry)) => {
                if prev_mtime.is_some() && !deletion_guard_triggered {
                    remote_manifest.entries.remove(&rel);
                    new_mtimes.remove(&rel);
                    result.deleted_remote.push(rel);
                    manifest_dirty = true;
                } else if let Some(dest) = resolve_local_dest(&config.folders, &rel) {
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).map_err(|e| format!("Create save dir: {e}"))?;
                    }
                    transport
                        .download_file(
                            SyncNamespace::Media,
                            &r_entry.blob_key,
                            &dest,
                            Some(&r_entry.sha256),
                            None,
                        )
                        .await
                        .map_err(|e| format!("Download save '{rel}': {e}"))?;
                    let (_, new_mt, _) = hash_file_and_mtime(&dest)?;
                    new_mtimes.insert(rel.clone(), new_mt);
                    result.downloaded.push(rel);
                }
            }
            (None, None) => {}
        }
    }

    if manifest_dirty {
        remote_manifest.version = 1;
        remote_manifest.updated_at = result.synced_at.clone();
        let bytes = serde_json::to_vec_pretty(&remote_manifest)
            .map_err(|e| format!("Serialize remote savedata manifest: {e}"))?;
        transport
            .put_bytes_cas(
                SyncNamespace::Media,
                &m_key,
                &bytes,
                remote_etag.as_deref(),
            )
            .await
            .map_err(|e| format!("Write remote savedata manifest: {e}"))?;
    }

    store.last_synced_mtimes.insert(work_uid.to_string(), new_mtimes);
    save_store(app_data_dir, &store).map_err(|e| e.to_string())?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::local_folder::LocalFolderTransport;

    #[test]
    fn auto_detects_install_and_prefix_savedata_folders() {
        let dir = tempfile::tempdir().expect("tempdir");
        let game_dir = dir.path().join("Clannad");
        let save_dir = game_dir.join("savedata");
        fs::create_dir_all(&save_dir).unwrap();
        let exe = game_dir.join("REALLIVE.EXE");
        fs::write(&exe, b"exe").unwrap();

        let pfx = dir.path().join("pfx");
        let pfx_save = pfx.join("drive_c/users/steamuser/Documents/Clannad");
        fs::create_dir_all(&pfx_save).unwrap();

        let detected = auto_detect_game_savedata(
            &exe.to_string_lossy(),
            Some(&pfx.to_string_lossy()),
            "Clannad",
        );
        assert_eq!(detected.len(), 2);
        assert_eq!(detected[0].path, save_dir.to_string_lossy());
        assert_eq!(detected[1].path, pfx_save.to_string_lossy());
    }

    #[tokio::test]
    async fn syncs_savedata_two_way_over_local_folder_transport_with_deletion_guard() {
        let app_dir = tempfile::tempdir().expect("app_dir");
        let sync_dir = tempfile::tempdir().expect("sync_dir");
        let save_dir = tempfile::tempdir().expect("save_dir");
        fs::write(save_dir.path().join("slot01.sav"), b"save-v1").unwrap();

        save_game_savedata_config(
            app_dir.path(),
            "work-vn-1",
            GameSavedataConfig {
                version: 1,
                mode: SavedataMode::Folders,
                folders: vec![SavedataFolder {
                    path: save_dir.path().to_string_lossy().into_owned(),
                    excluded: vec![],
                    source_id: "primary".into(),
                }],
                sync_enabled: true,
                auto_sync_on_exit: true,
            },
        )
        .unwrap();

        let transport = LocalFolderTransport::new(sync_dir.path(), "default").unwrap();
        let first = sync_game_savedata(
            app_dir.path(),
            "work-vn-1",
            &transport,
            ConflictResolution::Defer,
        )
        .await
        .unwrap();
        assert_eq!(first.uploaded, vec!["slot01.sav"]);

        // Wipe local folder: 70% deletion safety threshold restores from remote instead of wiping cloud!
        fs::remove_file(save_dir.path().join("slot01.sav")).unwrap();
        let restored = sync_game_savedata(
            app_dir.path(),
            "work-vn-1",
            &transport,
            ConflictResolution::Defer,
        )
        .await
        .unwrap();
        assert_eq!(restored.downloaded, vec!["slot01.sav"]);
        assert!(restored.deleted_remote.is_empty());
        assert_eq!(fs::read(save_dir.path().join("slot01.sav")).unwrap(), b"save-v1");
    }
}
