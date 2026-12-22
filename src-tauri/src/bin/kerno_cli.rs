fn main() {
    let args: Vec<String> = std::env::args().collect();
    let code = kerno_lib::cli::run_from_args(&args);
    if code != 0 {
        std::process::exit(code);
    }
}
