//! Wine registry (`user.reg` / `system.reg`) parsing, heuristic game registry
//! key detection, and prefix-to-prefix migration (registry + savedata) (Phase C).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use super::profiles::{load_profiles, save_profiles};
use super::runtime::prefixes::load_prefixes;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedRegistryKey {
    pub key_path: String,
    pub hive: String,
    pub score: u32,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixMigrationRequest {
    pub work_uid: String,
    pub source_prefix: String,
    pub target_prefix: String,
    #[serde(default)]
    pub copy_registry: bool,
    #[serde(default)]
    pub registry_key: Option<String>,
    #[serde(default)]
    pub copy_savedata: bool,
    #[serde(default)]
    pub extra_savedata_paths: Vec<String>,
    #[serde(default)]
    pub update_game_target: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixMigrationResult {
    pub registry_copied: bool,
    pub registry_key_used: Option<String>,
    pub files_copied: usize,
    pub dirs_mapped: Vec<String>,
    pub warnings: Vec<String>,
}

const IGNORED_SOFTWARE_ROOTS: &[&str] = &[
    "microsoft",
    "wine",
    "classes",
    "policies",
    "mozilla",
    "khronos",
    "valve",
    "steam",
    "directx",
    "directshow",
    "lav",
    "dxvk",
    "registeredapplications",
    "odbc",
    "gnuwin32",
    "openal",
    "vulkan",
    "clients",
];

const GENERIC_EXE_STEMS: &[&str] = &[
    "game",
    "start",
    "launcher",
    "setup",
    "install",
    "config",
    "play",
    "bgi",
    "siglusengine",
    "majiro",
    "advhd",
    "ethornell",
    "kirikiri",
    "krkr",
    "real_live",
];

#[derive(Debug, Clone)]
struct RegSection {
    header_line: String,
    key_path: String,
    body_lines: Vec<String>,
}

fn parse_reg_sections(content: &str) -> Vec<RegSection> {
    let mut sections = Vec::new();
    let mut current: Option<RegSection> = None;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('[') {
            if let Some(close_idx) = trimmed.find(']') {
                if let Some(prev) = current.take() {
                    sections.push(prev);
                }
                let raw_key = &trimmed[1..close_idx];
                let normalized = raw_key.replace("\\\\", "\\");
                current = Some(RegSection {
                    header_line: raw_line.to_string(),
                    key_path: normalized,
                    body_lines: Vec::new(),
                });
                continue;
            }
        }
        if let Some(sec) = current.as_mut() {
            sec.body_lines.push(raw_line.to_string());
        }
    }
    if let Some(prev) = current {
        sections.push(prev);
    }
    sections
}

fn tokenize_hint(raw: &str) -> Vec<String> {
    raw.split(|c: char| !c.is_alphanumeric())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() >= 3 && !GENERIC_EXE_STEMS.contains(&s.as_str()))
        .collect()
}

/// Scans `user.reg` and `system.reg` inside `prefix_path` and ranks candidate
/// `Software\<Vendor>\<Game>` registry keys matching the game's title/exe/folder.
pub fn detect_game_registry_keys(
    prefix_path: &Path,
    work_title: &str,
    exe_path: &str,
) -> Vec<DetectedRegistryKey> {
    let mut hints: HashSet<String> = HashSet::new();
    for t in tokenize_hint(work_title) {
        hints.insert(t);
    }
    if !exe_path.trim().is_empty() {
        let p = Path::new(exe_path);
        if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
            for t in tokenize_hint(stem) {
                hints.insert(t);
            }
        }
        if let Some(parent_name) = p
            .parent()
            .and_then(|d| d.file_name())
            .and_then(|n| n.to_str())
        {
            for t in tokenize_hint(parent_name) {
                hints.insert(t);
            }
        }
    }

    let mut results = Vec::new();
    let mut seen = HashSet::new();

    for (file_name, hive) in [("user.reg", "HKCU"), ("system.reg", "HKLM")] {
        let reg_path = prefix_path.join(file_name);
        let Ok(content) = fs::read_to_string(&reg_path) else {
            continue;
        };
        for sec in parse_reg_sections(&content) {
            let lower = sec.key_path.to_ascii_lowercase();
            let rest = if let Some(r) = lower.strip_prefix("software\\wow6432node\\") {
                r
            } else if let Some(r) = lower.strip_prefix("software\\") {
                r
            } else {
                continue;
            };
            let parts: Vec<&str> = rest.split('\\').filter(|p| !p.is_empty()).collect();
            if parts.is_empty() || IGNORED_SOFTWARE_ROOTS.contains(&parts[0]) {
                continue;
            }
            // Prefer depth 1 or 2 (`Software\Vendor` or `Software\Vendor\Title`)
            if parts.len() > 2 {
                continue;
            }

            let mut score: u32 = if parts.len() == 2 { 20 } else { 10 };
            let mut matched_tokens = Vec::new();
            for hint in &hints {
                if rest.contains(hint.as_str()) {
                    score += 40;
                    matched_tokens.push(hint.clone());
                }
            }

            let dedupe_key = format!("{hive}\\{}", sec.key_path.to_ascii_lowercase());
            if !seen.insert(dedupe_key) {
                continue;
            }

            let reason = if matched_tokens.is_empty() {
                format!("Custom software key in {file_name}")
            } else {
                format!("Matched: {}", matched_tokens.join(", "))
            };

            results.push(DetectedRegistryKey {
                key_path: sec.key_path,
                hive: hive.to_string(),
                score,
                reason,
            });
        }
    }

    results.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.key_path.cmp(&b.key_path)));
    results.truncate(25);
    results
}

fn copy_registry_subtree(
    src_reg_path: &Path,
    dst_reg_path: &Path,
    key_prefix: &str,
) -> Result<usize, String> {
    let Ok(src_content) = fs::read_to_string(src_reg_path) else {
        return Ok(0);
    };
    let needle = key_prefix.trim().trim_matches('\\').to_ascii_lowercase();
    if needle.is_empty() {
        return Ok(0);
    }

    let matching: Vec<RegSection> = parse_reg_sections(&src_content)
        .into_iter()
        .filter(|sec| {
            let lower = sec.key_path.to_ascii_lowercase();
            lower == needle || lower.starts_with(&format!("{needle}\\"))
        })
        .collect();
    if matching.is_empty() {
        return Ok(0);
    }

    let mut dst_content = fs::read_to_string(dst_reg_path).unwrap_or_else(|_| {
        "WINE REGISTRY Version 2\n;; All keys relative to \\\\User\\\\S-1-5-21-0-0-0-1000\n\n"
            .to_string()
    });
    if !dst_content.ends_with('\n') {
        dst_content.push('\n');
    }

    for sec in &matching {
        dst_content.push('\n');
        dst_content.push_str(&sec.header_line);
        dst_content.push('\n');
        for line in &sec.body_lines {
            dst_content.push_str(line);
            dst_content.push('\n');
        }
    }

    if let Some(parent) = dst_reg_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Create target reg parent: {e}"))?;
    }
    fs::write(dst_reg_path, dst_content).map_err(|e| format!("Write target registry: {e}"))?;
    Ok(matching.len())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<usize, String> {
    if !src.exists() {
        return Ok(0);
    }
    if src.is_file() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Create dir: {e}"))?;
        }
        fs::copy(src, dst).map_err(|e| format!("Copy file '{}': {e}", src.display()))?;
        return Ok(1);
    }
    let mut copied = 0usize;
    for entry in WalkDir::new(src).into_iter().flatten() {
        let p = entry.path();
        let Ok(rel) = p.strip_prefix(src) else {
            continue;
        };
        let target = dst.join(rel);
        if p.is_dir() {
            fs::create_dir_all(&target).map_err(|e| format!("Create dir: {e}"))?;
        } else if p.is_file() {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("Create parent: {e}"))?;
            }
            fs::copy(p, &target).map_err(|e| format!("Copy '{}': {e}", p.display()))?;
            copied += 1;
        }
    }
    Ok(copied)
}

/// Migrates a game's Wine registry subtree and/or prefix savedata folders from
/// `source_prefix` to `target_prefix` and optionally updates the game's profile.
pub fn migrate_game_between_prefixes(
    app_data_dir: &Path,
    req: PrefixMigrationRequest,
) -> Result<PrefixMigrationResult, String> {
    if req.source_prefix == req.target_prefix {
        return Err("Source and target prefixes must be different".into());
    }
    let prefixes = load_prefixes(app_data_dir);
    let src = prefixes
        .iter()
        .find(|p| p.name == req.source_prefix)
        .ok_or_else(|| format!("Source prefix '{}' not found", req.source_prefix))?;
    let dst = prefixes
        .iter()
        .find(|p| p.name == req.target_prefix)
        .ok_or_else(|| format!("Target prefix '{}' not found", req.target_prefix))?;

    let src_dir = PathBuf::from(&src.path);
    let dst_dir = PathBuf::from(&dst.path);
    if !src_dir.is_dir() {
        return Err(format!(
            "Source prefix directory '{}' does not exist",
            src_dir.display()
        ));
    }
    if !dst_dir.is_dir() {
        return Err(format!(
            "Target prefix directory '{}' does not exist",
            dst_dir.display()
        ));
    }

    let mut result = PrefixMigrationResult::default();

    if req.copy_registry {
        let key_to_use = req
            .registry_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                let profiles = load_profiles(app_data_dir);
                profiles
                    .get(&req.work_uid)
                    .map(|p| p.registry_key.trim().to_string())
                    .filter(|s| !s.is_empty())
            });

        if let Some(key) = key_to_use {
            let mut count = 0usize;
            count += copy_registry_subtree(&src_dir.join("user.reg"), &dst_dir.join("user.reg"), &key)?;
            count += copy_registry_subtree(&src_dir.join("system.reg"), &dst_dir.join("system.reg"), &key)?;
            if count > 0 {
                result.registry_copied = true;
                result.registry_key_used = Some(key);
            } else {
                result.warnings.push(format!(
                    "Registry key '{key}' was not found in source prefix."
                ));
            }
        } else {
            result
                .warnings
                .push("No registry key specified for migration.".into());
        }
    }

    if req.copy_savedata {
        for raw_path in &req.extra_savedata_paths {
            let trimmed = raw_path.trim();
            if trimmed.is_empty() {
                continue;
            }
            let src_path = PathBuf::from(trimmed);
            if let Ok(rel) = src_path.strip_prefix(&src_dir) {
                let target_path = dst_dir.join(rel);
                let copied = copy_dir_recursive(&src_path, &target_path)?;
                result.files_copied += copied;
                result.dirs_mapped.push(rel.to_string_lossy().into_owned());
            } else {
                result.warnings.push(format!(
                    "Skipped savedata path '{trimmed}' because it is outside source prefix."
                ));
            }
        }
    }

    if req.update_game_target {
        let mut profiles = load_profiles(app_data_dir);
        if let Some(prof) = profiles.get_mut(&req.work_uid) {
            prof.managed_prefix = Some(req.target_prefix.clone());
            if let Some(ref key) = result.registry_key_used {
                prof.registry_key = key.clone();
            }
            save_profiles(app_data_dir, &profiles).map_err(|e| e.to_string())?;
        }
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_game_registry_keys_ignoring_system_roots_and_migrates_subtree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let src_pfx = dir.path().join("src_pfx");
        let dst_pfx = dir.path().join("dst_pfx");
        fs::create_dir_all(&src_pfx).unwrap();
        fs::create_dir_all(&dst_pfx).unwrap();

        fs::write(
            src_pfx.join("user.reg"),
            r#"WINE REGISTRY Version 2

[Software\\Microsoft\\Windows] 1700000000
"Version"="10"

[Software\\Key\\Clannad] 1700000000
"InstallDir"="C:\\Games\\Clannad"

[Software\\Key\\Clannad\\Saves] 1700000001
"Slot1"="1"
"#,
        )
        .unwrap();

        let keys = detect_game_registry_keys(&src_pfx, "Clannad", "/games/Clannad/REALLIVE.EXE");
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].key_path, r"Software\Key\Clannad");
        assert!(keys[0].score >= 60);

        let copied = copy_registry_subtree(
            &src_pfx.join("user.reg"),
            &dst_pfx.join("user.reg"),
            r"Software\Key\Clannad",
        )
        .unwrap();
        assert_eq!(copied, 2);
        let dst_text = fs::read_to_string(dst_pfx.join("user.reg")).unwrap();
        assert!(dst_text.contains("InstallDir"));
        assert!(dst_text.contains("Slot1"));
        assert!(!dst_text.contains("Microsoft"));
    }
}
