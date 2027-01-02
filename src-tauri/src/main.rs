#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    if let Some(code) = kyaru_lib::play::game_pause::guard::maybe_run_pause_guard_from_args() {
        return code;
    }
    kyaru_lib::run();
    std::process::ExitCode::SUCCESS
}
