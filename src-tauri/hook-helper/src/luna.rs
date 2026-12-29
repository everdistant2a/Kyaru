//! Runtime dynamic bridge to `LunaHost64.dll` (downloaded on demand by Kyaru).
//!
//! Never linked at compile time; loaded from the user's downloaded engine
//! directory via `LOAD_WITH_ALTERED_SEARCH_PATH`.

use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use libloading::{Library, Symbol};
use serde_json::json;

use crate::inject::{inject_dll_same_arch, stage_dll_copy, to_wide};
use crate::processes::loaded_hook_modules;
use crate::protocol::{emit_event, PcHooksMode, ThreadId};

type OnConnect = unsafe extern "C" fn(u32);
type OnDisconnect = unsafe extern "C" fn(u32);
type OnCreate = unsafe extern "C" fn(i64, u32, u64, u64, u64, *const u16, *const u16);
type OnDestroy = unsafe extern "C" fn(i64);
type OnOutput = unsafe extern "C" fn(i64, *const u16, *const u16, *const u16);
type OnInfo = unsafe extern "C" fn(i32, *const u16);
type OnHookInsert = unsafe extern "C" fn(u32, u64, *const u16);
type OnEmbed = unsafe extern "C" fn(*const u16, *const c_void);
type OnI18n = unsafe extern "C" fn(*const u16) -> *const u16;
type OnEmuGame = unsafe extern "C" fn(*const u16, *const u16, *const u16);

type LunaStartFn = unsafe extern "C" fn(
    OnConnect,
    OnDisconnect,
    OnCreate,
    OnDestroy,
    OnOutput,
    OnInfo,
    OnHookInsert,
    OnEmbed,
    OnI18n,
    OnEmuGame,
);

#[derive(Default)]
struct SharedState {
    connected: HashMap<u32, Instant>,
    engine_detected: HashMap<u32, String>,
    threads: HashMap<i64, ThreadId>,
}

fn shared() -> std::sync::MutexGuard<'static, SharedState> {
    static STATE: OnceLock<Mutex<SharedState>> = OnceLock::new();
    STATE
        .get_or_init(|| Mutex::new(SharedState::default()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 && len < 65_536 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
}

unsafe extern "C" fn on_connect(pid: u32) {
    shared().connected.insert(pid, Instant::now());
    emit_event("connected", json!({ "pid": pid }));
}

unsafe extern "C" fn on_disconnect(pid: u32) {
    let mut s = shared();
    s.connected.remove(&pid);
    s.engine_detected.remove(&pid);
    emit_event("disconnected", json!({ "pid": pid }));
}

unsafe extern "C" fn on_create(
    handle: i64,
    pid: u32,
    addr: u64,
    ctx: u64,
    ctx2: u64,
    name: *const u16,
    hookcode: *const u16,
) {
    let tid = ThreadId {
        pid,
        addr,
        ctx,
        ctx2,
    };
    shared().threads.insert(handle, tid);
    emit_event(
        "thread",
        json!({
            "key": tid.key(),
            "pid": pid,
            "addr": format!("{addr:x}"),
            "ctx": ctx,
            "ctx2": ctx2,
            "ctxLow16": tid.ctx_low16(),
            "ctx2Low16": tid.ctx2_low16(),
            "name": wide_ptr_to_string(name),
            "hookcode": wide_ptr_to_string(hookcode),
        }),
    );
}

unsafe extern "C" fn on_destroy(handle: i64) {
    if let Some(tid) = shared().threads.remove(&handle) {
        emit_event(
            "thread_removed",
            json!({ "key": tid.key(), "pid": tid.pid }),
        );
    }
}

unsafe extern "C" fn on_output(
    handle: i64,
    _name: *const u16,
    _hookcode: *const u16,
    text: *const u16,
) {
    let tid = shared().threads.get(&handle).copied();
    let Some(tid) = tid else {
        return;
    };
    let line = wide_ptr_to_string(text);
    if line.is_empty() {
        return;
    }
    emit_event(
        "text",
        json!({
            "key": tid.key(),
            "pid": tid.pid,
            "text": line,
        }),
    );
}

unsafe extern "C" fn on_info(level: i32, text: *const u16) {
    let msg = wide_ptr_to_string(text);
    if msg.contains("Engine") || level == 2 {
        let mut s = shared();
        if let Some((&pid, _)) = s.connected.iter().max_by_key(|(_, ts)| **ts) {
            s.engine_detected.insert(pid, msg.clone());
        }
    }
    emit_event("info", json!({ "level": level, "text": msg }));
}

unsafe extern "C" fn on_hook_insert(pid: u32, addr: u64, hookcode: *const u16) {
    emit_event(
        "hook_inserted",
        json!({
            "pid": pid,
            "addr": format!("{addr:x}"),
            "hookcode": wide_ptr_to_string(hookcode),
        }),
    );
}

unsafe extern "C" fn on_embed(_text: *const u16, _ctx: *const c_void) {}

unsafe extern "C" fn on_i18n(_key: *const u16) -> *const u16 {
    std::ptr::null()
}

unsafe extern "C" fn on_emu_game(id: *const u16, title: *const u16, version: *const u16) {
    emit_event(
        "info",
        json!({
            "level": "emulator",
            "text": format!(
                "{} {} {}",
                wide_ptr_to_string(id),
                wide_ptr_to_string(title),
                wide_ptr_to_string(version)
            ),
        }),
    );
}

pub struct LunaBridge {
    library: Library,
    engine_dir: PathBuf,
    staging_root: PathBuf,
    flush_ms: Cell<u32>,
    codepage: Cell<u32>,
}

impl LunaBridge {
    pub fn load(engine_dir: &Path, flush_ms: u32, codepage: u32) -> Result<Self, String> {
        let host_dll = engine_dir.join("LunaHost64.dll");
        if !host_dll.is_file() {
            return Err(format!("{} not found", host_dll.display()));
        }
        // LOAD_WITH_ALTERED_SEARCH_PATH (0x0000_0008) resolves bundled VC++ runtimes beside LunaHost64.dll.
        let library: Library = unsafe {
            libloading::os::windows::Library::load_with_flags(&host_dll, 0x0000_0008)
        }
        .map_err(|e| format!("failed loading {}: {e}", host_dll.display()))?
        .into();

        let staging_root = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join("kyaru-hook");

        let bridge = Self {
            library,
            engine_dir: engine_dir.to_path_buf(),
            staging_root,
            flush_ms: Cell::new(flush_ms),
            codepage: Cell::new(codepage),
        };
        unsafe {
            let start: Symbol<LunaStartFn> = bridge.symbol(b"Luna_Start\0")?;
            start(
                on_connect,
                on_disconnect,
                on_create,
                on_destroy,
                on_output,
                on_info,
                on_hook_insert,
                on_embed,
                on_i18n,
                on_emu_game,
            );
        }
        bridge.apply_settings()?;
        Ok(bridge)
    }

    unsafe fn symbol<T>(&self, name: &[u8]) -> Result<Symbol<'_, T>, String> {
        self.library.get(name).map_err(|e| {
            format!(
                "LunaHost64.dll missing symbol {}: {e}",
                String::from_utf8_lossy(&name[..name.len().saturating_sub(1)])
            )
        })
    }

    pub fn apply_settings(&self) -> Result<(), String> {
        unsafe {
            let f: Symbol<unsafe extern "C" fn(i32, i32, i32, i32, bool)> =
                self.symbol(b"Luna_Settings\0")?;
            f(
                self.flush_ms.get() as i32,
                self.codepage.get() as i32,
                3000,
                100_000,
                false,
            );
        }
        Ok(())
    }

    pub fn configure(&self, flush_ms: Option<u32>, codepage: Option<u32>) -> Result<(), String> {
        if let Some(ms) = flush_ms.filter(|&v| v > 0) {
            self.flush_ms.set(ms);
        }
        if let Some(cp) = codepage.filter(|&v| v > 0) {
            self.codepage.set(cp);
        }
        self.apply_settings()
    }

    pub fn insert_hcode(&self, pid: u32, code: &str) -> Result<(), String> {
        let wide = to_wide(code.trim());
        unsafe {
            let f: Symbol<unsafe extern "C" fn(u32, *const u16)> =
                self.symbol(b"Luna_InsertHookCode\0")?;
            f(pid, wide.as_ptr());
        }
        Ok(())
    }

    pub fn insert_pc_hooks(&self, pid: u32) -> Result<(), String> {
        unsafe {
            let f: Symbol<unsafe extern "C" fn(u32, i32)> =
                self.symbol(b"Luna_InsertPCHooks\0")?;
            f(pid, 0);
            f(pid, 1);
        }
        Ok(())
    }

    pub fn detach(&self, pid: u32) -> Result<(), String> {
        unsafe {
            let f: Symbol<unsafe extern "C" fn(u32)> = self.symbol(b"Luna_DetachProcess\0")?;
            f(pid);
        }
        // Poll up to 2s so the hook DLL finishes unloading before the helper exits.
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if loaded_hook_modules(pid).is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        emit_event("detached", json!({ "pid": pid }));
        Ok(())
    }

    pub fn attach(&self, pid: u32, preferred_bits: u32, pc_hooks: PcHooksMode) -> Result<(), String> {
        let preloaded = loaded_hook_modules(pid);
        if !preloaded.is_empty() {
            emit_event(
                "preloaded_modules",
                json!({ "pid": pid, "modules": preloaded }),
            );
        }

        unsafe {
            let connect: Symbol<unsafe extern "C" fn(u32)> =
                self.symbol(b"Luna_ConnectProcess\0")?;
            connect(pid);
        }

        let need_inject_fn: Symbol<unsafe extern "C" fn(u32) -> bool> =
            unsafe { self.symbol(b"Luna_CheckIfNeedInject\0")? };
        let mut need_inject = unsafe { need_inject_fn(pid) };
        if !need_inject {
            let deadline = Instant::now() + Duration::from_secs(8);
            loop {
                if shared().connected.contains_key(&pid) {
                    emit_event(
                        "attached",
                        json!({ "pid": pid, "bits": preferred_bits, "reused": true }),
                    );
                    break;
                }
                if unsafe { need_inject_fn(pid) } {
                    need_inject = true;
                    break;
                }
                if Instant::now() >= deadline {
                    return Err(
                        "A hook DLL is already loaded in this process and did not reconnect; restart the game."
                            .into(),
                    );
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }

        if need_inject {
            let order = if preferred_bits == 32 {
                [32u32, 64u32]
            } else {
                [64u32, 32u32]
            };
            let mut errors = Vec::new();
            for bits in order {
                match self.inject_arch(pid, bits) {
                    Ok(()) if self.wait_connected(pid, Duration::from_secs(6)) => {
                        emit_event(
                            "attached",
                            json!({ "pid": pid, "bits": bits, "reused": false }),
                        );
                        errors.clear();
                        break;
                    }
                    Ok(()) => errors.push(format!("{bits}-bit DLL loaded but never connected")),
                    Err(err) => errors.push(format!("{bits}-bit: {err}")),
                }
            }
            if !errors.is_empty() {
                return Err(errors.join("; "));
            }
        }

        match pc_hooks {
            PcHooksMode::On => self.insert_pc_hooks(pid)?,
            PcHooksMode::Off => {}
            PcHooksMode::Auto => {
                std::thread::sleep(Duration::from_millis(1500));
                if !shared().engine_detected.contains_key(&pid) {
                    emit_event(
                        "info",
                        json!({ "level": 0, "text": "No engine signature detected; inserting generic PC hooks" }),
                    );
                    self.insert_pc_hooks(pid)?;
                }
            }
        }
        Ok(())
    }

    fn wait_connected(&self, pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if shared().connected.contains_key(&pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn inject_arch(&self, pid: u32, bits: u32) -> Result<(), String> {
        let dll_name = if bits == 32 {
            "LunaHook32.dll"
        } else {
            "LunaHook64.dll"
        };
        let src_dll = self.engine_dir.join(dll_name);
        if !src_dll.is_file() {
            return Err(format!("{} is missing", src_dll.display()));
        }
        let staged = stage_dll_copy(&src_dll, &self.staging_root)?;
        let self_bits = if cfg!(target_pointer_width = "32") {
            32
        } else {
            64
        };
        if bits == self_bits {
            inject_dll_same_arch(pid, &staged)
        } else if bits == 32 {
            let helper32 = std::env::current_exe()
                .map_err(|e| format!("current_exe failed: {e}"))?
                .with_file_name("kyaru-inject32.exe");
            if !helper32.is_file() {
                return Err(format!(
                    "32-bit injector helper {} is missing",
                    helper32.display()
                ));
            }
            let output = Command::new(&helper32)
                .args(["inject", &pid.to_string()])
                .arg(&staged)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .map_err(|e| format!("spawn {}: {e}", helper32.display()))?;
            if output.status.success() {
                Ok(())
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr);
                Err(format!(
                    "kyaru-inject32 exited {}: {}",
                    output.status,
                    stderr.trim()
                ))
            }
        } else {
            Err("32-bit helper cannot inject into a 64-bit process".into())
        }
    }
}
