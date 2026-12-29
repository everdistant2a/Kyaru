//! Windows/Wine DLL injection (`CreateRemoteThread(LoadLibraryW)`) and
//! content-hashed DLL staging so running games never file-lock Kyaru updates.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, WAIT_OBJECT_0};
use windows_sys::Win32::System::Diagnostics::Debug::WriteProcessMemory;
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Memory::{
    VirtualAllocEx, VirtualFreeEx, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE, PAGE_READWRITE,
};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::System::Threading::{
    CreateRemoteThread, GetExitCodeThread, OpenProcess, WaitForSingleObject,
    PROCESS_CREATE_THREAD, PROCESS_QUERY_INFORMATION, PROCESS_VM_OPERATION, PROCESS_VM_READ,
    PROCESS_VM_WRITE,
};

use crate::protocol::imports_named_dll;

pub fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

struct OwnedHandle(*mut c_void);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// Copies `dll` into `<staging_root>/bin/<fnv1a64>/<filename>` so updating or
/// replacing engine files never collides with Windows DLL file locks.
pub fn stage_dll_copy(dll: &Path, staging_root: &Path) -> Result<PathBuf, String> {
    let bytes = std::fs::read(dll).map_err(|e| format!("read {}: {e}", dll.display()))?;
    let hash = bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |acc, &b| {
        (acc ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    let file_name = dll.file_name().ok_or("DLL path has no file name")?;
    let dir = staging_root.join("bin").join(format!("{hash:016x}"));
    let target = dir.join(file_name);
    if target.is_file() {
        return Ok(target);
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    let tmp = dir.join(format!(
        "{}.tmp.{}",
        file_name.to_string_lossy(),
        std::process::id()
    ));
    std::fs::write(&tmp, &bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    if let Err(err) = std::fs::rename(&tmp, &target) {
        let _ = std::fs::remove_file(&tmp);
        if !target.is_file() {
            return Err(format!("stage {}: {err}", target.display()));
        }
    }
    Ok(target)
}

fn system_has_dll(name: &str) -> bool {
    let mut buf = [0u16; 512];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return false;
    }
    let dir = String::from_utf16_lossy(&buf[..len]);
    Path::new(&dir).join(name).is_file()
}

fn needed_wine_bcrypt_shim(dll: &Path) -> Option<PathBuf> {
    let shim = std::env::current_exe()
        .ok()?
        .with_file_name("bcryptprimitives.dll");
    if !shim.is_file() || system_has_dll("bcryptprimitives.dll") {
        return None;
    }
    let bytes = std::fs::read(dll).ok()?;
    imports_named_dll(&bytes, b"bcryptprimitives.dll").then_some(shim)
}

pub fn inject_dll_same_arch(pid: u32, dll: &Path) -> Result<(), String> {
    if let Some(shim) = needed_wine_bcrypt_shim(dll) {
        load_remote_dll(pid, &shim)
            .map_err(|e| format!("failed pre-loading Wine bcryptprimitives.dll shim: {e}"))?;
    }
    load_remote_dll(pid, dll)
}

fn load_remote_dll(pid: u32, dll: &Path) -> Result<(), String> {
    let wide_path = to_wide(&dll.to_string_lossy());
    let byte_len = wide_path.len() * std::mem::size_of::<u16>();

    unsafe {
        let proc_handle = OpenProcess(
            PROCESS_CREATE_THREAD
                | PROCESS_QUERY_INFORMATION
                | PROCESS_VM_OPERATION
                | PROCESS_VM_WRITE
                | PROCESS_VM_READ,
            0,
            pid,
        );
        if proc_handle.is_null() {
            return Err(format!(
                "OpenProcess({pid}) failed (Win32 error {})",
                GetLastError()
            ));
        }
        let proc_handle = OwnedHandle(proc_handle);

        let remote_buf = VirtualAllocEx(
            proc_handle.0,
            null(),
            byte_len,
            MEM_RESERVE | MEM_COMMIT,
            PAGE_READWRITE,
        );
        if remote_buf.is_null() {
            return Err(format!(
                "VirtualAllocEx({pid}) failed (Win32 error {})",
                GetLastError()
            ));
        }

        let mut thread_started = false;
        let mut thread_finished = false;
        let outcome = (|| -> Result<(), String> {
            let wrote = WriteProcessMemory(
                proc_handle.0,
                remote_buf,
                wide_path.as_ptr().cast(),
                byte_len,
                null_mut(),
            );
            if wrote == 0 {
                return Err(format!(
                    "WriteProcessMemory({pid}) failed (Win32 error {})",
                    GetLastError()
                ));
            }
            let kernel32 = GetModuleHandleW(to_wide("kernel32.dll").as_ptr());
            let load_lib = GetProcAddress(kernel32, c"LoadLibraryW".as_ptr().cast())
                .ok_or_else(|| "kernel32!LoadLibraryW not found".to_string())?;
            let start_fn: unsafe extern "system" fn(*mut c_void) -> u32 =
                std::mem::transmute(load_lib);
            let thread = CreateRemoteThread(
                proc_handle.0,
                null(),
                0,
                Some(start_fn),
                remote_buf,
                0,
                null_mut(),
            );
            if thread.is_null() {
                return Err(format!(
                    "CreateRemoteThread({pid}) failed (Win32 error {})",
                    GetLastError()
                ));
            }
            thread_started = true;
            let thread = OwnedHandle(thread);
            if WaitForSingleObject(thread.0, 60_000) != WAIT_OBJECT_0 {
                return Err(format!(
                    "Remote loader thread in PID {pid} timed out waiting for LoadLibraryW"
                ));
            }
            thread_finished = true;
            let mut exit_code = 0u32;
            GetExitCodeThread(thread.0, &mut exit_code);
            if exit_code == 0 {
                return Err(format!(
                    "LoadLibraryW returned NULL for {} in PID {pid}",
                    dll.display()
                ));
            }
            Ok(())
        })();

        // Only free the remote path page if the loader thread never started or has exited;
        // under Wine a delayed loader thread could otherwise read freed memory.
        if !thread_started || thread_finished {
            VirtualFreeEx(proc_handle.0, remote_buf, 0, MEM_RELEASE);
        }
        outcome
    }
}
