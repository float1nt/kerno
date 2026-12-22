#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if kerno_lib::cli::is_cli_invocation(&args) {
        let code = kerno_lib::cli::run_from_args(&args);
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    kerno_lib::run();
}
