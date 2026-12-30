//! Curated Japanese Visual Novel Wine codec pack catalog & installer.
//!
//! Downloads codec archives through Kyaru's SSRF-hardened `remote_fetch.rs`
//! with path-traversal and size caps, then extracts DLLs and applies
//! DirectShow / Media Foundation / XAudio registry overrides to the prefix.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use zip::ZipArchive;

use crate::remote_fetch;

use super::prefixes::PrefixArch;
use super::tasks::{run_cancellable_command, TaskEmitter};

const VN_WINESTUFF_BASE: &str = "https://raw.githubusercontent.com/b-fission/vn_winestuff/master";
const LAVFILTERS_URL: &str =
    "https://github.com/Nevcairiel/LAVFilters/releases/download/0.77.2/LAVFilters-0.77.2-Installer.exe";
const MAX_CODEC_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_CODEC_UNPACKED_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CODEC_ZIP_ENTRIES: usize = 2048;

pub const CODEC_ORDER: [&str; 7] = [
    "quartz2",
    "mciqtz32",
    "wmp11",
    "mf",
    "lavfilters",
    "quartz_dx",
    "xaudio29",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecInfo {
    pub id: String,
    pub name: String,
    pub description: String,
}

pub fn codec_catalog() -> Vec<CodecInfo> {
    vec![
        CodecInfo {
            id: "quartz2".into(),
            name: "Quartz2".into(),
            description: "DirectShow quartz2 filter pack for WMV/MPEG opening & ending videos"
                .into(),
        },
        CodecInfo {
            id: "mciqtz32".into(),
            name: "MCI Quartz32".into(),
            description: "Native mciqtz32 and mciavi32 DLLs for older MCI video engines".into(),
        },
        CodecInfo {
            id: "wmp11".into(),
            name: "WMP 11".into(),
            description: "Windows Media Format 11 runtime (WMV/WMA playback)".into(),
        },
        CodecInfo {
            id: "mf".into(),
            name: "Media Foundation".into(),
            description: "Windows Media Foundation codecs (MP4/H.264/AAC playback)".into(),
        },
        CodecInfo {
            id: "lavfilters".into(),
            name: "LAV Filters".into(),
            description: "LAVFilters 0.77.2 DirectShow splitters & decoders".into(),
        },
        CodecInfo {
            id: "quartz_dx".into(),
            name: "Quartz DX + dgVoodoo2".into(),
            description: "Native DirectShow quartz/amstream/devenum paired with dgVoodoo2 ddraw"
                .into(),
        },
        CodecInfo {
            id: "xaudio29".into(),
            name: "XAudio 2.9".into(),
            description: "Native xaudio2_9 and xaudio2_8 audio runtime DLLs".into(),
        },
    ]
}

pub fn normalize_codec_verbs(verbs: &[String]) -> Result<Vec<String>, String> {
    let mut requested = HashSet::new();
    for raw in verbs {
        for token in raw.split_whitespace() {
            let clean = token.trim().to_ascii_lowercase();
            if clean.is_empty() {
                continue;
            }
            if !CODEC_ORDER.contains(&clean.as_str()) {
                return Err(format!("Unknown codec verb '{token}'"));
            }
            requested.insert(clean);
        }
    }
    let ordered = CODEC_ORDER
        .iter()
        .filter(|verb| requested.contains(**verb))
        .map(|verb| (*verb).to_string())
        .collect();
    Ok(ordered)
}

fn sysdir_name(arch: PrefixArch) -> &'static str {
    match arch {
        PrefixArch::Win64 => "syswow64",
        PrefixArch::Win32 => "system32",
    }
}

fn detect_prefix_arch(prefix_path: &Path) -> Result<PrefixArch, String> {
    let sys32 = prefix_path.join("drive_c").join("windows").join("system32");
    if !sys32.is_dir() {
        return Err(format!(
            "Prefix '{}' is not initialized yet (missing drive_c/windows/system32)",
            prefix_path.display()
        ));
    }
    if prefix_path
        .join("drive_c")
        .join("windows")
        .join("syswow64")
        .is_dir()
    {
        Ok(PrefixArch::Win64)
    } else {
        Ok(PrefixArch::Win32)
    }
}

fn safe_extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>, String> {
    let file =
        File::open(zip_path).map_err(|e| format!("Open codec zip '{}': {e}", zip_path.display()))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Invalid codec zip '{}': {e}", zip_path.display()))?;
    if archive.len() > MAX_CODEC_ZIP_ENTRIES {
        return Err(format!(
            "Codec archive exceeds max entry cap ({})",
            MAX_CODEC_ZIP_ENTRIES
        ));
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("Create extract dir: {e}"))?;
    let mut extracted = Vec::new();
    let mut total_bytes: u64 = 0;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Read zip entry {i}: {e}"))?;
        let entry_name = entry.name().map(|s| s.to_string()).unwrap_or_default();
        let Some(rel_path) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            return Err(format!(
                "Codec archive contains unsafe path '{entry_name}'"
            ));
        };
        if rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        }) {
            return Err(format!(
                "Codec archive contains traversal path '{entry_name}'"
            ));
        }
        let out_path = dest_dir.join(&rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("Create dir: {e}"))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Create parent dir: {e}"))?;
        }
        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_CODEC_UNPACKED_BYTES {
            return Err("Codec archive exceeds max unpacked size cap".into());
        }
        let mut out_file =
            File::create(&out_path).map_err(|e| format!("Create extracted file: {e}"))?;
        io::copy(&mut entry, &mut out_file).map_err(|e| format!("Write extracted file: {e}"))?;
        extracted.push(out_path);
    }
    Ok(extracted)
}

async fn download_cached(
    url: &str,
    dest_path: &Path,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<(), String> {
    if dest_path.is_file() {
        emitter.log("info", format!("Using cached {}", dest_path.display()));
        return Ok(());
    }
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Create cache dir: {e}"))?;
    }
    let atomic_cancel = Arc::new(AtomicBool::new(false));
    let cancel_flag = atomic_cancel.clone();
    let cancel_token = cancel.clone();
    let watcher = tokio::spawn(async move {
        cancel_token.cancelled().await;
        cancel_flag.store(true, Ordering::SeqCst);
    });

    emitter.log("info", format!("Downloading {url}"));
    let tmp = dest_path.with_extension("part");
    let res = remote_fetch::fetch_public_to_file_cancellable(
        url,
        &tmp,
        None,
        MAX_CODEC_ARCHIVE_BYTES,
        Some(&atomic_cancel),
        |_dl, _total| {},
    )
    .await;
    watcher.abort();
    match res {
        Ok(_) => {
            fs::rename(&tmp, dest_path).map_err(|e| format!("Commit downloaded file: {e}"))?;
            Ok(())
        }
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            Err(format!("Failed downloading {url}: {err}"))
        }
    }
}

async fn add_dll_overrides_reg(
    wine_bin: &Path,
    env: &HashMap<String, String>,
    dlls: &[&str],
    mode: &str,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<(), String> {
    for dll in dlls {
        let args = [
            "reg",
            "add",
            r"HKCU\Software\Wine\DllOverrides",
            "/v",
            dll,
            "/t",
            "REG_SZ",
            "/d",
            mode,
            "/f",
        ];
        run_cancellable_command(wine_bin, &args, env, cancel, emitter).await?;
    }
    Ok(())
}

pub async fn install_codecs(
    prefix_path: &Path,
    wine_bin: &Path,
    env: &HashMap<String, String>,
    cache_dir: &Path,
    verbs: &[String],
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<Vec<String>, String> {
    let normalized = normalize_codec_verbs(verbs)?;
    if normalized.is_empty() {
        return Ok(Vec::new());
    }
    let arch = detect_prefix_arch(prefix_path)?;
    let sysdir = prefix_path
        .join("drive_c")
        .join("windows")
        .join(sysdir_name(arch));
    fs::create_dir_all(&sysdir).map_err(|e| format!("Create prefix sysdir: {e}"))?;

    for verb in &normalized {
        if cancel.is_cancelled() {
            return Err("Task cancelled".into());
        }
        emitter.log("info", format!("Installing codec pack '{verb}'..."));
        match verb.as_str() {
            "lavfilters" => {
                let installer = cache_dir.join("LAVFilters-0.77.2-Installer.exe");
                download_cached(LAVFILTERS_URL, &installer, cancel, emitter).await?;
                let installer_str = installer.to_string_lossy().into_owned();
                let args = [
                    installer_str.as_str(),
                    "/VERYSILENT",
                    "/SUPPRESSMSGBOXES",
                    "/NORESTART",
                ];
                run_cancellable_command(wine_bin, &args, env, cancel, emitter).await?;
            }
            pack @ ("quartz2" | "mciqtz32" | "wmp11" | "mf" | "quartz_dx" | "xaudio29") => {
                let zip_name = match pack {
                    "quartz2" => "quartz2.zip",
                    "mciqtz32" => "mciqtz32.zip",
                    "wmp11" => "wmp11.zip",
                    "mf" => "mf.zip",
                    "quartz_dx" => "quartz_dx.zip",
                    "xaudio29" => "xaudio29.zip",
                    _ => unreachable!(),
                };
                let url = format!("{VN_WINESTUFF_BASE}/{zip_name}");
                let zip_path = cache_dir.join(zip_name);
                download_cached(&url, &zip_path, cancel, emitter).await?;

                let extract_dir = cache_dir.join(format!("extracted_{pack}"));
                let files = safe_extract_zip(&zip_path, &extract_dir)?;
                let mut copied_dlls: Vec<String> = Vec::new();

                for file in files {
                    let Some(ext) = file.extension().and_then(|e| e.to_str()) else {
                        continue;
                    };
                    if ext.eq_ignore_ascii_case("dll")
                        || ext.eq_ignore_ascii_case("ax")
                        || ext.eq_ignore_ascii_case("acm")
                    {
                        if let Some(name) = file.file_name() {
                            let dest = sysdir.join(name);
                            fs::copy(&file, &dest)
                                .map_err(|e| format!("Copy codec DLL '{}': {e}", dest.display()))?;
                            if let Some(stem) = file.file_stem().and_then(|s| s.to_str()) {
                                copied_dlls.push(stem.to_ascii_lowercase());
                            }
                        }
                    } else if ext.eq_ignore_ascii_case("reg") {
                        let reg_str = file.to_string_lossy().into_owned();
                        let _ = run_cancellable_command(
                            wine_bin,
                            &["regedit", "/S", reg_str.as_str()],
                            env,
                            cancel,
                            emitter,
                        )
                        .await;
                    }
                }

                let override_refs: Vec<&str> = copied_dlls.iter().map(String::as_str).collect();
                if !override_refs.is_empty() {
                    add_dll_overrides_reg(wine_bin, env, &override_refs, "native,builtin", cancel, emitter)
                        .await?;
                }
            }
            _ => {}
        }
    }

    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_orders_codec_verbs_deterministically() {
        let ordered = normalize_codec_verbs(&[
            "xaudio29 lavfilters".into(),
            "QUARTZ2".into(),
            "lavfilters".into(),
        ])
        .unwrap();
        assert_eq!(ordered, vec!["quartz2", "lavfilters", "xaudio29"]);
        assert!(normalize_codec_verbs(&["unknown_codec".into()]).is_err());
    }

    #[test]
    fn rejects_zip_path_traversal_on_codec_extract() {
        let dir = tempfile::tempdir().expect("tempdir");
        let zip_path = dir.path().join("evil.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            zw.start_file("../escape.dll", zip::write::SimpleFileOptions::default())
                .unwrap();
            io::Write::write_all(&mut zw, b"bad").unwrap();
            zw.finish().unwrap();
        }
        let err = safe_extract_zip(&zip_path, &dir.path().join("out")).unwrap_err();
        assert!(err.contains("unsafe path"));
    }
}
