//! Windows/Wine process listing and loaded hook-module inspection.

use std::ffi::c_void;

use serde_json::json;
use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::ProcessStatus::{
    EnumProcessModulesEx, GetModuleBaseNameW, LIST_MODULES_ALL,
};
use windows_sys::Win32::System::Threading::{
    IsWow64Process, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
};

use crate::protocol::{emit_event, is_known_hook_module};

fn process_details(pid: u32) -> (Option<String>, Option<u32>) {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return (None, None);
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let path = (QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0)
            .then(|| String::from_utf16_lossy(&buf[..len as usize]));
        let mut wow64 = 0i32;
        let bits = (IsWow64Process(handle, &mut wow64) != 0)
            .then_some(if wow64 != 0 { 32 } else { 64 });
        CloseHandle(handle);
        (path, bits)
    }
}

pub fn emit_process_list() -> Result<(), String> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return Err("CreateToolhelp32Snapshot failed".into());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut entry) != 0;
        while ok {
            let name_len = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..name_len]);
            let (path, bits) = process_details(entry.th32ProcessID);
            emit_event(
                "process",
                json!({
                    "pid": entry.th32ProcessID,
                    "parent": entry.th32ParentProcessID,
                    "name": name,
                    "path": path,
                    "bits": bits,
                }),
            );
            ok = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
    }
    Ok(())
}

/// Returns any known text-hook DLLs already loaded in `pid`.
pub fn loaded_hook_modules(pid: u32) -> Vec<String> {
    let mut found = Vec::new();
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
        if handle.is_null() {
            return found;
        }
        let mut modules: [*mut c_void; 512] = [std::ptr::null_mut(); 512];
        let mut needed = 0u32;
        let ok = EnumProcessModulesEx(
            handle,
            modules.as_mut_ptr(),
            (modules.len() * std::mem::size_of::<*mut c_void>()) as u32,
            &mut needed,
            LIST_MODULES_ALL,
        );
        if ok != 0 {
            let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(modules.len());
            let mut name_buf = [0u16; 260];
            for &module in &modules[..count] {
                let len = GetModuleBaseNameW(
                    handle,
                    module,
                    name_buf.as_mut_ptr(),
                    name_buf.len() as u32,
                ) as usize;
                if len > 0 {
                    let name = String::from_utf16_lossy(&name_buf[..len]);
                    if is_known_hook_module(&name)
                        && !found.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&name))
                    {
                        found.push(name);
                    }
                }
            }
        }
        CloseHandle(handle);
    }
    found
}
