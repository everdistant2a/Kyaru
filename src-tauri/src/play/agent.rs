//! `0xDC00/scripts` Agent script indexer, candidate ranker, and Frida 16/17
//! standalone bundle composer.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::engine_store::{
    resolve_active_package_dir, scripts_user_dir, EnginePackageId, PackageInstallSource,
};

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

/// Clean-room Frida 16/17 + `0xDC00/scripts` standalone runtime prelude:
/// - Polyfills Frida 16/17 `Process.findModuleByName` / `Module.findExportByName`
/// - Defines `Function.prototype.bind_` (trailing bound args, `null` -> dynamic `this`)
/// - Defines `NativePointer.prototype.{readUtf8String2, readUtf16StringLE, readUtf16StringBE,
///   readUtf32StringLE, readUtf32StringBE, readMonoString, readMonoString32, readShiftJisString}`
/// - Defines non-blocking in-memory `localStorage` / `sessionStorage`, `Breakpoint` / `hwbp`,
///   and `globalThis.trans` (`send("text")`, `send(fn, "200+")`, `send(fn, 500)`, `replace(fn)`)
///   emitting `\x01KYARU {"event":"text","text":...}` JSON lines on stderr.
pub const FRIDA17_COMPAT_PRELUDE: &str = r#"
(function () {
  function shim(obj, name, fn) {
    try {
      if (obj && typeof obj[name] !== 'function') {
        Object.defineProperty(obj, name, { configurable: true, writable: true, value: fn });
      }
    } catch (_) {}
  }

  if (typeof Function.prototype.bind_ !== 'function') {
    Object.defineProperty(Function.prototype, 'bind_', {
      configurable: true,
      writable: true,
      value: function () {
        var fn = this;
        var bound = Array.prototype.slice.call(arguments);
        var thisArg = bound.shift();
        var dynamicThis = (thisArg === null);
        return function () {
          var callArgs = Array.prototype.slice.call(arguments);
          return fn.apply(dynamicThis ? this : thisArg, callArgs.concat(bound));
        };
      }
    });
  }

  if (typeof Process !== 'undefined') {
    shim(Process, 'findModuleByName', function (name) {
      try { return Process.getModuleByName(name); } catch (_) { return null; }
    });
    shim(Process, 'findModuleByAddress', function (addr) {
      try { return Process.getModuleByAddress(addr); } catch (_) { return null; }
    });
  }

  if (typeof Module !== 'undefined') {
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
  }

  function decodeUtf8Bytes(bytes) {
    var out = '', i = 0, len = bytes.length;
    while (i < len) {
      var b0 = bytes[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i < len) {
        var b1 = bytes[i++] & 0x3f;
        out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < len) {
        var c1 = bytes[i++] & 0x3f, c2 = bytes[i++] & 0x3f;
        out += String.fromCharCode(((b0 & 0x0f) << 12) | (c1 << 6) | c2);
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < len) {
        var d1 = bytes[i++] & 0x3f, d2 = bytes[i++] & 0x3f, d3 = bytes[i++] & 0x3f;
        var cp = (((b0 & 0x07) << 18) | (d1 << 12) | (d2 << 6) | d3) - 0x10000;
        out += String.fromCharCode(0xd800 + ((cp >> 10) & 0x3ff), 0xdc00 + (cp & 0x3ff));
      } else {
        out += '\ufffd';
      }
    }
    return out;
  }

  if (typeof NativePointer !== 'undefined' && NativePointer.prototype) {
    shim(NativePointer.prototype, 'readUtf8String2', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        if (typeof this.readUtf8String === 'function') return this.readUtf8String() || '';
        byteLen = 0;
        while (this.add(byteLen).readU8() !== 0) byteLen++;
      }
      if (byteLen === 0) return '';
      var ab = this.readByteArray(byteLen);
      return ab ? decodeUtf8Bytes(new Uint8Array(ab)) : '';
    });
    shim(NativePointer.prototype, 'readUtf16StringLE', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        byteLen = 0;
        while (this.add(byteLen).readU16() !== 0) byteLen += 2;
      }
      if (byteLen <= 0) return '';
      var u8 = new Uint8Array(this.readByteArray(byteLen));
      var out = '';
      for (var i = 0; i + 1 < u8.length; i += 2) {
        out += String.fromCharCode(u8[i] | (u8[i + 1] << 8));
      }
      return out;
    });
    shim(NativePointer.prototype, 'readUtf16StringBE', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        byteLen = 0;
        while (this.add(byteLen).readU16() !== 0) byteLen += 2;
      }
      if (byteLen <= 0) return '';
      var u8 = new Uint8Array(this.readByteArray(byteLen));
      var out = '';
      for (var i = 0; i + 1 < u8.length; i += 2) {
        out += String.fromCharCode((u8[i] << 8) | u8[i + 1]);
      }
      return out;
    });
    shim(NativePointer.prototype, 'readUtf32StringLE', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        byteLen = 0;
        while (this.add(byteLen).readU32() !== 0) byteLen += 4;
      }
      if (byteLen <= 0) return '';
      var dv = new DataView(this.readByteArray(byteLen));
      var out = '';
      for (var i = 0; i + 3 < dv.byteLength; i += 4) {
        var cp = dv.getUint32(i, true);
        if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
      }
      return out;
    });
    shim(NativePointer.prototype, 'readUtf32StringBE', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        byteLen = 0;
        while (this.add(byteLen).readU32() !== 0) byteLen += 4;
      }
      if (byteLen <= 0) return '';
      var dv = new DataView(this.readByteArray(byteLen));
      var out = '';
      for (var i = 0; i + 3 < dv.byteLength; i += 4) {
        var cp = dv.getUint32(i, false);
        if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
      }
      return out;
    });
    shim(NativePointer.prototype, 'readMonoString', function () {
      var len = this.add(0x10).readU32();
      return len === 0 ? '' : this.add(0x14).readUtf16StringLE(len * 2);
    });
    shim(NativePointer.prototype, 'readMonoString32', function () {
      var len = this.add(0x08).readU32();
      return len === 0 ? '' : this.add(0x0c).readUtf16StringLE(len * 2);
    });
    shim(NativePointer.prototype, 'readShiftJisString', function (byteLen) {
      if (typeof byteLen !== 'number' || byteLen < 0) {
        byteLen = 0;
        while (this.add(byteLen).readU8() !== 0) byteLen++;
      }
      if (byteLen <= 0) return '';
      var raw = new Uint8Array(this.readByteArray(byteLen));
      if (typeof TextDecoder === 'function') {
        try { return new TextDecoder('shift-jis').decode(raw); } catch (_) {}
      }
      if (typeof this.readAnsiString === 'function') {
        try { return this.readAnsiString(byteLen) || decodeUtf8Bytes(raw); } catch (_) {}
      }
      return decodeUtf8Bytes(raw);
    });
  }

  function makeMemoryStorage() {
    var store = Object.create(null);
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function (k, v) { store[String(k)] = String(v); },
      removeItem: function (k) { delete store[k]; },
      clear: function () { store = Object.create(null); }
    };
  }
  if (typeof globalThis.localStorage === 'undefined') globalThis.localStorage = makeMemoryStorage();
  if (typeof globalThis.sessionStorage === 'undefined') globalThis.sessionStorage = makeMemoryStorage();

  if (typeof Interceptor !== 'undefined' && typeof globalThis.Breakpoint === 'undefined') {
    var bpAdd = function (addr, cb) {
      var listener = Interceptor.attach(addr, typeof cb === 'function' ? { onEnter: cb } : cb);
      return { remove: function () { listener.detach(); }, detach: function () { listener.detach(); } };
    };
    var bpRemove = function (h) { if (h && typeof h.remove === 'function') h.remove(); };
    globalThis.Breakpoint = {
      add: bpAdd,
      remove: bpRemove,
      removeAll: function () { Interceptor.detachAll(); }
    };
    globalThis.hwbp = {
      add: function (addr, _size, _cond, cb) { return bpAdd(addr, cb); },
      remove: bpRemove
    };
  }

  function emitKyaruText(raw) {
    if (typeof raw === 'string' && raw.length > 0) {
      console.error('\x01KYARU ' + JSON.stringify({ event: 'text', text: raw }));
    }
  }

  if (typeof globalThis.trans === 'undefined') {
    globalThis.trans = {
      _copy: function (s) { emitKyaruText(s); },
      _send: function (s) {
        if (s !== null && typeof s !== 'undefined') this._copy(String(s));
      },
      replace: function (fn, reset) {
        if (typeof fn !== 'function') return;
        if (reset === true) {
          this._copy = function (s) { emitKyaruText(fn(s)); };
        } else {
          var prev = this._copy;
          this._copy = function (s) { prev.call(this, fn(s)); };
        }
      },
      send: function (fnOrText, spec) {
        if (typeof spec === 'undefined') spec = 0;
        if (typeof fnOrText === 'function') {
          var self = this;
          var fn = fnOrText;
          var invokeDirect = function () {
            var res = fn.apply(this, arguments);
            if (res !== null && typeof res !== 'undefined' && res !== '') self._send(res);
          };
          if (spec === 0) return invokeDirect;
          var timer = null;
          if (typeof spec === 'string') {
            var delayMs = parseInt(spec, 10) || 0;
            var lastCh = spec.charAt(spec.length - 1);
            var isPush = lastCh === '+';
            if (isPush || lastCh === '-') {
              var m = spec.match(isPush ? /(^\d+\+)(.*)(\+$)/s : /(^\d+\-)(.*)(\-$)/s);
              var joiner = m !== null ? m[2] : '\n';
              var acc = [];
              var dedupNewline = joiner === '\n';
              var prevVal = null;
              return function () {
                var val = fn.apply(this, arguments);
                if (val !== null && typeof val !== 'undefined' && val !== '') {
                  if (!dedupNewline || val !== prevVal) {
                    prevVal = val;
                    if (isPush) acc.push(val); else acc.unshift(val);
                  }
                }
                if (timer !== null) clearTimeout(timer);
                timer = setTimeout(function () {
                  var joined = acc.join(joiner);
                  acc = [];
                  prevVal = null;
                  timer = null;
                  if (joined.length > 0) self._send(joined);
                }, delayMs);
              };
            }
            var firstVal = null;
            var count = 0;
            return function () {
              var callArgs = arguments;
              var callThis = this;
              count++;
              if (timer === null) firstVal = fn.apply(callThis, callArgs);
              if (timer !== null) clearTimeout(timer);
              timer = setTimeout(function () {
                timer = null;
                if (count > 1) {
                  count = 0;
                  var latestVal = fn.apply(callThis, callArgs);
                  if (firstVal !== null && typeof firstVal !== 'undefined') {
                    var combined = (latestVal !== null && typeof latestVal !== 'undefined')
                      ? (firstVal + '\n' + latestVal)
                      : firstVal;
                    self._send(combined);
                  } else if (latestVal !== null && typeof latestVal !== 'undefined') {
                    self._send(latestVal);
                  }
                } else {
                  count = 0;
                  if (firstVal !== null && typeof firstVal !== 'undefined') self._send(firstVal);
                }
              }, delayMs);
            };
          }
          if (typeof spec === 'number' && spec > 0) {
            return function () {
              var callArgs = arguments;
              var callThis = this;
              if (timer !== null) clearTimeout(timer);
              timer = setTimeout(function () {
                timer = null;
                invokeDirect.apply(callThis, callArgs);
              }, spec);
            };
          }
          if (typeof spec === 'number' && spec < 0) {
            var windowMs = -spec;
            return function () {
              if (timer === null) invokeDirect.apply(this, arguments);
              if (timer !== null) clearTimeout(timer);
              timer = setTimeout(function () { timer = null; }, windowMs);
            };
          }
          return invokeDirect;
        }
        this._send(fnOrText);
      }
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

/// Lists and ranks installed Agent scripts across custom user scripts, user-updated
/// overrides, and built-in bundled scripts matching an optional query or process hint.
pub fn search_agent_scripts(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    query: Option<&str>,
    process_hint: Option<&str>,
    limit: usize,
) -> Vec<AgentScriptEntry> {
    let mut entries = Vec::new();
    let mut roots: Vec<(PathBuf, bool)> = vec![(scripts_user_dir(app_data_dir), true)];
    if let Some((active_scripts_dir, source)) =
        resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::AgentScripts)
    {
        roots.push((active_scripts_dir, false));
        // If user has an override directory, also surface any built-in scripts not present
        // in the override directory so partial overrides never hide built-in scripts.
        if source == PackageInstallSource::UserOverride {
            if let Some(bundled) = super::engine_store::find_bundled_package_dir(
                resource_dirs,
                EnginePackageId::AgentScripts,
            ) {
                roots.push((bundled, false));
            }
        }
    }

    let q_lower = query.unwrap_or("").trim().to_ascii_lowercase();
    let hint_lower = process_hint.unwrap_or("").trim().to_ascii_lowercase();
    let hint_stem = hint_lower.strip_suffix(".exe").unwrap_or(&hint_lower);
    let mut seen_names = HashSet::new();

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
            if !custom && !seen_names.insert(lower_name.clone()) {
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

/// Extracts relative `require('./foo.js')` / `require("./bar")` specifiers from JS source.
fn extract_relative_requires(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = source;
    while let Some(idx) = rest.find("require(") {
        let after = rest[idx + "require(".len()..].trim_start();
        let quote = after.chars().next();
        if let Some(q @ ('\'' | '"')) = quote {
            let inner = &after[1..];
            if let Some(end_idx) = inner.find(q) {
                let spec = inner[..end_idx].trim();
                if spec.starts_with("./") || spec.starts_with("../") {
                    out.push(spec.to_string());
                }
                rest = &inner[end_idx + 1..];
                continue;
            }
        }
        rest = &rest[idx + "require(".len()..];
    }
    out
}

/// Resolves a relative specifier like `./libRyujinx.js` against `base_dir`,
/// checking `.js`, `.cjs`, `.mjs`, and `.json` extension fallbacks (for example
/// `libYuzu.js` imports `./libRyujinx.js` while upstream stores `libRyujinx.cjs`).
fn resolve_sibling_module(base_dir: &Path, spec: &str) -> Option<(String, PathBuf)> {
    let clean = spec.trim_start_matches("./");
    if clean.contains("..") || clean.starts_with("libLoader") {
        return None;
    }
    let direct = base_dir.join(clean);
    let stem = clean
        .strip_suffix(".js")
        .or_else(|| clean.strip_suffix(".cjs"))
        .or_else(|| clean.strip_suffix(".mjs"))
        .unwrap_or(clean);

    let candidates = [
        (format!("./{clean}"), direct),
        (format!("./{stem}.js"), base_dir.join(format!("{stem}.js"))),
        (format!("./{stem}.cjs"), base_dir.join(format!("{stem}.cjs"))),
        (format!("./{stem}.mjs"), base_dir.join(format!("{stem}.mjs"))),
        (format!("./{stem}.json"), base_dir.join(format!("{stem}.json"))),
    ];
    for (_, cand) in candidates {
        if cand.is_file() {
            let canonical_key = format!(
                "./{}",
                cand.file_name()?.to_string_lossy()
            );
            return Some((canonical_key, cand));
        }
    }
    None
}

/// Composes a self-contained Frida script combining `FRIDA17_COMPAT_PRELUDE`,
/// an in-memory CommonJS `require()` registry for any referenced sibling `lib*.js`
/// helpers, and the target game script.
pub fn compose_frida_bundle(script_path: &Path) -> Result<String, String> {
    let body = std::fs::read_to_string(script_path)
        .map_err(|e| format!("Failed reading Agent script {}: {e}", script_path.display()))?;

    let mut modules: BTreeMap<String, (String, bool)> = BTreeMap::new();
    let mut aliases: BTreeMap<String, String> = BTreeMap::new();

    if let Some(base_dir) = script_path.parent() {
        let mut queue: VecDeque<String> = extract_relative_requires(&body).into_iter().collect();
        while let Some(spec) = queue.pop_front() {
            if aliases.contains_key(&spec) {
                continue;
            }
            if let Some((canonical_key, resolved_path)) = resolve_sibling_module(base_dir, &spec) {
                aliases.insert(spec.clone(), canonical_key.clone());
                if let std::collections::btree_map::Entry::Vacant(entry) =
                    modules.entry(canonical_key)
                {
                    if let Ok(mod_src) = std::fs::read_to_string(&resolved_path) {
                        let is_json = resolved_path
                            .extension()
                            .and_then(|e| e.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case("json"));
                        if !is_json {
                            for child_spec in extract_relative_requires(&mod_src) {
                                queue.push_back(child_spec);
                            }
                        }
                        entry.insert((mod_src, is_json));
                    }
                }
            }
        }
    }

    let mut bundle = String::with_capacity(FRIDA17_COMPAT_PRELUDE.len() + body.len() + 4096);
    bundle.push_str(FRIDA17_COMPAT_PRELUDE);
    bundle.push_str("\n(function () {\n  var __kyaruMods = Object.create(null);\n  var __kyaruAliases = ");
    let aliases_json = serde_json::to_string(&aliases).unwrap_or_else(|_| "{}".into());
    bundle.push_str(&aliases_json);
    bundle.push_str(";\n");

    for (key, (src, is_json)) in &modules {
        let key_lit = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".into());
        if *is_json {
            let json_text = serde_json::to_string(src).unwrap_or_else(|_| "\"{}\"".into());
            bundle.push_str(&format!(
                "  __kyaruMods[{key_lit}] = function (_exports, _require, module) {{ module.exports = JSON.parse({json_text}); }};\n"
            ));
        } else {
            bundle.push_str(&format!(
                "  __kyaruMods[{key_lit}] = function (exports, require, module, __filename, __dirname) {{\n{src}\n  }};\n"
            ));
        }
    }

    bundle.push_str(
        r#"  var __kyaruCache = Object.create(null);
  var __kyaruMainModule = { id: '<main>', filename: '<main>', path: '.', exports: {}, parent: null };
  function __kyaruMakeRequire(parentMod) {
    return function (spec) {
      var norm = typeof spec === 'string' && spec.indexOf('./') !== 0 && spec.indexOf('/') === -1
        ? ('./' + spec)
        : spec;
      var key = __kyaruAliases[spec] || __kyaruAliases[norm] || norm;
      if (!Object.prototype.hasOwnProperty.call(__kyaruMods, key)) {
        var stem = String(key).replace(/\.(c|m)?js$/i, '');
        if (Object.prototype.hasOwnProperty.call(__kyaruMods, stem + '.js')) key = stem + '.js';
        else if (Object.prototype.hasOwnProperty.call(__kyaruMods, stem + '.cjs')) key = stem + '.cjs';
        else if (Object.prototype.hasOwnProperty.call(__kyaruMods, stem + '.mjs')) key = stem + '.mjs';
      }
      if (Object.prototype.hasOwnProperty.call(__kyaruCache, key)) {
        return __kyaruCache[key].exports;
      }
      var factory = __kyaruMods[key];
      if (typeof factory !== 'function') {
        throw new Error('Cannot find bundled Agent module: ' + spec);
      }
      var mod = { id: key, filename: key, path: '.', exports: {}, parent: parentMod || __kyaruMainModule };
      __kyaruCache[key] = mod;
      factory.call(mod.exports, mod.exports, __kyaruMakeRequire(mod), mod, key, '.');
      return mod.exports;
    };
  }
  globalThis.require = __kyaruMakeRequire(__kyaruMainModule);
})();
"#,
    );

    bundle.push_str("\n// --- Target Script ---\n");
    bundle.push_str(&body);
    bundle.push('\n');
    Ok(bundle)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedAgentScript {
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub platform: Option<String>,
    pub custom: bool,
    pub matched_by: String,
}

/// Extracts known console Title IDs / disc serials from a window title:
/// - Nintendo Switch 16-hex Title IDs (`0100A3A00CC7E000`)
/// - PS Vita / PSP / PS2 / PS3 serials (`PCSG00291`, `ULJM05800`, `NPJH50505`, `SLPM65000`, `BLJM60000`)
pub fn extract_title_ids(text: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let upper = text.to_ascii_uppercase();
    // 16-hex Switch title IDs starting with 0100
    for token in upper.split(|c: char| !c.is_ascii_alphanumeric()) {
        let is_switch_id = token.len() == 16
            && token.starts_with("0100")
            && token.bytes().all(|b| b.is_ascii_hexdigit());
        let is_ps_serial = token.len() == 9
            && token[..4].bytes().all(|b| b.is_ascii_uppercase())
            && token[4..].bytes().all(|b| b.is_ascii_digit())
            && matches!(
                &token[..4],
                "PCSG"
                    | "PCSD"
                    | "PCSE"
                    | "PCSB"
                    | "ULJM"
                    | "ULJS"
                    | "NPJH"
                    | "UCJS"
                    | "SLPM"
                    | "SLPS"
                    | "BLJM"
                    | "BLJS"
                    | "NPJB"
            );
        if is_switch_id || is_ps_serial {
            ids.push(token.to_string());
        }
    }
    ids
}

fn normalize_title_key(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Automatically finds the best matching Agent script for a captured window
/// using console Title IDs / disc serials, emulator platform, or exact/strong
/// game title match across built-in `0xDC00/scripts` + custom user scripts.
pub fn match_agent_script_for_target(
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
    window_title: &str,
    app_name: Option<&str>,
    exe_name: Option<&str>,
    emulator_platform: Option<&str>,
) -> Option<MatchedAgentScript> {
    let all = search_agent_scripts(app_data_dir, resource_dirs, None, exe_name, 2000);
    if all.is_empty() {
        return None;
    }

    let title_ids = extract_title_ids(window_title);
    if !title_ids.is_empty() {
        for tid in &title_ids {
            let tid_lower = tid.to_ascii_lowercase();
            if let Some(hit) = all
                .iter()
                .find(|s| s.file_name.to_ascii_lowercase().contains(&tid_lower))
            {
                return Some(MatchedAgentScript {
                    path: hit.path.clone(),
                    file_name: hit.file_name.clone(),
                    title: hit.title.clone(),
                    platform: hit.platform.clone(),
                    custom: hit.custom,
                    matched_by: format!("title_id:{tid}"),
                });
            }
        }
    }

    let want_platform: Option<String> = emulator_platform.map(|p| {
        let lower = p.to_ascii_lowercase();
        match lower.as_str() {
            "ns" => "switch".to_string(),
            "psvita" | "vita" => "vita".to_string(),
            _ => lower,
        }
    });

    let norm_window = normalize_title_key(window_title);
    let norm_exe = exe_name
        .or(app_name)
        .map(|s| normalize_title_key(s.strip_suffix(".exe").unwrap_or(s)))
        .unwrap_or_default();

    let mut best: Option<(i32, &AgentScriptEntry, &'static str)> = None;
    for s in &all {
        if let Some(wp) = want_platform.as_deref() {
            if !s
                .platform
                .as_deref()
                .is_some_and(|p| p.eq_ignore_ascii_case(wp))
            {
                continue;
            }
        }
        let norm_script = normalize_title_key(&s.title);
        if norm_script.len() < 4 {
            continue;
        }
        let (mut score, reason) = if !norm_window.is_empty() && norm_window == norm_script {
            (200, "exact_title")
        } else if !norm_window.is_empty() && norm_window.contains(&norm_script) {
            (120 + (norm_script.len().min(30) as i32), "window_title")
        } else if !norm_exe.is_empty()
            && norm_exe.len() >= 4
            && (norm_script == norm_exe || norm_script.contains(&norm_exe))
        {
            (100, "exe_name")
        } else {
            continue;
        };
        if s.custom {
            score += 40;
        }
        if best.is_none_or(|(bs, _, _)| score > bs) {
            best = Some((score, s, reason));
        }
    }

    best.map(|(_, hit, reason)| MatchedAgentScript {
        path: hit.path.clone(),
        file_name: hit.file_name.clone(),
        title: hit.title.clone(),
        platform: hit.platform.clone(),
        custom: hit.custom,
        matched_by: reason.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::play::engine_store::package_dir;

    #[test]
    fn parses_agent_script_platform_and_ranks_layered_candidates() {
        let (plat, title) = parse_script_metadata("NS_0100123456789ABC_Tsukihime_Remake.js");
        assert_eq!(plat.as_deref(), Some("Switch"));
        assert_eq!(title, "Tsukihime Remake");

        let app_dir = tempfile::tempdir().expect("tempdir");
        let res_dir = tempfile::tempdir().expect("resdir");
        let bundled_scripts = res_dir.path().join("texthook").join("agent_scripts");
        std::fs::create_dir_all(&bundled_scripts).unwrap();
        std::fs::write(bundled_scripts.join("PC_Steam_SubaHibi.js"), "// bundled").unwrap();
        std::fs::write(bundled_scripts.join("NS_0100000000000001_Fate.js"), "// b").unwrap();
        std::fs::write(bundled_scripts.join("libLoader.js"), "// skip").unwrap();

        let res_vec = vec![res_dir.path().to_path_buf()];
        let hits = search_agent_scripts(
            app_dir.path(),
            &res_vec,
            Some("suba"),
            Some("SubaHibi.exe"),
            20,
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_name, "PC_Steam_SubaHibi.js");
        assert_eq!(hits[0].platform.as_deref(), Some("PC"));

        // User override replaces same-named built-in script while keeping non-overridden built-ins.
        let override_dir = package_dir(app_dir.path(), EnginePackageId::AgentScripts);
        std::fs::create_dir_all(&override_dir).unwrap();
        std::fs::write(override_dir.join("PC_Steam_SubaHibi.js"), "// override").unwrap();
        let all_hits = search_agent_scripts(app_dir.path(), &res_vec, None, None, 20);
        assert_eq!(all_hits.len(), 2);
        let suba = all_hits
            .iter()
            .find(|e| e.file_name == "PC_Steam_SubaHibi.js")
            .unwrap();
        assert!(suba.path.starts_with(override_dir.to_string_lossy().as_ref()));
    }

    #[test]
    fn composes_frida_bundle_with_transitive_cjs_sibling_modules() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("libRyujinx.cjs"),
            "module.exports = { setHook: function (cfg) { return cfg; } };",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("libYuzu.js"),
            "if (module.parent === null) throw 'bad';\nconst r = require('./libRyujinx.js');\nmodule.exports = r;",
        )
        .unwrap();
        let target = dir.path().join("NS_0100000000000001_Test.js");
        std::fs::write(
            &target,
            "const { setHook } = require('./libYuzu.js');\nconst h = trans.send(s => s, '200+');\nsetHook({ a: h.bind_(null, 1, 'main') });",
        )
        .unwrap();

        let bundle = compose_frida_bundle(&target).expect("compose bundle");
        assert!(bundle.contains("__kyaruMods[\"./libYuzu.js\"]"));
        assert!(bundle.contains("__kyaruMods[\"./libRyujinx.cjs\"]"));
        assert!(bundle.contains("Function.prototype, 'bind_'"));
        assert!(bundle.contains("readUtf32StringLE"));
    }
}

