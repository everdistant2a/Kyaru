//! `0xDC00/scripts` Agent script indexer, candidate ranker, and Frida 17
//! compatibility prelude composer.

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::engine_store::{package_dir, scripts_user_dir, EnginePackageId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScriptEntry {
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub platform: Option<String>,
    pub custom: bool,
    pub score: i32,
}

/// Clean-room Frida 17 compatibility shim so Frida-16-era `0xDC00/scripts`
/// (`Process.findModuleByName`, `Module.findExportByName`) execute smoothly on
/// Frida 17, plus a JSON-lines event emitter on stderr (`\x01KYARU `).
pub const FRIDA17_COMPAT_PRELUDE: &str = r#"
(function () {
  function shim(obj, name, fn) {
    try {
      if (obj && typeof obj[name] !== 'function') {
        Object.defineProperty(obj, name, { configurable: true, writable: true, value: fn });
      }
    } catch (_) {}
  }
  shim(Process, 'findModuleByName', function (name) {
    try { return Process.getModuleByName(name); } catch (_) { return null; }
  });
  shim(Process, 'findModuleByAddress', function (addr) {
    try { return Process.getModuleByAddress(addr); } catch (_) { return null; }
  });
  shim(Module, 'findExportByName', function (modName, expName) {
    try {
      if (modName === null) {
        if (typeof Module.findGlobalExportByName === 'function') {
          return Module.findGlobalExportByName(expName);
        }
        var mods = Process.enumerateModules();
        for (var i = 0; i < mods.length; i++) {
          var found = mods[i].findExportByName(expName);
          if (found !== null) return found;
        }
        return null;
      }
      var m = Process.findModuleByName(modName);
      return m !== null ? m.findExportByName(expName) : null;
    } catch (_) { return null; }
  });
  shim(Module, 'getExportByName', function (modName, expName) {
    var addr = Module.findExportByName(modName, expName);
    if (addr === null) throw new Error('Export not found: ' + expName);
    return addr;
  });

  if (typeof globalThis.trans === 'undefined') {
    globalThis.trans = {
      send: function (text) {
        if (typeof text === 'string' && text.length > 0) {
          console.error('\x01KYARU ' + JSON.stringify({ event: 'text', text: text }));
        }
      },
      replace: function (fn) { globalThis.__kyaruReplace = fn; }
    };
  }
  console.error('\x01KYARU ' + JSON.stringify({ event: 'ready' }));
})();
"#;

pub const AGENT_EVENT_PREFIX: &str = "\x01KYARU ";

/// Parses platform prefix and human-friendly title from an Agent script filename
/// (e.g. `NS_0100ABCD12340000_Tsukihime.js` -> platform `Some("Switch")`, title `"Tsukihime"`).
pub fn parse_script_metadata(file_name: &str) -> (Option<String>, String) {
    let stem = file_name
        .strip_suffix(".js")
        .or_else(|| file_name.strip_suffix(".mjs"))
        .or_else(|| file_name.strip_suffix(".cjs"))
        .unwrap_or(file_name);

    let parts: Vec<&str> = stem.split('_').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return (None, stem.to_string());
    }
    let platform = match parts[0].to_ascii_lowercase().as_str() {
        "ns" => Some("Switch"),
        "psvita" | "vita" => Some("Vita"),
        "psp" => Some("PSP"),
        "ps2" => Some("PS2"),
        "ps3" => Some("PS3"),
        "3ds" => Some("3DS"),
        "nds" => Some("NDS"),
        "pc" => Some("PC"),
        "pc98" => Some("PC-98"),
        "hcode" => Some("H-Code"),
        _ => None,
    }
    .map(str::to_string);

    let start_idx = if platform.is_some() { 1 } else { 0 };
    let mut title_parts = Vec::new();
    for &part in &parts[start_idx..] {
        // Skip 16-hex Switch Title IDs and pure store prefixes from display title.
        let is_title_id = part.len() == 16 && part.bytes().all(|b| b.is_ascii_hexdigit());
        if is_title_id {
            continue;
        }
        title_parts.push(part);
    }
    let title = if title_parts.is_empty() {
        stem.replace('_', " ")
    } else {
        title_parts.join(" ")
    };
    (platform, title)
}

/// Lists and ranks installed Agent scripts matching an optional search query,
/// process name, or emulator platform tag.
pub fn search_agent_scripts(
    app_data_dir: &Path,
    query: Option<&str>,
    process_hint: Option<&str>,
    limit: usize,
) -> Vec<AgentScriptEntry> {
    let mut entries = Vec::new();
    let roots = [
        (scripts_user_dir(app_data_dir), true),
        (package_dir(app_data_dir, EnginePackageId::AgentScripts), false),
    ];
    let q_lower = query.unwrap_or("").trim().to_ascii_lowercase();
    let hint_lower = process_hint.unwrap_or("").trim().to_ascii_lowercase();
    let hint_stem = hint_lower.strip_suffix(".exe").unwrap_or(&hint_lower);

    for (root, custom) in roots {
        if !root.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(&root)
            .max_depth(4)
            .into_iter()
            .filter_map(Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let lower_name = file_name.to_ascii_lowercase();
            if !(lower_name.ends_with(".js")
                || lower_name.ends_with(".mjs")
                || lower_name.ends_with(".cjs"))
            {
                continue;
            }
            if lower_name.starts_with("lib") {
                continue;
            }
            let (platform, title) = parse_script_metadata(file_name);
            let title_lower = title.to_ascii_lowercase();

            if !q_lower.is_empty()
                && !lower_name.contains(&q_lower)
                && !title_lower.contains(&q_lower)
                && !platform
                    .as_deref()
                    .is_some_and(|p| p.to_ascii_lowercase().contains(&q_lower))
            {
                continue;
            }

            let mut score = if custom { 30 } else { 0 };
            if !q_lower.is_empty() {
                if title_lower == q_lower || lower_name == q_lower {
                    score += 100;
                } else if title_lower.contains(&q_lower) {
                    score += 50;
                } else {
                    score += 20;
                }
            }
            if !hint_stem.is_empty()
                && (lower_name.contains(hint_stem) || title_lower.contains(hint_stem))
            {
                score += 60;
            }

            entries.push(AgentScriptEntry {
                path: path.to_string_lossy().into_owned(),
                file_name: file_name.to_string(),
                title,
                platform,
                custom,
                score,
            });
        }
    }

    entries.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    entries.truncate(limit.clamp(1, 200));
    entries
}

/// Composes a runnable Frida script combining the Frida 17 compatibility shim
/// and the target game script.
pub fn compose_frida_bundle(script_path: &Path) -> Result<String, String> {
    let body = std::fs::read_to_string(script_path)
        .map_err(|e| format!("Failed reading Agent script {}: {e}", script_path.display()))?;
    Ok(format!("{FRIDA17_COMPAT_PRELUDE}\n// --- Target Script ---\n{body}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agent_script_platform_and_ranks_candidates() {
        let (plat, title) = parse_script_metadata("NS_0100123456789ABC_Tsukihime_Remake.js");
        assert_eq!(plat.as_deref(), Some("Switch"));
        assert_eq!(title, "Tsukihime Remake");

        let dir = tempfile::tempdir().expect("tempdir");
        let scripts_dir = package_dir(dir.path(), EnginePackageId::AgentScripts);
        std::fs::create_dir_all(&scripts_dir).unwrap();
        std::fs::write(scripts_dir.join("PC_Steam_SubaHibi.js"), "// a").unwrap();
        std::fs::write(scripts_dir.join("NS_0100000000000001_Fate.js"), "// b").unwrap();
        std::fs::write(scripts_dir.join("libLoader.js"), "// skip").unwrap();

        let hits = search_agent_scripts(dir.path(), Some("suba"), Some("SubaHibi.exe"), 20);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_name, "PC_Steam_SubaHibi.js");
        assert_eq!(hits[0].platform.as_deref(), Some("PC"));
    }
}
