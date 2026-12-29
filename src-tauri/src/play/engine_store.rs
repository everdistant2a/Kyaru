//! On-demand, SHA-256-verified text-hook engine and Agent script store.
//!
//! Keeps Kyaru's repository and installers 100% MIT-clean by downloading
//! optional third-party runtimes on user request:
//! - **LunaHook** (`HIllya51/LunaTranslator` release ZIP: `LunaHost64.dll`,
//!   `LunaHook64.dll`, `LunaHook32.dll`, VC++ runtimes)
//! - **Frida Runtime** (`frida/frida` `frida-inject` + Wine `frida-server`)
//! - **Agent Scripts** (`0xDC00/scripts`, MIT-licensed) with per-file SHA-256
//!   tracking so user edits and custom `.js` scripts survive upstream updates.

use std::collections::{BTreeMap, HashSet};
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::db::error::DbError;
use crate::fs_utils::rename_with_retry;
use crate::remote_fetch;

pub const LUNA_PINNED_VERSION: &str = "12.1.4.9";
pub const LUNA_RELEASE_ZIP_URL: &str =
    "https://github.com/HIllya51/LunaTranslator/releases/download/v12.1.4.9/LunaTranslator_x64.zip";

pub const AGENT_SCRIPTS_REPO: &str = "0xDC00/scripts";
pub const AGENT_SCRIPTS_ZIP_URL: &str =
    "https://github.com/0xDC00/scripts/archive/refs/heads/main.zip";

pub const FRIDA_NATIVE_VERSION: &str = "17.27.4";
pub const FRIDA_WINE_VERSION: &str = "16.7.19";

pub const VOCR6_MODEL_URL: &str =
    "https://huggingface.co/bee-san/vita-vn-ocr/resolve/main/vocr6-L-fast.onnx";
pub const VOCR6_PINNED_VERSION: &str = "6.0-L";
pub const MEIKI_DET_URL: &str =
    "https://huggingface.co/rtr46/meiki.text.detect.v0/resolve/a9cffa4f60cbf72ddb87edf19c6f98a01cd042e6/meiki.text.detect.v0.1.320x192.onnx";
pub const MEIKI_DET_SHA256: &str =
    "8cdc5daa5c13a5f93adb40ee2e53ad1a3d2f7e372584c5c665b038adeb74ae6d";
pub const MEIKI_PINNED_VERSION: &str = "0.1";

const MAX_ENGINE_DOWNLOAD_BYTES: usize = 160 * 1024 * 1024;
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
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::LunaHook => "LunaHook",
            Self::FridaNative => "Frida (Native Agent Runtime)",
            Self::FridaWine => "Frida (Wine/Proton Agent Runtime)",
            Self::AgentScripts => "Agent Scripts (0xDC00/scripts)",
            Self::OcrVocr6 => "VOCR6 (Visual Novel Local OCR)",
            Self::OcrMeiki => "MeikiOCR (Japanese Box Detector)",
        }
    }

    pub fn license(self) -> &'static str {
        match self {
            Self::LunaHook => "GPL-3.0",
            Self::FridaNative | Self::FridaWine => "wxWindows Library Licence 3.1",
            Self::AgentScripts | Self::OcrVocr6 | Self::OcrMeiki => "MIT",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnginePackageStatus {
    pub id: EnginePackageId,
    pub name: String,
    pub license: String,
    pub installed: bool,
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

/// Pinned LunaHook files extracted directly from upstream `LunaTranslator_x64.zip`.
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
        zip_entry: "LunaTranslator_x64/files/runtime3.13-64/msvcp140.dll",
        dest_rel: "msvcp140.dll",
        sha256: "59d325227321d52b9a523ea401ce6787a5d59f78229a0ff3a6f124e5d3445685",
    },
    PinnedZipEntry {
        zip_entry: "LunaTranslator_x64/files/runtime3.13-64/vcruntime140.dll",
        dest_rel: "vcruntime140.dll",
        sha256: "eb1ee979bf02324712346e5bdbfc59c785388bc50d18cc2688aae4b0734915a0",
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

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<String, DbError> {
    let bytes = std::fs::read(path)?;
    Ok(sha256_hex(&bytes))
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

/// Extracts specific pinned entries from a ZIP buffer, verifying each file's
/// exact SHA-256 hash before returning the map of `dest_rel -> bytes`.
pub fn extract_verified_zip_entries(
    zip_bytes: &[u8],
    entries: &[PinnedZipEntry],
) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    let cursor = Cursor::new(zip_bytes);
    let mut archive = ZipArchive::new(cursor)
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

/// Extracts all `.js`/`.mjs`/`.cjs`/`.json`/`LICENSE*` files from an upstream
/// `0xDC00/scripts` GitHub archive ZIP, stripping the top-level repo directory
/// prefix (`scripts-main/`) and rejecting any path traversal.
pub fn extract_agent_scripts_zip(zip_bytes: &[u8]) -> Result<BTreeMap<String, (Vec<u8>, String)>, DbError> {
    let cursor = Cursor::new(zip_bytes);
    let mut archive = ZipArchive::new(cursor)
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
        // Strip top-level folder (`scripts-main/...`) if present.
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

/// Atomically installs `files` into `package_dir(app_data_dir, id)`, preserving
/// any user-edited files (files whose current hash differs from the previous
/// upstream manifest) when `preserve_user_edits` is true, and keeping the
/// previous installation in `<id>.prev` for rollback.
pub fn commit_staged_package(
    app_data_dir: &Path,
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

    // Preserve user-modified or user-added scripts on upstream script updates.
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
                // User created or modified this file — keep their version!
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

    // Swap: move previous install to rollback_dir, then stage_dir -> target_dir.
    if target_dir.exists() {
        if rollback_dir.exists() {
            let _ = std::fs::remove_dir_all(&rollback_dir);
        }
        rename_with_retry(&target_dir, &rollback_dir)?;
    }
    if let Err(err) = rename_with_retry(&stage_dir, &target_dir) {
        // Attempt rollback on rename failure.
        if rollback_dir.exists() && !target_dir.exists() {
            let _ = rename_with_retry(&rollback_dir, &target_dir);
        }
        let _ = std::fs::remove_dir_all(&stage_dir);
        return Err(err.into());
    }

    Ok(inspect_package_status(app_data_dir, id))
}

pub fn inspect_package_status(app_data_dir: &Path, id: EnginePackageId) -> EnginePackageStatus {
    let dir = package_dir(app_data_dir, id);
    let rollback = package_rollback_dir(app_data_dir, id);
    let meta: Option<InstalledMetadata> = std::fs::read_to_string(metadata_path(&dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let installed = match id {
        EnginePackageId::LunaHook => {
            dir.join("LunaHost64.dll").is_file()
                && dir.join("LunaHook64.dll").is_file()
                && dir.join("LunaHook32.dll").is_file()
        }
        EnginePackageId::AgentScripts => meta.as_ref().is_some_and(|m| !m.files.is_empty()),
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
    };

    let pinned_version = match id {
        EnginePackageId::LunaHook => LUNA_PINNED_VERSION.to_string(),
        EnginePackageId::FridaNative => FRIDA_NATIVE_VERSION.to_string(),
        EnginePackageId::FridaWine => FRIDA_WINE_VERSION.to_string(),
        EnginePackageId::AgentScripts => "main".to_string(),
        EnginePackageId::OcrVocr6 => VOCR6_PINNED_VERSION.to_string(),
        EnginePackageId::OcrMeiki => MEIKI_PINNED_VERSION.to_string(),
    };

    EnginePackageStatus {
        id,
        name: id.display_name().to_string(),
        license: id.license().to_string(),
        installed,
        version: if installed {
            meta.as_ref().map(|m| m.version.clone())
        } else {
            None
        },
        pinned_version,
        install_dir: dir.to_string_lossy().into_owned(),
        has_rollback: rollback.is_dir(),
        file_count: meta.as_ref().map_or(0, |m| m.files.len()),
        installed_at_ms: meta.as_ref().map(|m| m.installed_at_ms),
    }
}

/// Locates `kyaru-hook-helper.exe` beside the running binary, in resource dirs,
/// or in `<app_data_dir>/texthook/helper/`.
pub fn locate_hook_helper(app_data_dir: &Path, resource_dirs: &[PathBuf]) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("kyaru-hook-helper.exe"));
            candidates.push(dir.join("texthook").join("kyaru-hook-helper.exe"));
        }
    }
    for res in resource_dirs {
        candidates.push(res.join("kyaru-hook-helper.exe"));
        candidates.push(res.join("texthook").join("kyaru-hook-helper.exe"));
    }
    candidates.push(texthook_root(app_data_dir).join("helper").join("kyaru-hook-helper.exe"));
    candidates.into_iter().find(|p| p.is_file())
}

pub fn get_engines_overview(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    active_session: bool,
    allow_lan: bool,
) -> HookEnginesOverview {
    let mut packages = vec![
        inspect_package_status(app_data_dir, EnginePackageId::LunaHook),
        inspect_package_status(app_data_dir, EnginePackageId::AgentScripts),
        inspect_package_status(app_data_dir, EnginePackageId::FridaNative),
        inspect_package_status(app_data_dir, EnginePackageId::FridaWine),
        inspect_package_status(app_data_dir, EnginePackageId::OcrVocr6),
        inspect_package_status(app_data_dir, EnginePackageId::OcrMeiki),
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

/// Downloads and installs a hook engine package on demand via `remote_fetch`.
pub async fn download_and_install_package(
    app_data_dir: &Path,
    id: EnginePackageId,
    active_session: bool,
) -> Result<EnginePackageStatus, DbError> {
    if active_session {
        return Err(DbError::Conflict(
            "Stop the active text-hook session before installing or updating engines.".into(),
        ));
    }

    match id {
        EnginePackageId::LunaHook => {
            let bytes = remote_fetch::fetch_public_bytes(
                LUNA_RELEASE_ZIP_URL,
                remote_fetch::FetchMethod::Get,
                None,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
            )
            .await
            .map_err(|e| DbError::Validation(format!("LunaHook download failed: {e}")))?;
            let extracted = extract_verified_zip_entries(&bytes, LUNA_PINNED_ENTRIES)?;
            commit_staged_package(app_data_dir, id, LUNA_PINNED_VERSION, &extracted, false)
        }
        EnginePackageId::AgentScripts => {
            let bytes = remote_fetch::fetch_public_bytes(
                AGENT_SCRIPTS_ZIP_URL,
                remote_fetch::FetchMethod::Get,
                None,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
            )
            .await
            .map_err(|e| DbError::Validation(format!("Agent scripts download failed: {e}")))?;
            let extracted = extract_agent_scripts_zip(&bytes)?;
            commit_staged_package(app_data_dir, id, "main", &extracted, true)
        }
        EnginePackageId::FridaNative | EnginePackageId::FridaWine => {
            // Official Frida releases ship `.xz` binaries; download via remote_fetch
            // and decompress using the system `xz` tool or fail with a clear hint.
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
                            format!("https://github.com/frida/frida/releases/download/{FRIDA_NATIVE_VERSION}/frida-inject-{FRIDA_NATIVE_VERSION}-linux-x86_64.xz"),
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
            let xz_bytes = remote_fetch::fetch_public_bytes(
                &url,
                remote_fetch::FetchMethod::Get,
                None,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
            )
            .await
            .map_err(|e| DbError::Validation(format!("Frida download failed: {e}")))?;
            let raw_bin = decompress_xz_bytes(&xz_bytes).await?;
            let hash = sha256_hex(&raw_bin);
            let mut map = BTreeMap::new();
            map.insert(out_name.to_string(), (raw_bin, hash));
            let status = commit_staged_package(app_data_dir, id, version, &map, false)?;
            #[cfg(unix)]
            if id == EnginePackageId::FridaNative {
                use std::os::unix::fs::PermissionsExt;
                let bin_path = package_dir(app_data_dir, id).join(out_name);
                if let Ok(meta) = std::fs::metadata(&bin_path) {
                    let mut perms = meta.permissions();
                    perms.set_mode(0o755);
                    let _ = std::fs::set_permissions(&bin_path, perms);
                }
            }
            Ok(status)
        }
        EnginePackageId::OcrVocr6 => {
            let bytes = remote_fetch::fetch_public_bytes(
                VOCR6_MODEL_URL,
                remote_fetch::FetchMethod::Get,
                None,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
            )
            .await
            .map_err(|e| DbError::Validation(format!("VOCR6 model download failed: {e}")))?;
            let hash = sha256_hex(&bytes);
            let mut map = BTreeMap::new();
            map.insert("vocr6-L-fast.onnx".to_string(), (bytes, hash));
            commit_staged_package(app_data_dir, id, VOCR6_PINNED_VERSION, &map, false)
        }
        EnginePackageId::OcrMeiki => {
            let bytes = remote_fetch::fetch_public_bytes(
                MEIKI_DET_URL,
                remote_fetch::FetchMethod::Get,
                None,
                None,
                MAX_ENGINE_DOWNLOAD_BYTES,
            )
            .await
            .map_err(|e| DbError::Validation(format!("MeikiOCR detector download failed: {e}")))?;
            let hash = sha256_hex(&bytes);
            if hash != MEIKI_DET_SHA256 {
                return Err(DbError::Validation(format!(
                    "SHA-256 mismatch for MeikiOCR detector: expected {MEIKI_DET_SHA256}, got {hash}"
                )));
            }
            let mut map = BTreeMap::new();
            map.insert(
                "meiki.text.detect.v0.1.320x192.onnx".to_string(),
                (bytes, hash),
            );
            commit_staged_package(app_data_dir, id, MEIKI_PINNED_VERSION, &map, false)
        }
    }
}

async fn decompress_xz_bytes(xz_bytes: &[u8]) -> Result<Vec<u8>, DbError> {
    use tokio::io::AsyncWriteExt;
    let mut child = crate::fs_utils::silent_tokio_command("xz")
        .args(["-d", "-c"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| {
            DbError::Validation(format!(
                "Failed to spawn `xz` to unpack Frida archive (install xz-utils): {e}"
            ))
        })?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(xz_bytes).await?;
    }
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        return Err(DbError::Validation(format!(
            "`xz -d` failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(output.stdout)
}

pub fn uninstall_package(
    app_data_dir: &Path,
    id: EnginePackageId,
    active_session: bool,
) -> Result<EnginePackageStatus, DbError> {
    if active_session {
        return Err(DbError::Conflict(
            "Stop the active text-hook session before uninstalling engines.".into(),
        ));
    }
    let dir = package_dir(app_data_dir, id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    Ok(inspect_package_status(app_data_dir, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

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

        // Initial upstream install
        let v1_zip = make_zip(&[
            ("scripts-main/PC_Steam_GameA.js", b"// upstream v1 A"),
            ("scripts-main/PC_Steam_GameB.js", b"// upstream v1 B"),
        ]);
        let v1_files = extract_agent_scripts_zip(&v1_zip).unwrap();
        let st1 = commit_staged_package(
            dir.path(),
            EnginePackageId::AgentScripts,
            "v1",
            &v1_files,
            true,
        )
        .unwrap();
        assert!(st1.installed);

        // User edits GameA and adds CustomGame.js
        let pkg = package_dir(dir.path(), EnginePackageId::AgentScripts);
        std::fs::write(pkg.join("PC_Steam_GameA.js"), b"// user custom patch").unwrap();
        std::fs::write(pkg.join("CustomGame.js"), b"// my private hook").unwrap();

        // Upstream v2 updates both GameA and GameB
        let v2_zip = make_zip(&[
            ("scripts-main/PC_Steam_GameA.js", b"// upstream v2 A"),
            ("scripts-main/PC_Steam_GameB.js", b"// upstream v2 B"),
        ]);
        let v2_files = extract_agent_scripts_zip(&v2_zip).unwrap();
        let st2 = commit_staged_package(
            dir.path(),
            EnginePackageId::AgentScripts,
            "v2",
            &v2_files,
            true,
        )
        .unwrap();
        assert!(st2.has_rollback);

        // User-edited GameA and custom script are preserved; untouched GameB updated to v2.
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
}
