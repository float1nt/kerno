#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "windows")]
fn attach_parent_console_if_available() {
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> i32;
    }
    // Windows GUI 子系统进程在终端以 CLI 模式启动时，主动挂回父控制台以输出 stdout/stderr
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if kerno_lib::cli::is_cli_invocation(&args) {
        #[cfg(target_os = "windows")]
        attach_parent_console_if_available();

        let code = kerno_lib::cli::run_from_args(&args);
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    kerno_lib::run();
}
