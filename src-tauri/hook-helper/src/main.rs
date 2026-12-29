mod protocol;

#[cfg(windows)]
mod inject;
#[cfg(windows)]
mod luna;
#[cfg(windows)]
mod processes;

#[cfg(windows)]
fn run_windows() -> Result<(), String> {
    use std::io::BufRead;
    use std::path::Path;

    use serde_json::json;

    use crate::luna::LunaBridge;
    use crate::protocol::{
        emit_event, parse_command, parse_string_flag, parse_u32_flag, HelperCommand,
    };

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = args.first().map(String::as_str).unwrap_or("");
    match mode {
        "processes" => processes::emit_process_list(),
        "inject" => {
            let pid = args
                .get(1)
                .and_then(|s| s.parse::<u32>().ok())
                .ok_or("usage: kyaru-inject32 inject <pid> <dll_path>")?;
            let dll = args
                .get(2)
                .ok_or("usage: kyaru-inject32 inject <pid> <dll_path>")?;
            inject::inject_dll_same_arch(pid, Path::new(dll))
        }
        "luna" => {
            let dir = parse_string_flag(&args, "--dir")
                .ok_or("missing --dir <luna_engine_dir>")?;
            let flush_ms = parse_u32_flag(&args, "--flush-ms", 250);
            let codepage = parse_u32_flag(&args, "--codepage", 932);
            let bridge = LunaBridge::load(Path::new(&dir), flush_ms, codepage)?;
            emit_event(
                "ready",
                json!({ "engine": "luna", "flushMs": flush_ms, "codepage": codepage }),
            );

            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else {
                    break;
                };
                if line.trim().is_empty() {
                    continue;
                }
                match parse_command(&line) {
                    Ok(HelperCommand::ListProcesses) => {
                        if let Err(err) = processes::emit_process_list() {
                            emit_event("error", json!({ "message": err }));
                        }
                    }
                    Ok(HelperCommand::Attach {
                        pid,
                        bits,
                        pc_hooks,
                    }) => {
                        if let Err(err) = bridge.attach(pid, bits, pc_hooks) {
                            emit_event("error", json!({ "pid": pid, "message": err }));
                        }
                    }
                    Ok(HelperCommand::Detach { pid }) => {
                        if let Err(err) = bridge.detach(pid) {
                            emit_event("error", json!({ "pid": pid, "message": err }));
                        }
                    }
                    Ok(HelperCommand::InsertHcode { pid, code }) => {
                        if let Err(err) = bridge.insert_hcode(pid, &code) {
                            emit_event("error", json!({ "pid": pid, "message": err }));
                        }
                    }
                    Ok(HelperCommand::Configure { flush_ms, codepage }) => {
                        if let Err(err) = bridge.configure(flush_ms, codepage) {
                            emit_event("error", json!({ "message": err }));
                        }
                    }
                    Ok(HelperCommand::Shutdown) => break,
                    Err(err) => emit_event("error", json!({ "message": err })),
                }
            }
            Ok(())
        }
        _ => Err(
            "usage: kyaru-hook-helper [processes | inject <pid> <dll> | luna --dir <path>]"
                .into(),
        ),
    }
}

fn main() {
    #[cfg(windows)]
    {
        if let Err(err) = run_windows() {
            protocol::emit_event("error", serde_json::json!({ "message": err }));
            eprintln!("kyaru-hook-helper: {err}");
            std::process::exit(1);
        }
    }
    #[cfg(not(windows))]
    {
        eprintln!(
            "kyaru-hook-helper is a Windows/Wine helper binary; build with --target x86_64-pc-windows-gnu"
        );
        std::process::exit(2);
    }
}
