use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
#[cfg(windows)]
use std::time::Duration;
use tokio::process::Command as TokioCommand;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Strips Windows extended-length verbatim path prefixes (`\\?\` and `\\?\UNC\`)
/// when the resulting path is shorter than 260 UTF-16 code units (MAX_PATH).
///
/// Operates on the string representation so Windows verbatim paths can be
/// normalized and unit-tested deterministically on all platforms.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_path_buf();
    };

    let stripped = if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        return path.to_path_buf();
    };

    if stripped.encode_utf16().count() < 260 {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Canonicalizes `path` and strips any Windows `\\?\` verbatim prefix when
/// safe to do so (`< 260` UTF-16 code units).
pub fn canonicalize_clean(path: &Path) -> io::Result<PathBuf> {
    std::fs::canonicalize(path).map(|p| strip_verbatim_prefix(&p))
}

/// Normalizes a filesystem path string for equality/dedup keys:
/// strips leading `\\?\` / `\\?\UNC\`, normalizes `\` to `/`, and on Windows
/// lowercases for case-insensitive path comparison.
pub fn normalize_path_key_for_eq(path: &str) -> String {
    let cleaned = strip_verbatim_prefix(Path::new(path));
    let raw = cleaned.to_string_lossy();
    let normalized = raw.replace('\\', "/");
    #[cfg(windows)]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

/// Renames `from` to `to`, retrying transient Windows sharing/access errors
/// (e.g. antivirus or Windows Defender briefly holding a handle on a newly
/// written file) with short exponential backoff.
pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(not(windows))]
    {
        std::fs::rename(from, to)
    }

    #[cfg(windows)]
    {
        const BACKOFF_MS: [u64; 5] = [15, 30, 60, 120, 240];
        let mut attempt = 0usize;
        loop {
            match std::fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(err) if attempt < BACKOFF_MS.len() && is_retryable_windows_rename_error(&err) => {
                    std::thread::sleep(Duration::from_millis(BACKOFF_MS[attempt]));
                    attempt += 1;
                }
                Err(err) => return Err(err),
            }
        }
    }
}

#[cfg(windows)]
fn is_retryable_windows_rename_error(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5) | Some(32))
}

/// Creates a `std::process::Command` that suppresses console window flashes
/// (`CREATE_NO_WINDOW`) on Windows.
pub fn silent_std_command(program: impl AsRef<OsStr>) -> StdCommand {
    #[allow(unused_mut)]
    let mut cmd = StdCommand::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Creates a `tokio::process::Command` that suppresses console window flashes
/// (`CREATE_NO_WINDOW`) on Windows.
pub fn silent_tokio_command(program: impl AsRef<OsStr>) -> TokioCommand {
    #[allow(unused_mut)]
    let mut cmd = TokioCommand::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_verbatim_prefix_strips_drive_and_unc_paths() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Anime\ep01.mkv")),
            PathBuf::from(r"C:\Anime\ep01.mkv")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\a.mkv")),
            PathBuf::from(r"\\server\share\a.mkv")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"C:\Books\vol1.epub")),
            PathBuf::from(r"C:\Books\vol1.epub")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("/mnt/media/ep01.mkv")),
            PathBuf::from("/mnt/media/ep01.mkv")
        );
    }

    #[test]
    fn strip_verbatim_prefix_preserves_long_paths() {
        let long_tail = "a".repeat(260);
        let long_path = format!(r"\\?\C:\{long_tail}\ep01.mkv");
        assert_eq!(
            strip_verbatim_prefix(Path::new(&long_path)),
            PathBuf::from(&long_path)
        );
    }

    #[test]
    fn normalize_path_key_strips_verbatim_and_normalizes_separators() {
        let key = normalize_path_key_for_eq(r"\\?\C:\Anime\Season 1\ep01.mkv");
        #[cfg(windows)]
        assert_eq!(key, "c:/anime/season 1/ep01.mkv");
        #[cfg(not(windows))]
        assert_eq!(key, "C:/Anime/Season 1/ep01.mkv");

        let unc_key = normalize_path_key_for_eq(r"\\?\UNC\Server\Share\ep01.mkv");
        #[cfg(windows)]
        assert_eq!(unc_key, "//server/share/ep01.mkv");
        #[cfg(not(windows))]
        assert_eq!(unc_key, "//Server/Share/ep01.mkv");
    }

    #[test]
    fn rename_with_retry_moves_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let from = dir.path().join("from.txt");
        let to = dir.path().join("to.txt");
        std::fs::write(&from, b"hello").expect("write");
        rename_with_retry(&from, &to).expect("rename");
        assert!(!from.exists());
        assert_eq!(std::fs::read(&to).expect("read"), b"hello");
    }
}
