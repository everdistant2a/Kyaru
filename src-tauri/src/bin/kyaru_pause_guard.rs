//! Standalone out-of-process EOF watchdog helper binary for crash-safe game
//! pause. Automatically discovered by Cargo (`CARGO_BIN_EXE_kyaru_pause_guard`)
//! and also mirrored by `kyaru --kyaru-pause-guard` in bundled desktop builds.

use std::process::ExitCode;

fn main() -> ExitCode {
    kyaru_lib::play::game_pause::guard::run_pause_guard_stdio()
}
