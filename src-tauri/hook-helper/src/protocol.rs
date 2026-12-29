#![cfg_attr(not(windows), allow(dead_code))]

//! Newline-delimited JSON protocol between Kyaru and `kyaru-hook-helper`.
//!
//! Pure cross-platform module so unit tests verify command parsing, thread key
//! formatting, and hook-module detection on Linux, macOS, and Windows alike.

use std::io::Write;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PcHooksMode {
    #[default]
    Auto,
    On,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum HelperCommand {
    ListProcesses,
    Attach {
        pid: u32,
        #[serde(default = "default_bits")]
        bits: u32,
        #[serde(default)]
        pc_hooks: PcHooksMode,
    },
    Detach {
        pid: u32,
    },
    InsertHcode {
        pid: u32,
        code: String,
    },
    Configure {
        #[serde(default)]
        flush_ms: Option<u32>,
        #[serde(default)]
        codepage: Option<u32>,
    },
    Shutdown,
}

fn default_bits() -> u32 {
    64
}

pub fn parse_command(raw: &str) -> Result<HelperCommand, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty command".into());
    }
    let cmd: HelperCommand =
        serde_json::from_str(trimmed).map_err(|e| format!("invalid command JSON: {e}"))?;
    match &cmd {
        HelperCommand::Attach { pid, .. } | HelperCommand::Detach { pid } if *pid == 0 => {
            return Err("pid must be non-zero".into());
        }
        HelperCommand::InsertHcode { pid, code } => {
            if *pid == 0 {
                return Err("pid must be non-zero".into());
            }
            if code.trim().is_empty() {
                return Err("hook code cannot be empty".into());
            }
        }
        _ => {}
    }
    Ok(cmd)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ThreadId {
    pub pid: u32,
    pub addr: u64,
    pub ctx: u64,
    pub ctx2: u64,
}

impl ThreadId {
    pub fn key(&self) -> String {
        format!("{}:{:x}:{:x}:{:x}", self.pid, self.addr, self.ctx, self.ctx2)
    }

    pub fn ctx_low16(&self) -> u16 {
        (self.ctx & 0xFFFF) as u16
    }

    pub fn ctx2_low16(&self) -> u16 {
        (self.ctx2 & 0xFFFF) as u16
    }
}

pub fn is_known_hook_module(file_name: &str) -> bool {
    let lower = file_name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "lunahook32.dll" | "lunahook64.dll" | "texthook.dll" | "ithvnhook.dll"
    )
}

pub fn parse_u32_flag(args: &[String], flag: &str, default: u32) -> u32 {
    args.windows(2)
        .find_map(|w| {
            if w[0] == flag {
                w[1].parse::<u32>().ok().filter(|&v| v > 0)
            } else {
                None
            }
        })
        .unwrap_or(default)
}

pub fn parse_string_flag(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find_map(|w| {
        if w[0] == flag && !w[1].trim().is_empty() {
            Some(w[1].clone())
        } else {
            None
        }
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn emit_event(event: &str, payload: Value) {
    static STDOUT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let lock = STDOUT_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut obj = match payload {
        Value::Object(map) => map,
        other => {
            let mut m = serde_json::Map::new();
            m.insert("data".into(), other);
            m
        }
    };
    obj.insert("event".into(), json!(event));
    if let Ok(line) = serde_json::to_string(&Value::Object(obj)) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

/// Checks if a binary buffer references a given ASCII DLL import name (case-insensitive).
pub fn imports_named_dll(bytes: &[u8], dll_name: &[u8]) -> bool {
    if dll_name.is_empty() || bytes.len() < dll_name.len() {
        return false;
    }
    bytes
        .windows(dll_name.len())
        .any(|w| w.eq_ignore_ascii_case(dll_name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_and_rejects_invalid_commands() {
        assert_eq!(
            parse_command(r#"{"cmd":"attach","pid":4242,"bits":32,"pc_hooks":"on"}"#).unwrap(),
            HelperCommand::Attach {
                pid: 4242,
                bits: 32,
                pc_hooks: PcHooksMode::On
            }
        );
        assert_eq!(
            parse_command(r#"{"cmd":"insert_hcode","pid":100,"code":"/HQN4@4CE90:game.exe"}"#)
                .unwrap(),
            HelperCommand::InsertHcode {
                pid: 100,
                code: "/HQN4@4CE90:game.exe".into()
            }
        );
        assert!(parse_command(r#"{"cmd":"attach","pid":0}"#).is_err());
        assert!(parse_command(r#"{"cmd":"insert_hcode","pid":100,"code":"   "}"#).is_err());
        assert!(parse_command(r#"{"cmd":"unknown"}"#).is_err());
    }

    #[test]
    fn formats_thread_key_and_aslr_low16() {
        let t = ThreadId {
            pid: 512,
            addr: 0x7ff6_a000,
            ctx: 0x0012_3456,
            ctx2: 0xabcd_00ef,
        };
        assert_eq!(t.key(), "512:7ff6a000:123456:abcd00ef");
        assert_eq!(t.ctx_low16(), 0x3456);
        assert_eq!(t.ctx2_low16(), 0x00ef);
    }

    #[test]
    fn detects_known_hook_modules_and_dll_imports() {
        assert!(is_known_hook_module("LunaHook64.dll"));
        assert!(is_known_hook_module("lunahook32.DLL"));
        assert!(is_known_hook_module("texthook.dll"));
        assert!(!is_known_hook_module("kernel32.dll"));

        assert!(imports_named_dll(
            b"\0KERNEL32.dll\0BCRYPTPRIMITIVES.DLL\0",
            b"bcryptprimitives.dll"
        ));
        assert!(!imports_named_dll(
            b"\0KERNEL32.dll\0bcrypt.dll\0",
            b"bcryptprimitives.dll"
        ));
    }

    #[test]
    fn parses_cli_flags_with_defaults() {
        let args: Vec<String> = vec![
            "luna".into(),
            "--dir".into(),
            "C:\\hooks".into(),
            "--flush-ms".into(),
            "250".into(),
            "--codepage".into(),
            "932".into(),
        ];
        assert_eq!(parse_string_flag(&args, "--dir").as_deref(), Some("C:\\hooks"));
        assert_eq!(parse_u32_flag(&args, "--flush-ms", 400), 250);
        assert_eq!(parse_u32_flag(&args, "--codepage", 932), 932);
        assert_eq!(parse_u32_flag(&args, "--missing", 123), 123);
    }
}
