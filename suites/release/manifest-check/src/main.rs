//! `manifest-check <file> <owner/repo>`: reads file as repo's at-app.json by at-update's own
//! rules (the at-app crate, which at-update parses every release's manifest with), printing
//! the apps it declares, or the refusal every PC's install would give, exiting 1.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, repo] = args.as_slice() else {
        eprintln!("usage: manifest-check <file> <owner/repo>");
        std::process::exit(2);
    };
    let read = std::fs::read(file).map_err(|e| format!("{file}: {e}"));
    match read.and_then(|b| at_app::parse(&b, repo).map_err(|e| e.to_string())) {
        Ok(m) => {
            let names: Vec<String> = m.apps.unwrap_or_default().into_keys().collect();
            println!("{repo}: {} reads as at-update installs it: {}", at_app::FILE, names.join(", "));
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
