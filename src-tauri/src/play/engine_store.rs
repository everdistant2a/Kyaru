//! Layered built-in + on-demand game text-hook engine and Agent script store.
//!
//! Under Kyaru's `GPL-3.0-or-later` license, Desktop builds (`Arch`, `AppImage`,
//! `Windows NSIS`, `Windows Portable`) ship `kyaru-hook-helper.exe`, `LunaHook`,
//! `Frida` (`linux-x86_64-musl` + `windows-x86_64` for Wine/Proton), and
//! `0xDC00/scripts` **built-in** inside read-only bundle resource directories.
//!
//! User overrides and optional on-demand packages (`0xDC00/scripts` community
//! refreshes, `VOCR6` / `MeikiOCR` local OCR ONNX models) layer cleanly in
//! `<app_data_dir>/texthook/<id>`, streaming directly to disk with live byte
//! progress, background `spawn_blocking` extraction, file-to-file `xz -d`
//! decompression (eliminating 64 KiB Unix pipe deadlocks), and instant
//! user cancellation.

use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Seek};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;
use crate::remote_fetch::{self, FetchError};

pub const LUNA_PINNED_VERSION: &str = "12.1.4.9";
pub const LUNA_RELEASE_ZIP_URL: &str =
    "https://github.com/HIllya51/LunaTranslator/releases/download/v12.1.4.9/LunaTranslator_x64.zip";

pub const AGENT_SCRIPTS_REPO: &str = "0xDC00/scripts";
pub const AGENT_SCRIPTS_ZIP_URL: &str =
    "https://github.com/0xDC00/scripts/archive/refs/heads/main.zip";

/// Frida 16.7.19 preserves full API compatibility with `0xDC00/scripts` and
/// provides compact static `linux-x86_64-musl` + `windows-x86_64` binaries.
pub const FRIDA_NATIVE_VERSION: &str = "16.7.19";
pub const FRIDA_WINE_VERSION: &str = "16.7.19";

pub const VOCR6_MODEL_URL: &str =
    "https://huggingface.co/bee-san/vita-vn-ocr/resolve/main/vocr6-L-fast.onnx";
pub const VOCR6_PINNED_VERSION: &str = "6.0-L";
pub const MEIKI_DET_URL: &str =
    "https://huggingface.co/rtr46/meiki.text.detect.v0/resolve/a9cffa4f60cbf72ddb87edf19c6f98a01cd042e6/meiki.text.detect.v0.1.320x192.onnx";
pub const MEIKI_DET_SHA256: &str =
    "8cdc5daa5c13a5f93adb40ee2e53ad1a3d2f7e372584c5c665b038adeb74ae6d";
pub const MEIKI_PINNED_VERSION: &str = "0.1";

pub const PADDLE_DET_URL: &str =
    "https://huggingface.co/monkt/paddleocr-onnx/resolve/main/detection/v5/det.onnx";
pub const PADDLE_REC_URL: &str =
    "https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/japanese/rec.onnx";
pub const PADDLE_DICT_URL: &str =
    "https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/japanese/dict.txt";
pub const PADDLE_PINNED_VERSION: &str = "pp-ocr-v5-ja";

const MAX_ENGINE_DOWNLOAD_BYTES: u64 = 180 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 4096;
const MAX_UNPACKED_FILE_BYTES: u64 = 140 * 1024 * 1024;
const MAX_UNPACKED_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnginePackageId {
    LunaHook,
    FridaNative,
    FridaWine,
    AgentScripts,
    OcrVocr6,
    OcrMeiki,
    OcrPaddle,
}

impl EnginePackageId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LunaHook => "luna_hook",
            Self::FridaNative => "frida_native",
            Self::FridaWine => "frida_wine",
            Self::AgentScripts => "agent_scripts",
            Self::OcrVocr6 => "ocr_vocr6",
            Self::OcrMeiki => "ocr_meiki",
            Self::OcrPaddle => "ocr_paddle",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::LunaHook => "LunaHook",
            Self::FridaNative => "Frida (Native Agent Runtime)",
            Self::FridaWine => "Frida (Wine/Proton Agent Runtime)",
            Self::AgentScripts => "Agent Scripts (0xDC00/scripts)",
            Self::OcrVocr6 => "VOCR6 (Visual Novel Local OCR)",
            Self::OcrMeiki => "MeikiOCR (Japanese Game OCR)",
            Self::OcrPaddle => "PaddleOCR (Local Japanese OCR)",
        }
    }

    pub fn license(self) -> &'static str {
        match self {
            Self::LunaHook => "GPL-3.0",
            Self::FridaNative | Self::FridaWine => "wxWindows Library Licence 3.1",
            Self::AgentScripts | Self::OcrVocr6 | Self::OcrMeiki => "MIT",
            Self::OcrPaddle => "Apache-2.0",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageInstallSource {
    Builtin,
    UserOverride,
    NotInstalled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnginePackageStatus {
    pub id: EnginePackageId,
    pub name: String,
    pub license: String,
    pub installed: bool,
    pub source: PackageInstallSource,
    pub bundled_available: bool,
    pub version: Option<String>,
    pub pinned_version: String,
    pub install_dir: String,
    pub has_rollback: bool,
    pub file_count: usize,
    pub installed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEnginesOverview {
    pub packages: Vec<EnginePackageStatus>,
    pub helper_available: bool,
    pub helper_path: Option<String>,
    pub active_session_blocks_updates: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineDownloadProgressEvent {
    pub package_id: EnginePackageId,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledMetadata {
    package: EnginePackageId,
    version: String,
    installed_at_ms: i64,
    files: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct PinnedZipEntry {
    pub zip_entry: &'static str,
    pub dest_rel: &'static str,
    pub sha256: &'static str,
}

/// Pinned GPL-3.0 LunaHook files extracted from upstream `LunaTranslator_x64.zip`.
/// Excludes proprietary Microsoft VC++ CRT DLLs (`msvcp140.dll`, `vcruntime140.dll`),
/// relying on Windows OS System Libraries / Wine LGPL builtins per GPLv3 Section 1.
pub const LUNA_PINNED_ENTRIES: &[PinnedZipEntry] = &[
    PinnedZipEntry {
        zip_entry: "LunaTranslator_x64/files/LunaHook/LunaHost64.dll",
        dest_rel: "LunaHost64.dll",
        sha256: "d70957919893f65c9acdcce08081569bb72a31abecfc5650d81db9a4666a29ac",
    },
    PinnedZipEntry {
        zip_entry: "LunaTranslator_x64/files/LunaHook/LunaHook64.dll",
        dest_rel: "LunaHook64.dll",
        sha256: "20cebbeaa596ef8d0e0f1f719af71e5e136d33073fa1fc196af5efa8a6aa22f5",
    },
    PinnedZipEntry {
        zip_entry: "LunaTranslator_x64/files/LunaHook/LunaHook32.dll",
        dest_rel: "LunaHook32.dll",
        sha256: "983698627ccde3e2aafe11a68a5517947a9337ff2ec57bddc9a9388c85cccbb7",
    },
    PinnedZipEntry {
        zip_entry: "LunaTranslator_x64/files/LunaHook/BakinClrHelper.dll",
        dest_rel: "BakinClrHelper.dll",
        sha256: "cf74b31d3c4a4e3b0db253f2b0a1278203baf61f8c106e58a138fd3ebe2255be",
    },
];

pub fn texthook_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("texthook")
}

pub fn package_dir(app_data_dir: &Path, id: EnginePackageId) -> PathBuf {
    texthook_root(app_data_dir).join(id.as_str())
}

pub fn package_rollback_dir(app_data_dir: &Path, id: EnginePackageId) -> PathBuf {
    texthook_root(app_data_dir).join(format!("{}.prev", id.as_str()))
}

pub fn scripts_user_dir(app_data_dir: &Path) -> PathBuf {
    texthook_root(app_data_dir).join("agent_scripts_custom")
}

fn metadata_path(dir: &Path) -> PathBuf {
    dir.join(".kyaru-package.json")
}

/// Discovers standard Desktop bundle resource directories (Arch `/usr/lib/kyaru`,
/// Linux AppImage, Windows NSIS & Portable ZIP, and local `src-tauri/resources`).
pub fn default_system_resource_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.to_path_buf());
            dirs.push(exe_dir.join("resources"));
            if let Some(parent) = exe_dir.parent() {
                dirs.push(parent.join("lib").join("kyaru"));
                dirs.push(parent.join("lib").join("Kyaru"));
                dirs.push(parent.join("share").join("kyaru"));
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/lib/kyaru"));
        dirs.push(PathBuf::from("/usr/local/lib/kyaru"));
    }
    let dev_res = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources");
    if dev_res.is_dir() {
        dirs.push(dev_res);
    }
    let mut seen = HashSet::new();
    dirs.into_iter()
        .filter(|p| seen.insert(p.clone()))
        .collect()
}

pub fn dir_has_package_payload(dir: &Path, id: EnginePackageId) -> bool {
    if !dir.is_dir() {
        return false;
    }
    match id {
        EnginePackageId::LunaHook => {
            dir.join("LunaHost64.dll").is_file()
                && dir.join("LunaHook64.dll").is_file()
                && dir.join("LunaHook32.dll").is_file()
        }
        EnginePackageId::AgentScripts => {
            if let Ok(rd) = std::fs::read_dir(dir) {
                rd.filter_map(Result::ok).any(|e| {
                    e.path()
                        .extension()
                        .and_then(|x| x.to_str())
                        .is_some_and(|ext| {
                            matches!(ext.to_ascii_lowercase().as_str(), "js" | "mjs" | "cjs")
                        })
                })
            } else {
                false
            }
        }
        EnginePackageId::FridaNative => {
            let bin = if cfg!(windows) {
                "frida-inject.exe"
            } else {
                "frida-inject"
            };
            dir.join(bin).is_file()
        }
        EnginePackageId::FridaWine => {
            dir.join("frida-inject.exe").is_file() || dir.join("frida-server-x64.exe").is_file()
        }
        EnginePackageId::OcrVocr6 => dir.join("vocr6-L-fast.onnx").is_file(),
        EnginePackageId::OcrMeiki => dir.join("meiki.text.detect.v0.1.320x192.onnx").is_file(),
        EnginePackageId::OcrPaddle => {
            dir.join("det.onnx").is_file()
                && dir.join("rec.onnx").is_file()
                && dir.join("dict.txt").is_file()
        }
    }
}

/// Searches read-only bundled `resource_dirs` for a pre-installed texthook package.
pub fn find_bundled_package_dir(
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
) -> Option<PathBuf> {
    for res in resource_dirs {
        for cand in [res.join("texthook").join(id.as_str()), res.join(id.as_str())] {
            if dir_has_package_payload(&cand, id) {
                return Some(cand);
            }
        }
    }
    None
}

/// Resolves the active directory for `id`: prefers a user override in
/// `<app_data_dir>/texthook/<id>`, falling back to the built-in bundle directory.
pub fn resolve_active_package_dir(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
) -> Option<(PathBuf, PackageInstallSource)> {
    let user_dir = package_dir(app_data_dir, id);
    if dir_has_package_payload(&user_dir, id) {
        return Some((user_dir, PackageInstallSource::UserOverride));
    }
    find_bundled_package_dir(resource_dirs, id).map(|dir| (dir, PackageInstallSource::Builtin))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<String, DbError> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Validates a relative archive path against traversal (`..`), absolute roots,
/// or backslashes.
pub fn validate_safe_rel_path(raw: &str) -> Result<PathBuf, DbError> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./");
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return Err(DbError::Validation(format!("Unsafe archive path: {raw}")));
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() || s.contains('\0') {
                    return Err(DbError::Validation(format!("Invalid path segment: {raw}")));
                }
                clean.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(DbError::Validation(format!(
                    "Path traversal rejected in archive: {raw}"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(DbError::Validation(format!("Empty archive path: {raw}")));
    }
    Ok(clean)
}

pub fn extract_verified_zip_reader<R: Read + Seek>(
    reader: R,
    entries: &[PinnedZipEntry],
) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    let mut archive = ZipArchive::new(reader)
        .map_err(|e| DbError::Validation(format!("Invalid engine ZIP archive: {e}")))?;

    let mut extracted = BTreeMap::new();
    let mut total_bytes: u64 = 0;

    for spec in entries {
        let safe_dest = validate_safe_rel_path(spec.dest_rel)?;
        let mut file = archive.by_name(spec.zip_entry).map_err(|_| {
            DbError::Validation(format!(
                "Archive missing required file: {}",
                spec.zip_entry
            ))
        })?;
        if file.size() > MAX_UNPACKED_FILE_BYTES {
            return Err(DbError::Validation(format!(
                "Archive entry {} exceeds size limit",
                spec.zip_entry
            )));
        }
        total_bytes = total_bytes.saturating_add(file.size());
        if total_bytes > MAX_UNPACKED_TOTAL_BYTES {
            return Err(DbError::Validation(
                "Archive total unpacked size exceeds safety limit".into(),
            ));
        }
        let mut buf = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut buf)?;
        let actual_hash = sha256_hex(&buf);
        if !spec.sha256.is_empty() && actual_hash != spec.sha256.to_ascii_lowercase() {
            return Err(DbError::Validation(format!(
                "SHA-256 mismatch for {}: expected {}, got {}",
                spec.dest_rel, spec.sha256, actual_hash
            )));
        }
        extracted.insert(
            safe_dest.to_string_lossy().replace('\\', "/"),
            (buf, actual_hash),
        );
    }

    Ok(extracted)
}

pub fn extract_verified_zip_entries(
    zip_bytes: &[u8],
    entries: &[PinnedZipEntry],
) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    extract_verified_zip_reader(std::io::Cursor::new(zip_bytes), entries)
}

pub fn extract_agent_scripts_reader<R: Read + Seek>(
    reader: R,
) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    let mut archive = ZipArchive::new(reader)
        .map_err(|e| DbError::Validation(format!("Invalid scripts ZIP archive: {e}")))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(DbError::Validation(format!(
            "Scripts archive has too many entries ({})",
            archive.len()
        )));
    }

    let mut extracted = BTreeMap::new();
    let mut total_bytes: u64 = 0;

    for idx in 0..archive.len() {
        let mut file = archive
            .by_index(idx)
            .map_err(|e| DbError::Validation(format!("Corrupt ZIP entry {idx}: {e}")))?;
        if file.is_dir() {
            continue;
        }
        let raw_name = file
            .name()
            .map_err(|e| DbError::Validation(format!("Invalid ZIP entry name {idx}: {e}")))?
            .replace('\\', "/");
        let stripped = match raw_name.split_once('/') {
            Some((_, rest)) if !rest.is_empty() => rest,
            _ => raw_name.as_str(),
        };
        let safe_rel = validate_safe_rel_path(stripped)?;
        let rel_str = safe_rel.to_string_lossy().replace('\\', "/");
        let lower = rel_str.to_ascii_lowercase();
        let keep = lower.ends_with(".js")
            || lower.ends_with(".mjs")
            || lower.ends_with(".cjs")
            || lower.ends_with(".json")
            || lower.starts_with("license");
        if !keep {
            continue;
        }
        if file.size() > 8 * 1024 * 1024 {
            continue;
        }
        total_bytes = total_bytes.saturating_add(file.size());
        if total_bytes > MAX_UNPACKED_TOTAL_BYTES {
            return Err(DbError::Validation(
                "Scripts archive exceeds maximum unpacked size".into(),
            ));
        }
        let mut buf = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut buf)?;
        let hash = sha256_hex(&buf);
        extracted.insert(rel_str, (buf, hash));
    }

    if extracted.is_empty() {
        return Err(DbError::Validation(
            "Scripts archive contained no JavaScript files".into(),
        ));
    }
    Ok(extracted)
}

pub fn extract_agent_scripts_zip(
    zip_bytes: &[u8],
) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    extract_agent_scripts_reader(std::io::Cursor::new(zip_bytes))
}

/// Atomically installs `files` into `<app_data_dir>/texthook/<id>`, preserving
/// any user-edited files when `preserve_user_edits` is true, and keeping the
/// previous user installation in `<id>.prev` for rollback.
pub fn commit_staged_package(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    version: &str,
    files: &BTreeMap<String, (Vec<u8>, String)>,
    preserve_user_edits: bool,
) -> Result<EnginePackageStatus, DbError> {
    let root = texthook_root(app_data_dir);
    std::fs::create_dir_all(&root)?;

    let target_dir = package_dir(app_data_dir, id);
    let rollback_dir = package_rollback_dir(app_data_dir, id);
    let stage_dir = root.join(format!(
        "{}.stage.{}.{}",
        id.as_str(),
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&stage_dir)?;

    let previous_meta: Option<InstalledMetadata> =
        std::fs::read_to_string(metadata_path(&target_dir))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());

    let mut manifest_hashes = BTreeMap::new();
    for (rel, (bytes, hash)) in files {
        let safe = validate_safe_rel_path(rel)?;
        let out_path = stage_dir.join(&safe);
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&out_path, bytes)?;
        manifest_hashes.insert(rel.clone(), hash.clone());
    }

    if preserve_user_edits && target_dir.is_dir() {
        let prev_hashes = previous_meta
            .as_ref()
            .map(|m| m.files.clone())
            .unwrap_or_default();
        let mut incoming_keys: HashSet<String> = files.keys().cloned().collect();
        for entry in walkdir::WalkDir::new(&target_dir)
            .into_iter()
            .filter_map(Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let Ok(rel) = entry.path().strip_prefix(&target_dir) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str == ".kyaru-package.json" {
                continue;
            }
            let Ok(local_hash) = sha256_file(entry.path()) else {
                continue;
            };
            let was_upstream_unmodified = prev_hashes
                .get(&rel_str)
                .is_some_and(|prev| prev == &local_hash);
            if !was_upstream_unmodified {
                let dest = stage_dir.join(rel);
                if let Some(parent) = dest.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::copy(entry.path(), &dest);
                incoming_keys.insert(rel_str);
            }
        }
    }

    let meta = InstalledMetadata {
        package: id,
        version: version.to_string(),
        installed_at_ms: chrono::Utc::now().timestamp_millis(),
        files: manifest_hashes,
    };
    let meta_bytes = serde_json::to_vec_pretty(&meta)
        .map_err(|e| DbError::Validation(format!("Serialize package metadata failed: {e}")))?;
    std::fs::write(metadata_path(&stage_dir), meta_bytes)?;

    if target_dir.exists() {
        if rollback_dir.exists() {
            let _ = std::fs::remove_dir_all(&rollback_dir);
        }
        rename_with_retry(&target_dir, &rollback_dir)?;
    }
    if let Err(err) = rename_with_retry(&stage_dir, &target_dir) {
        if rollback_dir.exists() && !target_dir.exists() {
            let _ = rename_with_retry(&rollback_dir, &target_dir);
        }
        let _ = std::fs::remove_dir_all(&stage_dir);
        return Err(err.into());
    }

    Ok(inspect_package_status(app_data_dir, resource_dirs, id))
}

fn count_dir_files(dir: &Path) -> usize {
    walkdir::WalkDir::new(dir)
        .max_depth(4)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_type().is_file()
                && e.file_name().to_string_lossy() != ".kyaru-package.json"
        })
        .count()
}

pub fn inspect_package_status(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
) -> EnginePackageStatus {
    let user_dir = package_dir(app_data_dir, id);
    let rollback = package_rollback_dir(app_data_dir, id);
    let bundled_dir = find_bundled_package_dir(resource_dirs, id);
    let bundled_available = bundled_dir.is_some();

    let (active_dir, source) = if dir_has_package_payload(&user_dir, id) {
        (user_dir, PackageInstallSource::UserOverride)
    } else if let Some(bdir) = bundled_dir {
        (bdir, PackageInstallSource::Builtin)
    } else {
        (user_dir, PackageInstallSource::NotInstalled)
    };

    let installed = source != PackageInstallSource::NotInstalled;
    let meta: Option<InstalledMetadata> = std::fs::read_to_string(metadata_path(&active_dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let pinned_version = match id {
        EnginePackageId::LunaHook => LUNA_PINNED_VERSION.to_string(),
        EnginePackageId::FridaNative => FRIDA_NATIVE_VERSION.to_string(),
        EnginePackageId::FridaWine => FRIDA_WINE_VERSION.to_string(),
        EnginePackageId::AgentScripts => "main".to_string(),
        EnginePackageId::OcrVocr6 => VOCR6_PINNED_VERSION.to_string(),
        EnginePackageId::OcrMeiki => MEIKI_PINNED_VERSION.to_string(),
        EnginePackageId::OcrPaddle => PADDLE_PINNED_VERSION.to_string(),
    };

    let file_count = if installed {
        meta.as_ref()
            .map(|m| m.files.len())
            .filter(|&c| c > 0)
            .unwrap_or_else(|| count_dir_files(&active_dir))
    } else {
        0
    };

    EnginePackageStatus {
        id,
        name: id.display_name().to_string(),
        license: id.license().to_string(),
        installed,
        source,
        bundled_available,
        version: if installed {
            Some(
                meta.as_ref()
                    .map(|m| m.version.clone())
                    .unwrap_or_else(|| pinned_version.clone()),
            )
        } else {
            None
        },
        pinned_version,
        install_dir: active_dir.to_string_lossy().into_owned(),
        has_rollback: rollback.is_dir(),
        file_count,
        installed_at_ms: meta.as_ref().map(|m| m.installed_at_ms),
    }
}

/// Locates `kyaru-hook-helper.exe` in user overrides, bundled resource dirs,
/// or beside the running binary.
pub fn locate_hook_helper(app_data_dir: &Path, resource_dirs: &[PathBuf]) -> Option<PathBuf> {
    let mut candidates = vec![
        texthook_root(app_data_dir)
            .join("helper")
            .join("kyaru-hook-helper.exe"),
    ];
    for res in resource_dirs {
        candidates.push(res.join("texthook").join("helper").join("kyaru-hook-helper.exe"));
        candidates.push(res.join("helper").join("kyaru-hook-helper.exe"));
        candidates.push(res.join("texthook").join("kyaru-hook-helper.exe"));
        candidates.push(res.join("kyaru-hook-helper.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("texthook").join("helper").join("kyaru-hook-helper.exe"));
            candidates.push(dir.join("kyaru-hook-helper.exe"));
            candidates.push(dir.join("texthook").join("kyaru-hook-helper.exe"));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub fn get_engines_overview(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    active_session: bool,
    allow_lan: bool,
) -> HookEnginesOverview {
    let mut packages = vec![
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::LunaHook),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::AgentScripts),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::FridaNative),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::FridaWine),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrVocr6),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrMeiki),
        inspect_package_status(app_data_dir, resource_dirs, EnginePackageId::OcrPaddle),
    ];
    if allow_lan {
        for pkg in &mut packages {
            pkg.install_dir.clear();
        }
    }
    let helper = locate_hook_helper(app_data_dir, resource_dirs);
    HookEnginesOverview {
        packages,
        helper_available: helper.is_some(),
        helper_path: if allow_lan {
            None
        } else {
            helper.map(|p| p.to_string_lossy().into_owned())
        },
        active_session_blocks_updates: active_session,
    }
}

fn map_fetch_error(label: &str, err: FetchError) -> DbError {
    match err {
        FetchError::Cancelled => DbError::Validation("Download cancelled".into()),
        other => DbError::Validation(format!("{label} download failed: {other}")),
    }
}

/// Decompresses an `.xz` archive directly from `in_path` on disk into `out_path`
/// on disk using OS file descriptors rather than Rust stdio pipes, making 64 KiB
/// pipe deadlocks impossible regardless of payload size.
pub async fn decompress_xz_file_to_file(
    in_path: &Path,
    out_path: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<String, DbError> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(DbError::Validation("Download cancelled".into()));
    }
    let stdin_file = std::fs::File::open(in_path)?;
    let stdout_file = std::fs::File::create(out_path)?;
    let mut child = crate::fs_utils::silent_tokio_command("xz")
        .args(["-d", "-c"])
        .stdin(std::process::Stdio::from(stdin_file))
        .stdout(std::process::Stdio::from(stdout_file))
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| {
            let _ = std::fs::remove_file(out_path);
            DbError::Validation(format!(
                "Failed to spawn `xz` to unpack Frida archive (install xz-utils): {e}"
            ))
        })?;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let _ = std::fs::remove_file(out_path);
            return Err(DbError::Validation("Download cancelled".into()));
        }
        match tokio::time::timeout(std::time::Duration::from_millis(100), child.wait()).await {
            Ok(Ok(status)) => {
                if !status.success() {
                    let _ = std::fs::remove_file(out_path);
                    return Err(DbError::Validation(format!(
                        "`xz -d` exited with status {status}"
                    )));
                }
                break;
            }
            Ok(Err(e)) => {
                let _ = std::fs::remove_file(out_path);
                return Err(DbError::Io(e));
            }
            Err(_) => continue,
        }
    }

    let out_path_buf = out_path.to_path_buf();
    tokio::task::spawn_blocking(move || sha256_file(&out_path_buf))
        .await
        .map_err(|e| DbError::Validation(format!("Hash worker failed: {e}")))?
}

struct TempFileCleanup(PathBuf);

impl Drop for TempFileCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Streams, verifies, and installs/updates an engine package in the background
/// without blocking Tokio IPC threads or deadlocking pipes.
pub async fn download_and_install_package<F>(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    active_session: bool,
    cancel: Option<Arc<AtomicBool>>,
    mut on_progress: F,
) -> Result<EnginePackageStatus, DbError>
where
    F: FnMut(EngineDownloadProgressEvent) + Send,
{
    if active_session {
        return Err(DbError::Conflict(
            "Stop the active text-hook session before installing or updating engines.".into(),
        ));
    }

    let root = texthook_root(app_data_dir);
    std::fs::create_dir_all(&root)?;
    let dl_tmp_path = root.join(format!(
        ".download.{}.{}.{}.tmp",
        id.as_str(),
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    let _dl_guard = TempFileCleanup(dl_tmp_path.clone());

    let app_dir_owned = app_data_dir.to_path_buf();
    let res_dirs_owned = resource_dirs.to_vec();

    match id {
        EnginePackageId::LunaHook => {
            remote_fetch::fetch_public_to_file_cancellable(
                LUNA_RELEASE_ZIP_URL,
                &dl_tmp_path,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: None,
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("LunaHook", e))?;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "extracting".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: Some("Verifying SHA-256 and unpacking LunaHook…".into()),
            });

            let zip_path = dl_tmp_path.clone();
            let cancel_chk = cancel.clone();
            let status = tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                if cancel_chk.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Err(DbError::Validation("Download cancelled".into()));
                }
                let file = std::fs::File::open(&zip_path)?;
                let extracted = extract_verified_zip_reader(file, LUNA_PINNED_ENTRIES)?;
                commit_staged_package(
                    &app_dir_owned,
                    &res_dirs_owned,
                    id,
                    LUNA_PINNED_VERSION,
                    &extracted,
                    false,
                )
            })
            .await
            .map_err(|e| DbError::Validation(format!("Unpack task failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: None,
            });
            Ok(status)
        }
        EnginePackageId::AgentScripts => {
            remote_fetch::fetch_public_to_file_cancellable(
                AGENT_SCRIPTS_ZIP_URL,
                &dl_tmp_path,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: None,
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("Agent scripts", e))?;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "extracting".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: Some("Extracting community Agent scripts…".into()),
            });

            let zip_path = dl_tmp_path.clone();
            let cancel_chk = cancel.clone();
            let status = tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                if cancel_chk.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Err(DbError::Validation("Download cancelled".into()));
                }
                let file = std::fs::File::open(&zip_path)?;
                let extracted = extract_agent_scripts_reader(file)?;
                commit_staged_package(&app_dir_owned, &res_dirs_owned, id, "main", &extracted, true)
            })
            .await
            .map_err(|e| DbError::Validation(format!("Unpack task failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: None,
            });
            Ok(status)
        }
        EnginePackageId::FridaNative | EnginePackageId::FridaWine => {
            let (version, url, out_name) = match id {
                EnginePackageId::FridaNative => {
                    if cfg!(windows) {
                        (
                            FRIDA_NATIVE_VERSION,
                            format!("https://github.com/frida/frida/releases/download/{FRIDA_NATIVE_VERSION}/frida-inject-{FRIDA_NATIVE_VERSION}-windows-x86_64.exe.xz"),
                            "frida-inject.exe",
                        )
                    } else {
                        (
                            FRIDA_NATIVE_VERSION,
                            format!("https://github.com/frida/frida/releases/download/{FRIDA_NATIVE_VERSION}/frida-inject-{FRIDA_NATIVE_VERSION}-linux-x86_64-musl.xz"),
                            "frida-inject",
                        )
                    }
                }
                EnginePackageId::FridaWine => (
                    FRIDA_WINE_VERSION,
                    format!("https://github.com/frida/frida/releases/download/{FRIDA_WINE_VERSION}/frida-inject-{FRIDA_WINE_VERSION}-windows-x86_64.exe.xz"),
                    "frida-inject.exe",
                ),
                _ => unreachable!(),
            };

            remote_fetch::fetch_public_to_file_cancellable(
                &url,
                &dl_tmp_path,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: None,
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("Frida", e))?;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "extracting".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: Some("Decompressing Frida runtime…".into()),
            });

            let raw_tmp_path = root.join(format!(
                ".unpacked.{}.{}.{}.tmp",
                id.as_str(),
                std::process::id(),
                chrono::Utc::now().timestamp_millis()
            ));
            let _raw_guard = TempFileCleanup(raw_tmp_path.clone());
            let hash = decompress_xz_file_to_file(&dl_tmp_path, &raw_tmp_path, cancel.as_deref()).await?;

            let out_name_owned = out_name.to_string();
            let raw_for_commit = raw_tmp_path.clone();
            let status = tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                let raw_bytes = std::fs::read(&raw_for_commit)?;
                let mut map = BTreeMap::new();
                map.insert(out_name_owned.clone(), (raw_bytes, hash));
                let st = commit_staged_package(&app_dir_owned, &res_dirs_owned, id, version, &map, false)?;
                #[cfg(unix)]
                if id == EnginePackageId::FridaNative {
                    use std::os::unix::fs::PermissionsExt;
                    let bin_path = package_dir(&app_dir_owned, id).join(&out_name_owned);
                    if let Ok(meta) = std::fs::metadata(&bin_path) {
                        let mut perms = meta.permissions();
                        perms.set_mode(0o755);
                        let _ = std::fs::set_permissions(&bin_path, perms);
                    }
                }
                Ok(st)
            })
            .await
            .map_err(|e| DbError::Validation(format!("Install worker failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: 0,
                total_bytes: None,
                message: None,
            });
            Ok(status)
        }
        EnginePackageId::OcrVocr6 => {
            let dl = remote_fetch::fetch_public_to_file_cancellable(
                VOCR6_MODEL_URL,
                &dl_tmp_path,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: None,
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("VOCR6 model", e))?;

            let model_tmp = dl_tmp_path.clone();
            let status = tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                let bytes = std::fs::read(&model_tmp)?;
                let mut map = BTreeMap::new();
                map.insert("vocr6-L-fast.onnx".to_string(), (bytes, dl.sha256));
                commit_staged_package(
                    &app_dir_owned,
                    &res_dirs_owned,
                    id,
                    VOCR6_PINNED_VERSION,
                    &map,
                    false,
                )
            })
            .await
            .map_err(|e| DbError::Validation(format!("Install worker failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: dl.size_bytes,
                total_bytes: Some(dl.size_bytes),
                message: None,
            });
            Ok(status)
        }
        EnginePackageId::OcrMeiki => {
            let dl = remote_fetch::fetch_public_to_file_cancellable(
                MEIKI_DET_URL,
                &dl_tmp_path,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: None,
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("MeikiOCR detector", e))?;

            if dl.sha256 != MEIKI_DET_SHA256 {
                return Err(DbError::Validation(format!(
                    "SHA-256 mismatch for MeikiOCR detector: expected {MEIKI_DET_SHA256}, got {}",
                    dl.sha256
                )));
            }

            let model_tmp = dl_tmp_path.clone();
            let status = tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                let bytes = std::fs::read(&model_tmp)?;
                let mut map = BTreeMap::new();
                map.insert(
                    "meiki.text.detect.v0.1.320x192.onnx".to_string(),
                    (bytes, dl.sha256),
                );
                commit_staged_package(
                    &app_dir_owned,
                    &res_dirs_owned,
                    id,
                    MEIKI_PINNED_VERSION,
                    &map,
                    false,
                )
            })
            .await
            .map_err(|e| DbError::Validation(format!("Install worker failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: dl.size_bytes,
                total_bytes: Some(dl.size_bytes),
                message: None,
            });
            Ok(status)
        }
        EnginePackageId::OcrPaddle => {
            let det_tmp = dl_tmp_path.with_extension("det.tmp");
            let rec_tmp = dl_tmp_path.with_extension("rec.tmp");
            let dict_tmp = dl_tmp_path.with_extension("dict.tmp");
            let dl_det = remote_fetch::fetch_public_to_file_cancellable(
                PADDLE_DET_URL,
                &det_tmp,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: done,
                        total_bytes: total,
                        message: Some("Downloading PaddleOCR detector…".into()),
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("PaddleOCR detector", e))?;

            let dl_rec = remote_fetch::fetch_public_to_file_cancellable(
                PADDLE_REC_URL,
                &rec_tmp,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |done, total| {
                    on_progress(EngineDownloadProgressEvent {
                        package_id: id,
                        phase: "downloading".into(),
                        downloaded_bytes: dl_det.size_bytes.saturating_add(done),
                        total_bytes: total.map(|t| dl_det.size_bytes.saturating_add(t)),
                        message: Some("Downloading PaddleOCR Japanese recognizer…".into()),
                    });
                },
            )
            .await
            .map_err(|e| map_fetch_error("PaddleOCR recognizer", e))?;

            let dl_dict = remote_fetch::fetch_public_to_file_cancellable(
                PADDLE_DICT_URL,
                &dict_tmp,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
                cancel.as_deref(),
                |_, _| {},
            )
            .await
            .map_err(|e| map_fetch_error("PaddleOCR dictionary", e))?;

            let total_size = dl_det
                .size_bytes
                .saturating_add(dl_rec.size_bytes)
                .saturating_add(dl_dict.size_bytes);
            let status =
                tokio::task::spawn_blocking(move || -> Result<EnginePackageStatus, DbError> {
                    let det_bytes = std::fs::read(&det_tmp)?;
                    let rec_bytes = std::fs::read(&rec_tmp)?;
                    let dict_bytes = std::fs::read(&dict_tmp)?;
                    let _ = std::fs::remove_file(&det_tmp);
                    let _ = std::fs::remove_file(&rec_tmp);
                    let _ = std::fs::remove_file(&dict_tmp);
                    let mut map = BTreeMap::new();
                    map.insert("det.onnx".to_string(), (det_bytes, dl_det.sha256));
                    map.insert("rec.onnx".to_string(), (rec_bytes, dl_rec.sha256));
                    map.insert("dict.txt".to_string(), (dict_bytes, dl_dict.sha256));
                    commit_staged_package(
                        &app_dir_owned,
                        &res_dirs_owned,
                        id,
                        PADDLE_PINNED_VERSION,
                        &map,
                        false,
                    )
                })
                .await
                .map_err(|e| DbError::Validation(format!("Install worker failed: {e}")))??;

            on_progress(EngineDownloadProgressEvent {
                package_id: id,
                phase: "completed".into(),
                downloaded_bytes: total_size,
                total_bytes: Some(total_size),
                message: None,
            });
            Ok(status)
        }
    }
}

/// Removes a user override or on-demand installation in `<app_data_dir>/texthook/<id>`.
/// When a built-in bundle copy exists in `resource_dirs`, the package automatically
/// reverts to `PackageInstallSource::Builtin`.
pub fn uninstall_package(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    id: EnginePackageId,
    active_session: bool,
) -> Result<EnginePackageStatus, DbError> {
    if active_session {
        return Err(DbError::Conflict(
            "Stop the active text-hook session before uninstalling or resetting engines.".into(),
        ));
    }
    let dir = package_dir(app_data_dir, id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    let rollback = package_rollback_dir(app_data_dir, id);
    if rollback.exists() {
        let _ = std::fs::remove_dir_all(&rollback);
    }
    Ok(inspect_package_status(app_data_dir, resource_dirs, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zip.start_file(*name, opts).unwrap();
                zip.write_all(data).unwrap();
            }
            zip.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn rejects_sha256_mismatch_and_zip_traversal() {
        let zip_bytes = make_zip(&[("sub/a.dll", b"hello")]);
        let bad_spec = [PinnedZipEntry {
            zip_entry: "sub/a.dll",
            dest_rel: "a.dll",
            sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        }];
        let err = extract_verified_zip_entries(&zip_bytes, &bad_spec).unwrap_err();
        assert!(err.to_string().contains("SHA-256 mismatch"));

        assert!(validate_safe_rel_path("../evil.dll").is_err());
        assert!(validate_safe_rel_path("/etc/passwd").is_err());
        assert!(validate_safe_rel_path("ok/nested.js").is_ok());
    }

    #[test]
    fn preserves_user_edited_and_custom_scripts_across_updates() {
        let dir = tempfile::tempdir().expect("tempdir");

        let v1_zip = make_zip(&[
            ("scripts-main/PC_Steam_GameA.js", b"// upstream v1 A"),
            ("scripts-main/PC_Steam_GameB.js", b"// upstream v1 B"),
        ]);
        let v1_files = extract_agent_scripts_zip(&v1_zip).unwrap();
        let st1 = commit_staged_package(
            dir.path(),
            &[],
            EnginePackageId::AgentScripts,
            "v1",
            &v1_files,
            true,
        )
        .unwrap();
        assert!(st1.installed);
        assert_eq!(st1.source, PackageInstallSource::UserOverride);

        let pkg = package_dir(dir.path(), EnginePackageId::AgentScripts);
        std::fs::write(pkg.join("PC_Steam_GameA.js"), b"// user custom patch").unwrap();
        std::fs::write(pkg.join("CustomGame.js"), b"// my private hook").unwrap();

        let v2_zip = make_zip(&[
            ("scripts-main/PC_Steam_GameA.js", b"// upstream v2 A"),
            ("scripts-main/PC_Steam_GameB.js", b"// upstream v2 B"),
        ]);
        let v2_files = extract_agent_scripts_zip(&v2_zip).unwrap();
        let st2 = commit_staged_package(
            dir.path(),
            &[],
            EnginePackageId::AgentScripts,
            "v2",
            &v2_files,
            true,
        )
        .unwrap();
        assert!(st2.has_rollback);

        assert_eq!(
            std::fs::read_to_string(pkg.join("PC_Steam_GameA.js")).unwrap(),
            "// user custom patch"
        );
        assert_eq!(
            std::fs::read_to_string(pkg.join("CustomGame.js")).unwrap(),
            "// my private hook"
        );
        assert_eq!(
            std::fs::read_to_string(pkg.join("PC_Steam_GameB.js")).unwrap(),
            "// upstream v2 B"
        );
    }

    #[test]
    fn layers_builtin_resources_with_user_override_and_resets_to_builtin() {
        let app_data = tempfile::tempdir().expect("app_data");
        let bundle_res = tempfile::tempdir().expect("bundle_res");

        // Populate read-only bundled LunaHook + AgentScripts + helper
        let builtin_luna = bundle_res.path().join("texthook").join("luna_hook");
        std::fs::create_dir_all(&builtin_luna).unwrap();
        std::fs::write(builtin_luna.join("LunaHost64.dll"), b"host64").unwrap();
        std::fs::write(builtin_luna.join("LunaHook64.dll"), b"hook64").unwrap();
        std::fs::write(builtin_luna.join("LunaHook32.dll"), b"hook32").unwrap();

        let builtin_scripts = bundle_res.path().join("texthook").join("agent_scripts");
        std::fs::create_dir_all(&builtin_scripts).unwrap();
        std::fs::write(builtin_scripts.join("PC_Steam_Builtin.js"), b"// builtin").unwrap();

        let builtin_helper = bundle_res.path().join("texthook").join("helper");
        std::fs::create_dir_all(&builtin_helper).unwrap();
        std::fs::write(builtin_helper.join("kyaru-hook-helper.exe"), b"MZ").unwrap();

        let res_dirs = vec![bundle_res.path().to_path_buf()];

        // Fresh launch immediately detects Built-in packages and helper with zero downloads
        let overview = get_engines_overview(app_data.path(), &res_dirs, false, false);
        assert!(overview.helper_available);
        let luna_st = overview
            .packages
            .iter()
            .find(|p| p.id == EnginePackageId::LunaHook)
            .unwrap();
        assert!(luna_st.installed);
        assert_eq!(luna_st.source, PackageInstallSource::Builtin);
        assert!(luna_st.bundled_available);

        // User installs an updated AgentScripts override into app_data
        let override_zip = make_zip(&[("scripts-main/PC_Steam_NewGame.js", b"// override")]);
        let override_files = extract_agent_scripts_zip(&override_zip).unwrap();
        let overridden = commit_staged_package(
            app_data.path(),
            &res_dirs,
            EnginePackageId::AgentScripts,
            "2026.12",
            &override_files,
            true,
        )
        .unwrap();
        assert_eq!(overridden.source, PackageInstallSource::UserOverride);
        assert!(overridden.bundled_available);
        assert_eq!(overridden.version.as_deref(), Some("2026.12"));

        // Resetting/uninstalling the override cleanly falls back to Built-in
        let reset =
            uninstall_package(app_data.path(), &res_dirs, EnginePackageId::AgentScripts, false)
                .unwrap();
        assert!(reset.installed);
        assert_eq!(reset.source, PackageInstallSource::Builtin);
        assert_eq!(reset.file_count, 1);
    }

    #[tokio::test]
    async fn decompress_xz_file_to_file_streams_large_payload_without_pipe_deadlock() {
        let dir = tempfile::tempdir().expect("tempdir");
        // 512 KiB payload (8x larger than the 64 KiB Linux pipe buffer that previously deadlocked)
        let mut raw = Vec::with_capacity(512 * 1024);
        for i in 0..(512 * 1024) {
            raw.push(((i * 31 + 7) & 0xFF) as u8);
        }
        let expected_hash = sha256_hex(&raw);

        let raw_in = dir.path().join("payload.bin");
        let xz_path = dir.path().join("payload.bin.xz");
        let out_path = dir.path().join("unpacked.bin");
        std::fs::write(&raw_in, &raw).unwrap();

        let status = std::process::Command::new("xz")
            .args(["-z", "-k", "-f"])
            .arg(&raw_in)
            .status()
            .expect("spawn xz -z");
        assert!(status.success());

        let actual_hash = decompress_xz_file_to_file(&xz_path, &out_path, None)
            .await
            .expect("decompress without deadlock");
        assert_eq!(actual_hash, expected_hash);
        assert_eq!(std::fs::read(&out_path).unwrap().len(), raw.len());

        // Pre-cancelled flag aborts cleanly
        let cancelled = AtomicBool::new(true);
        let err = decompress_xz_file_to_file(&xz_path, &dir.path().join("aborted.bin"), Some(&cancelled))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("cancelled"));
    }
}
