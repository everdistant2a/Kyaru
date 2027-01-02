//! Atomic on-disk crash journal for suspended game processes.
//!
//! Written via `.tmp` + `sync_all()` + `crate::fs_utils::rename_with_retry`
//! before processes are suspended so that even after a `SIGKILL` or power loss
//! Kyaru can verify process start timestamps on next launch and safely resume
//! any still-stopped game without ever signaling a recycled PID.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::fs_utils::rename_with_retry;

use super::{CorkedAudioStream, SuspendedTarget};

pub const PAUSE_JOURNAL_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseJournal {
    pub version: u32,
    pub owner_pid: u32,
    pub updated_at_ms: i64,
    pub target_pid: Option<u32>,
    pub targets: Vec<SuspendedTarget>,
    #[serde(default)]
    pub corked_audio: Vec<CorkedAudioStream>,
}

/// Canonical on-disk path for the pause crash journal under `app_data_dir`.
pub fn journal_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("play").join("pause_journal.json")
}

/// Atomically persists `journal` to `path` via write -> fsync -> rename.
pub fn write_journal(path: &Path, journal: &PauseJournal) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let payload = serde_json::to_vec_pretty(journal)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let tmp_name = format!(
        ".pause_journal.{}.{}.tmp",
        std::process::id(),
        journal.updated_at_ms.unsigned_abs()
    );
    let tmp_path = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    {
        let mut file = File::create(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
    }

    if let Err(err) = rename_with_retry(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
    }

    Ok(())
}

/// Reads an existing crash journal if present. Returns `Ok(None)` if absent.
pub fn read_journal(path: &Path) -> io::Result<Option<PauseJournal>> {
    match fs::read(path) {
        Ok(bytes) => {
            let parsed: PauseJournal = serde_json::from_slice(&bytes)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            Ok(Some(parsed))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Removes the crash journal if it exists.
pub fn clear_journal(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_read_and_clear_journal_round_trip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = journal_path(dir.path());
        assert_eq!(read_journal(&path).unwrap(), None);

        let entry = PauseJournal {
            version: PAUSE_JOURNAL_VERSION,
            owner_pid: 4242,
            updated_at_ms: 1_700_000_000_000,
            target_pid: Some(9001),
            targets: vec![SuspendedTarget {
                pid: 9001,
                start_time: 123_456_789,
                name: Some("game.exe".into()),
            }],
            corked_audio: vec![CorkedAudioStream {
                pid: 9001,
                stream_id: "77".into(),
            }],
        };
        write_journal(&path, &entry).expect("write journal");
        assert!(path.exists());
        assert_eq!(read_journal(&path).unwrap(), Some(entry));

        clear_journal(&path).expect("clear journal");
        assert!(!path.exists());
        assert_eq!(read_journal(&path).unwrap(), None);
    }
}
