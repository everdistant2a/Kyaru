//! Safe ZIP extraction, atomic writes, and Windows-friendly rename retries for `text_hook`.

use crate::play::ocr::model_store::Stop;
use ring::digest::{digest, SHA256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::time::Duration;

const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

const EOCD: u32 = 0x0605_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const LOCAL: u32 = 0x0403_4b50;

pub fn safe_entry_path(name: &str) -> Result<String, String> {
    if name.is_empty() {
        return Err("Zip entry has an empty name".into());
    }
    if name.contains('\0') {
        return Err(format!("Zip entry name contains NUL: {name:?}"));
    }
    if name.contains('\\') {
        return Err(format!("Zip entry name contains a backslash: {name}"));
    }
    let bytes = name.as_bytes();
    if name.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(format!("Zip entry is absolute: {name}"));
    }
    let parts: Vec<&str> = name.split('/').collect();
    if parts.contains(&"..") {
        return Err(format!("Zip entry escapes the target: {name}"));
    }
    Ok(parts
        .into_iter()
        .filter(|p| !p.is_empty() && *p != ".")
        .collect::<Vec<_>>()
        .join("/"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipEntry {
    pub name: String,
    pub directory: bool,
    method: u16,
    crc: u32,
    compressed: usize,
    size: usize,
    local: usize,
}

fn u16_at(b: &[u8], at: usize) -> Result<u16, String> {
    b.get(at..at + 2)
        .map(|s| u16::from_le_bytes([s[0], s[1]]))
        .ok_or_else(|| "Corrupt zip (truncated)".to_string())
}

fn u32_at(b: &[u8], at: usize) -> Result<u32, String> {
    b.get(at..at + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| "Corrupt zip (truncated)".to_string())
}

pub fn zip_entries(zip: &[u8]) -> Result<Vec<ZipEntry>, String> {
    if zip.len() < 22 {
        return Err("Not a zip file (no end-of-central-directory record)".into());
    }
    let last = zip.len() - 22;
    let first = last.saturating_sub(0xffff);
    let eocd = (first..=last)
        .rev()
        .find(|&i| u32_at(zip, i) == Ok(EOCD))
        .ok_or("Not a zip file (no end-of-central-directory record)")?;
    let count = u16_at(zip, eocd + 10)?;
    let start = u32_at(zip, eocd + 16)?;
    if count == 0xffff || start == 0xffff_ffff {
        return Err("ZIP64 archives are not supported".into());
    }
    let mut offset = start as usize;
    let mut entries = Vec::with_capacity(count as usize);
    for _ in 0..count {
        if u32_at(zip, offset)? != CENTRAL {
            return Err("Corrupt zip central directory".into());
        }
        let made_by = u16_at(zip, offset + 4)? >> 8;
        let flags = u16_at(zip, offset + 8)?;
        let method = u16_at(zip, offset + 10)?;
        let crc = u32_at(zip, offset + 16)?;
        let compressed = u32_at(zip, offset + 20)? as usize;
        let size = u32_at(zip, offset + 24)? as usize;
        let name_len = u16_at(zip, offset + 28)? as usize;
        let extra_len = u16_at(zip, offset + 30)? as usize;
        let comment_len = u16_at(zip, offset + 32)? as usize;
        let external = u32_at(zip, offset + 38)?;
        let local = u32_at(zip, offset + 42)? as usize;
        let raw = zip
            .get(offset + 46..offset + 46 + name_len)
            .ok_or("Corrupt zip (truncated)")?;
        let raw = String::from_utf8_lossy(raw).into_owned();
        offset += 46 + name_len + extra_len + comment_len;
        if flags & 0x1 != 0 {
            return Err(format!("Encrypted zip entry: {raw}"));
        }
        let mode = if made_by == 3 { external >> 16 } else { 0 };
        if mode & 0o170000 == 0o120000 {
            return Err(format!("Zip entry is a symlink: {raw}"));
        }
        let name = safe_entry_path(&raw)?;
        let directory = raw.ends_with('/');
        if !directory && method != 0 && method != 8 {
            return Err(format!("Unsupported zip compression method {method}: {raw}"));
        }
        entries.push(ZipEntry {
            name,
            directory,
            method,
            crc,
            compressed,
            size,
            local,
        });
    }
    Ok(entries)
}

pub fn entry_data(zip: &[u8], entry: &ZipEntry) -> Result<Vec<u8>, String> {
    if u32_at(zip, entry.local)? != LOCAL {
        return Err(format!("Corrupt local header: {}", entry.name));
    }
    let start = entry.local
        + 30
        + u16_at(zip, entry.local + 26)? as usize
        + u16_at(zip, entry.local + 28)? as usize;
    let raw = zip
        .get(start..start + entry.compressed)
        .ok_or_else(|| format!("Corrupt zip (truncated): {}", entry.name))?;
    let data = if entry.method == 0 {
        raw.to_vec()
    } else {
        let mut out = Vec::with_capacity(entry.size);
        flate2::read::DeflateDecoder::new(raw)
            .take(entry.size as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|e| format!("Could not inflate {}: {e}", entry.name))?;
        out
    };
    if data.len() != entry.size {
        return Err(format!("Size mismatch for {}", entry.name));
    }
    if crc32fast::hash(&data) != entry.crc {
        return Err(format!("CRC mismatch for {}", entry.name));
    }
    Ok(data)
}

fn hex(digest_bytes: impl AsRef<[u8]>) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let bytes = digest_bytes.as_ref();
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

fn sha256(bytes: &[u8]) -> String {
    hex(digest(&SHA256, bytes))
}

fn compare_hashes(
    expected: &BTreeMap<String, String>,
    actual: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut problems = Vec::new();
    for (name, hash) in expected {
        match actual.get(name) {
            None => problems.push(format!("missing: {name}")),
            Some(h) if h != hash => problems.push(format!("changed: {name}")),
            _ => {}
        }
    }
    for name in actual.keys() {
        if !expected.contains_key(name) {
            problems.push(format!("added: {name}"));
        }
    }
    problems
}

pub fn unpack(
    zip: &[u8],
    staging: &Path,
    strip_prefix: &str,
    expected: &BTreeMap<String, String>,
    control: &AtomicU8,
) -> Result<(), Stop> {
    let failed = Stop::Failed;
    let prefix = if strip_prefix.is_empty() {
        String::new()
    } else {
        format!("{}/", safe_entry_path(strip_prefix).map_err(failed)?)
    };
    let root = staging.to_path_buf();
    let entries = zip_entries(zip).map_err(failed)?;
    let mut dirs = HashSet::new();
    let mut seen_files = HashSet::with_capacity(entries.len());
    let mut files: Vec<(String, PathBuf, ZipEntry)> = Vec::with_capacity(entries.len());
    for entry in entries {
        match control.load(Ordering::SeqCst) {
            PAUSE => return Err(Stop::Paused),
            CANCEL => return Err(Stop::Cancelled),
            _ => {}
        }
        let mut name = entry.name.clone();
        if !prefix.is_empty() {
            if format!("{name}/") == prefix {
                continue;
            }
            name = name
                .strip_prefix(&prefix)
                .ok_or_else(|| Stop::Failed(format!("Zip entry outside {prefix}: {name}")))?
                .to_string();
        }
        if name.is_empty() {
            continue;
        }
        let target = name.split('/').fold(root.clone(), |p, s| p.join(s));
        if !target.starts_with(&root) || target == root {
            return Err(Stop::Failed(format!("Zip entry escapes the target: {name}")));
        }
        if entry.directory {
            dirs.insert(target);
            continue;
        }
        if !seen_files.insert(name.clone()) {
            return Err(Stop::Failed(format!(
                "could not write {name}: duplicate zip entry"
            )));
        }
        if let Some(parent) = target.parent() {
            if parent != root {
                dirs.insert(parent.to_path_buf());
            }
        }
        files.push((name, target, entry));
    }
    for dir in dirs {
        match control.load(Ordering::SeqCst) {
            PAUSE => return Err(Stop::Paused),
            CANCEL => return Err(Stop::Cancelled),
            _ => {}
        }
        fs::create_dir_all(&dir)
            .map_err(|e| Stop::Failed(format!("could not create {}: {e}", dir.display())))?;
    }
    files.sort_unstable_by_key(|item| std::cmp::Reverse(item.2.size));
    let workers = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(4)
        .min(files.len());
    let next = AtomicUsize::new(0);
    let aborted = AtomicBool::new(false);
    let worker = || -> Result<Vec<_>, Stop> {
        let mut verified = Vec::new();
        while !aborted.load(Ordering::Relaxed) {
            match control.load(Ordering::SeqCst) {
                PAUSE => return Err(Stop::Paused),
                CANCEL => return Err(Stop::Cancelled),
                _ => {}
            }
            let Some((name, target, entry)) = files.get(next.fetch_add(1, Ordering::Relaxed))
            else {
                break;
            };
            let data = entry_data(zip, entry).map_err(failed)?;
            File::options()
                .write(true)
                .create_new(true)
                .open(target)
                .and_then(|mut out| {
                    out.write_all(&data)?;
                    out.sync_all()
                })
                .map_err(|e| Stop::Failed(format!("could not write {name}: {e}")))?;
            verified.push((name.clone(), sha256(&data)));
        }
        Ok(verified)
    };
    let run = || {
        let result = worker();
        if result.is_err() {
            aborted.store(true, Ordering::Relaxed);
        }
        result
    };
    let actual = std::thread::scope(|scope| {
        let handles: Vec<_> = (1..workers)
            .filter_map(|_| std::thread::Builder::new().spawn_scoped(scope, run).ok())
            .collect();
        let mut actual = BTreeMap::new();
        actual.extend(run()?);
        for handle in handles {
            actual.extend(
                handle
                    .join()
                    .map_err(|_| Stop::Failed("unpack worker panicked".into()))??,
            );
        }
        Ok::<_, Stop>(actual)
    })?;
    let problems = compare_hashes(expected, &actual);
    if problems.is_empty() {
        Ok(())
    } else {
        let more = problems.len().saturating_sub(5);
        Err(Stop::Failed(format!(
            "the download does not match the pinned release ({}{})",
            problems[..problems.len().min(5)].join(", "),
            if more > 0 {
                format!(", and {more} more")
            } else {
                String::new()
            }
        )))
    }
}

pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut delay = Duration::from_millis(50);
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let transient = cfg!(windows) && matches!(e.raw_os_error(), Some(5) | Some(32));
                if !transient || attempt >= 8 {
                    return Err(e);
                }
                attempt += 1;
                std::thread::sleep(delay);
                delay = (delay * 2).min(Duration::from_secs(1));
            }
        }
    }
}

pub fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!(
        "tmp.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let mut file = File::create(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    file.write_all(data)
        .and_then(|()| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("{}: {e}", tmp.display())
        })?;
    drop(file);
    rename_with_retry(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}
