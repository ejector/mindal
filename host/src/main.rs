//! `mindal-host`: holds one session's program and screen, so that both outlive Mindal.
use mindal_host::screen;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--version"] => println!("mindal-host {} (libghostty-vt {})", env!("CARGO_PKG_VERSION"), screen::library_version()),
        _ => {
            eprintln!("usage: mindal-host --version");
            std::process::exit(2);
        }
    }
}
