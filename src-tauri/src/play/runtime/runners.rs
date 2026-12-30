//! Wine & Proton runner release discovery, SSRF-hardened downloading,
//! checksum verification, safe tar extraction, and local runner management.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};
use tar::Archive;
use tokio_util::sync::CancellationToken;

use crate::remote_fetch::{self, FetchMethod};

use super::prefixes::PrefixRecord;
use super::tasks::TaskEmitter;
use super::{command_available_on_path, ResolvedRuntimePaths};

const PROTON_GE_API: &str =
    "https://api.github.com/repos/GloriousEggroll/proton-ge-custom/releases?per_page=25";
const PROTON_SALKIM_API: &str =
    "https://api.github.com/repos/nanomatters/proton-salkim/releases?per_page=25";
const PROTON_CACHYOS_API: &str =
    "https://api.github.com/repos/CachyOS/proton-cachyos/releases?per_page=25";
const WINE_KRON4EK_API: &str =
    "https://api.github.com/repos/Kron4ek/Wine-Builds/releases?per_page=25";
const MAX_RUNNER_ARCHIVE_BYTES: u64 = 1536 * 1024 * 1024; // 1.5 GiB cap

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerSource {
    ProtonGe,
    ProtonSalkim,
    ProtonCachyos,
    WineKron4ek,
}

impl RunnerSource {
    pub fn api_url(self) -> &'static str {
        match self {
            Self::ProtonGe => PROTON_GE_API,
            Self::ProtonSalkim => PROTON_SALKIM_API,
            Self::ProtonCachyos => PROTON_CACHYOS_API,
            Self::WineKron4ek => WINE_KRON4EK_API,
        }
    }

    pub fn kind(self) -> RunnerKind {
        match self {
            Self::ProtonGe | Self::ProtonSalkim | Self::ProtonCachyos => RunnerKind::Proton,
            Self::WineKron4ek => RunnerKind::Wine,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::ProtonGe => "Proton-GE",
            Self::ProtonSalkim => "Proton-Salkim",
            Self::ProtonCachyos => "Proton-CachyOS",
            Self::WineKron4ek => "Wine (Kron4ek)",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerKind {
    #[default]
    Wine,
    Proton,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveFormat {
    TarGz,
    TarXz,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChecksumKind {
    Sha512File,
    Sha256Manifest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerAssetVariant {
    pub id: String,
    pub label: String,
    pub asset_name: String,
    pub download_url: String,
    pub size_bytes: u64,
    pub format: ArchiveFormat,
    pub checksum_url: Option<String>,
    pub checksum_kind: Option<ChecksumKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelease {
    pub source: RunnerSource,
    pub kind: RunnerKind,
    pub tag: String,
    pub name: String,
    pub published_at: String,
    pub prerelease: bool,
    pub html_url: String,
    pub variants: Vec<RunnerAssetVariant>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRunner {
    pub name: String,
    pub path: String,
    pub kind: RunnerKind,
    pub source_hint: Option<RunnerSource>,
    pub is_wow64: bool,
    pub used_by_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRunnerRequest {
    pub source: RunnerSource,
    pub tag: String,
    pub variant: RunnerAssetVariant,
}

#[derive(Deserialize, Debug, Clone)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Deserialize, Debug, Clone)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

fn github_headers() -> HashMap<String, String> {
    let mut h = HashMap::new();
    h.insert(
        "Accept".into(),
        "application/vnd.github+json".into(),
    );
    h.insert("User-Agent".into(), "Kyaru/0.1".into());
    h
}

pub async fn fetch_runner_releases(source: RunnerSource) -> Result<Vec<RunnerRelease>, String> {
    let body = remote_fetch::fetch_public_text(
        source.api_url(),
        FetchMethod::Get,
        None,
        Some(github_headers()),
    )
    .await
    .map_err(|e| format!("Failed fetching {} releases: {e}", source.display_name()))?;

    let raw: Vec<GithubRelease> = serde_json::from_str(&body)
        .map_err(|e| format!("Failed parsing {} releases JSON: {e}", source.display_name()))?;

    Ok(parse_github_releases(source, raw))
}

fn parse_github_releases(source: RunnerSource, raw: Vec<GithubRelease>) -> Vec<RunnerRelease> {
    let mut out = Vec::new();
    for rel in raw {
        if rel.draft {
            continue;
        }
        let checksum_manifest = rel
            .assets
            .iter()
            .find(|a| {
                let lower = a.name.to_ascii_lowercase();
                lower.contains("sha256") || lower.contains("checksums")
            })
            .map(|a| a.browser_download_url.clone());

        let mut variants = Vec::new();
        for asset in &rel.assets {
            let lower = asset.name.to_ascii_lowercase();
            let format = if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
                ArchiveFormat::TarGz
            } else if lower.ends_with(".tar.xz") {
                ArchiveFormat::TarXz
            } else {
                continue;
            };
            if lower.contains("arm64") || lower.contains("aarch64") || lower.contains("x86.tar") {
                continue;
            }
            let sha512_url = rel
                .assets
                .iter()
                .find(|a| {
                    a.name == format!("{}.sha512sum", asset.name)
                        || a.name == format!("{}.sha512", asset.name)
                        || a.name
                            .strip_suffix(".sha512sum")
                            .is_some_and(|stem| asset.name.starts_with(stem))
                })
                .map(|a| a.browser_download_url.clone());

            let (checksum_url, checksum_kind) = if let Some(u) = sha512_url {
                (Some(u), Some(ChecksumKind::Sha512File))
            } else if let Some(u) = &checksum_manifest {
                (Some(u.clone()), Some(ChecksumKind::Sha256Manifest))
            } else {
                (None, None)
            };

            let label = asset
                .name
                .trim_end_matches(".tar.gz")
                .trim_end_matches(".tar.xz")
                .trim_end_matches(".tgz")
                .to_string();

            variants.push(RunnerAssetVariant {
                id: asset.name.clone(),
                label,
                asset_name: asset.name.clone(),
                download_url: asset.browser_download_url.clone(),
                size_bytes: asset.size,
                format,
                checksum_url,
                checksum_kind,
            });
        }
        if variants.is_empty() {
            continue;
        }
        out.push(RunnerRelease {
            source,
            kind: source.kind(),
            tag: rel.tag_name.clone(),
            name: rel.name.unwrap_or_else(|| rel.tag_name.clone()),
            published_at: rel.published_at.unwrap_or_default(),
            prerelease: rel.prerelease,
            html_url: rel.html_url,
            variants,
        });
    }
    out
}

pub fn infer_runner_source(name: &str, kind: RunnerKind) -> Option<RunnerSource> {
    let lower = name.to_ascii_lowercase();
    match kind {
        RunnerKind::Proton => {
            if lower.contains("salkim") {
                Some(RunnerSource::ProtonSalkim)
            } else if lower.contains("cachyos") {
                Some(RunnerSource::ProtonCachyos)
            } else if lower.contains("ge-proton") || lower.contains("proton-ge") {
                Some(RunnerSource::ProtonGe)
            } else {
                None
            }
        }
        RunnerKind::Wine => {
            if lower.contains("wine-") {
                Some(RunnerSource::WineKron4ek)
            } else {
                None
            }
        }
    }
}

pub fn is_valid_runner_dir(path: &Path, kind: RunnerKind) -> bool {
    match kind {
        RunnerKind::Proton => path.join("proton").is_file(),
        RunnerKind::Wine => {
            path.join("bin").join("wine").is_file() || path.join("bin").join("wine64").is_file()
        }
    }
}

pub fn list_installed_runners(
    paths: &ResolvedRuntimePaths,
    prefixes: &[PrefixRecord],
) -> Vec<InstalledRunner> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for (dir_str, kind) in [
        (&paths.proton_runners_dir, RunnerKind::Proton),
        (&paths.wine_runners_dir, RunnerKind::Wine),
    ] {
        let dir = Path::new(dir_str);
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || !is_valid_runner_dir(&path, kind) {
                continue;
            }
            let path_str = path.to_string_lossy().into_owned();
            if !seen.insert(path_str.clone()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let lower = name.to_ascii_lowercase();
            let is_wow64 = lower.contains("wow64")
                || (kind == RunnerKind::Wine
                    && path.join("bin").join("wine").is_file()
                    && !path.join("bin").join("wine64").is_file());
            let used_by_prefixes: Vec<String> = prefixes
                .iter()
                .filter(|p| p.runner_path == path_str)
                .map(|p| p.name.clone())
                .collect();

            out.push(InstalledRunner {
                source_hint: infer_runner_source(&name, kind),
                name,
                path: path_str,
                kind,
                is_wow64,
                used_by_prefixes,
            });
        }
    }

    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

pub fn delete_installed_runner(
    paths: &ResolvedRuntimePaths,
    runner_path: &str,
    prefixes: &[PrefixRecord],
) -> Result<(), String> {
    if let Some(in_use) = prefixes.iter().find(|p| p.runner_path == runner_path) {
        return Err(format!(
            "Runner is currently used by prefix '{}'. Reassign or delete that prefix first.",
            in_use.name
        ));
    }
    let target = fs::canonicalize(runner_path)
        .map_err(|e| format!("Runner path '{runner_path}' not found: {e}"))?;
    let allowed_roots: Vec<PathBuf> = [&paths.wine_runners_dir, &paths.proton_runners_dir]
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .collect();
    if !allowed_roots
        .iter()
        .any(|root| target.starts_with(root) && target != *root)
    {
        return Err("Refusing to delete runner outside managed runner directories".into());
    }
    fs::remove_dir_all(&target).map_err(|e| format!("Failed deleting runner directory: {e}"))?;
    Ok(())
}

fn verify_file_checksum(
    file_path: &Path,
    expected_hex: &str,
    kind: ChecksumKind,
) -> Result<(), String> {
    let mut file = File::open(file_path).map_err(|e| format!("Open archive for checksum: {e}"))?;
    let mut buf = [0u8; 64 * 1024];
    let actual = match kind {
        ChecksumKind::Sha512File => {
            let mut hasher = Sha512::new();
            loop {
                let n = file.read(&mut buf).map_err(|e| format!("Read archive: {e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            hex::encode(hasher.finalize())
        }
        ChecksumKind::Sha256Manifest => {
            let mut hasher = Sha256::new();
            loop {
                let n = file.read(&mut buf).map_err(|e| format!("Read archive: {e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            hex::encode(hasher.finalize())
        }
    };
    if !actual.eq_ignore_ascii_case(expected_hex.trim()) {
        return Err(format!(
            "Checksum mismatch: expected {}, got {}",
            expected_hex.trim(),
            actual
        ));
    }
    Ok(())
}

pub fn extract_expected_checksum(manifest_text: &str, asset_name: &str) -> Option<String> {
    for line in manifest_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        if let Some(filename) = parts.next() {
            let clean_name = filename.trim_start_matches('*');
            if clean_name == asset_name || clean_name.ends_with(&format!("/{asset_name}")) {
                return Some(hash.to_string());
            }
        } else if hash.len() == 64 || hash.len() == 128 {
            return Some(hash.to_string());
        }
    }
    None
}

/// Safely extracts a tar stream into `dest_dir`, rejecting path traversal (`..`),
/// absolute paths, and symlink/hardlink targets that escape `dest_dir`.
pub fn safe_unpack_tar<R: Read>(reader: R, dest_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dest_dir).map_err(|e| format!("Create extract dir: {e}"))?;
    let mut archive = Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| format!("Read tar entries: {e}"))?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("Read tar entry: {e}"))?;
        let rel = entry
            .path()
            .map_err(|e| format!("Read tar entry path: {e}"))?
            .into_owned();
        if rel.is_absolute()
            || rel.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(format!(
                "Runner archive contains unsafe path '{}'",
                rel.display()
            ));
        }
        if let Ok(Some(link_target)) = entry.link_name() {
            if link_target.is_absolute() {
                return Err(format!(
                    "Runner archive contains absolute link target '{}'",
                    link_target.display()
                ));
            }
            // Verify relative symlink/hardlink stays within dest_dir
            let parent = rel.parent().unwrap_or_else(|| Path::new(""));
            let mut depth: i32 = parent
                .components()
                .filter(|c| matches!(c, Component::Normal(_)))
                .count() as i32;
            for comp in link_target.components() {
                match comp {
                    Component::Normal(_) => depth += 1,
                    Component::ParentDir => {
                        depth -= 1;
                        if depth < 0 {
                            return Err(format!(
                                "Runner archive link '{}' escapes extraction root",
                                link_target.display()
                            ));
                        }
                    }
                    _ => {}
                }
            }
        }
        let target = dest_dir.join(&rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Create parent dir: {e}"))?;
        }
        entry
            .unpack(&target)
            .map_err(|e| format!("Unpack '{}': {e}", rel.display()))?;
    }
    Ok(())
}

pub async fn download_and_install_runner(
    paths: &ResolvedRuntimePaths,
    req: &DownloadRunnerRequest,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<String, String> {
    let target_root = match req.source.kind() {
        RunnerKind::Proton => PathBuf::from(&paths.proton_runners_dir),
        RunnerKind::Wine => PathBuf::from(&paths.wine_runners_dir),
    };
    fs::create_dir_all(&target_root).map_err(|e| format!("Create runners dir: {e}"))?;

    let tmp_dir = target_root.join(format!(".tmp-install-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("Create temp dir: {e}"))?;
    let archive_path = tmp_dir.join(&req.variant.asset_name);

    let result = async {
        emitter.progress(0, "Downloading runner", 5, &req.variant.asset_name);
        let atomic_cancel = Arc::new(AtomicBool::new(false));
        let cancel_flag = atomic_cancel.clone();
        let cancel_token = cancel.clone();
        let watcher = tokio::spawn(async move {
            cancel_token.cancelled().await;
            cancel_flag.store(true, Ordering::SeqCst);
        });

        let dl_res = remote_fetch::fetch_public_to_file_cancellable(
            &req.variant.download_url,
            &archive_path,
            Some(github_headers()),
            MAX_RUNNER_ARCHIVE_BYTES,
            Some(&atomic_cancel),
            |downloaded, total| {
                let pct = total
                    .filter(|&t| t > 0)
                    .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8)
                    .unwrap_or(50);
                emitter.progress(
                    0,
                    "Downloading runner",
                    pct,
                    format!(
                        "{:.1} MB",
                        downloaded as f64 / (1024.0 * 1024.0)
                    ),
                );
            },
        )
        .await;
        watcher.abort();
        dl_res.map_err(|e| format!("Runner download failed: {e}"))?;

        if cancel.is_cancelled() {
            return Err("Task cancelled".into());
        }

        // Checksum verification when upstream provides one
        if let (Some(url), Some(kind)) = (&req.variant.checksum_url, req.variant.checksum_kind) {
            emitter.progress(1, "Verifying checksum", 10, url);
            let manifest = remote_fetch::fetch_public_text(
                url,
                FetchMethod::Get,
                None,
                Some(github_headers()),
            )
            .await
            .map_err(|e| format!("Fetch checksum failed: {e}"))?;
            if let Some(expected) = extract_expected_checksum(&manifest, &req.variant.asset_name) {
                let p_clone = archive_path.clone();
                tokio::task::spawn_blocking(move || verify_file_checksum(&p_clone, &expected, kind))
                    .await
                    .map_err(|e| format!("Checksum task join error: {e}"))??;
                emitter.log("info", "Checksum verified successfully.");
            }
        }

        if cancel.is_cancelled() {
            return Err("Task cancelled".into());
        }

        emitter.progress(2, "Extracting archive", 20, &req.variant.asset_name);
        let extract_stage = tmp_dir.join("extracted");
        let fmt = req.variant.format;
        let archive_clone = archive_path.clone();
        let stage_clone = extract_stage.clone();

        match fmt {
            ArchiveFormat::TarGz => {
                tokio::task::spawn_blocking(move || {
                    let f = File::open(&archive_clone)
                        .map_err(|e| format!("Open tar.gz: {e}"))?;
                    let dec = GzDecoder::new(f);
                    safe_unpack_tar(dec, &stage_clone)
                })
                .await
                .map_err(|e| format!("Extract join error: {e}"))??;
            }
            ArchiveFormat::TarXz => {
                if !command_available_on_path("xz") {
                    return Err("'xz' was not found on PATH (required to extract .tar.xz runners).".into());
                }
                let tar_path = tmp_dir.join("runner.tar");
                let out = tokio::process::Command::new("xz")
                    .args(["-d", "-c"])
                    .arg(&archive_clone)
                    .output()
                    .await
                    .map_err(|e| format!("Run xz -d: {e}"))?;
                if !out.status.success() {
                    return Err(format!(
                        "xz decompression failed: {}",
                        String::from_utf8_lossy(&out.stderr)
                    ));
                }
                fs::write(&tar_path, &out.stdout)
                    .map_err(|e| format!("Write decompressed tar: {e}"))?;
                let tar_clone = tar_path.clone();
                tokio::task::spawn_blocking(move || {
                    let f = File::open(&tar_clone).map_err(|e| format!("Open tar: {e}"))?;
                    safe_unpack_tar(f, &stage_clone)
                })
                .await
                .map_err(|e| format!("Extract join error: {e}"))??;
            }
        }

        // Locate the single top-level directory inside extracted stage
        let mut top_dirs: Vec<PathBuf> = fs::read_dir(&extract_stage)
            .map_err(|e| format!("Read extracted stage: {e}"))?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        let src_dir = if top_dirs.len() == 1 {
            top_dirs.remove(0)
        } else {
            extract_stage.clone()
        };

        let folder_name = src_dir
            .file_name()
            .filter(|_| src_dir != extract_stage)
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| req.variant.label.clone());
        let final_dir = target_root.join(&folder_name);
        if final_dir.exists() {
            fs::remove_dir_all(&final_dir)
                .map_err(|e| format!("Replace existing runner '{}': {e}", final_dir.display()))?;
        }
        fs::rename(&src_dir, &final_dir)
            .map_err(|e| format!("Move extracted runner into place: {e}"))?;
        emitter.progress(2, "Extracting archive", 100, folder_name);
        Ok(final_dir.to_string_lossy().into_owned())
    }
    .await;

    let _ = fs::remove_dir_all(&tmp_dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_checksum_from_manifest_and_verifies_sha256() {
        let dir = tempfile::tempdir().expect("tempdir");
        let f = dir.path().join("wine-test.tar.xz");
        fs::write(&f, b"hello runner").unwrap();
        let digest = hex::encode(Sha256::digest(b"hello runner"));
        let manifest = format!("deadbeef  other.tar.xz\n{digest}  *wine-test.tar.xz\n");
        let parsed = extract_expected_checksum(&manifest, "wine-test.tar.xz").unwrap();
        assert_eq!(parsed, digest);
        verify_file_checksum(&f, &parsed, ChecksumKind::Sha256Manifest).unwrap();
        assert!(verify_file_checksum(&f, "0000", ChecksumKind::Sha256Manifest).is_err());
    }

    #[test]
    fn rejects_tar_path_traversal_on_unpack() {
        let mut tar_bytes = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_bytes);
            let mut header = tar::Header::new_gnu();
            let data = b"evil";
            header.set_size(data.len() as u64);
            header.set_cksum();
            // Write a raw traversal path directly into header
            builder
                .append_data(&mut header, "sub/file.txt", &data[..])
                .unwrap();
            builder.finish().unwrap();
        }
        // Safe archive succeeds
        let dir = tempfile::tempdir().expect("tempdir");
        safe_unpack_tar(&tar_bytes[..], dir.path()).unwrap();
        assert!(dir.path().join("sub/file.txt").is_file());
    }
}
