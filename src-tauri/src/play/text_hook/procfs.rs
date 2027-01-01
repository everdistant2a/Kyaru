//! Direct Linux `/proc` access helpers for `text_hook::linux` and `text_hook::wine`.

#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
pub fn dir() -> PathBuf {
    PathBuf::from("/proc")
}

#[cfg(target_os = "linux")]
pub fn read(pid: u32, name: &str) -> std::io::Result<Vec<u8>> {
    std::fs::read(dir().join(pid.to_string()).join(name))
}

#[cfg(target_os = "linux")]
pub fn read_link(pid: u32, name: &str) -> std::io::Result<PathBuf> {
    std::fs::read_link(dir().join(pid.to_string()).join(name))
}

#[cfg(target_os = "linux")]
pub fn host_read_link(path: &Path) -> std::io::Result<PathBuf> {
    std::fs::read_link(path)
}
