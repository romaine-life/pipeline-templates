//! `manifest-check <file> <owner/repo>`: reads file as repo's manifest by at-update's own rules
//! (the at-app crate, which at-update parses every release's manifest with), as at-app.json
//! when its name ends .json and as at-app.toml otherwise (AU-11), printing the apps it
//! declares, or the refusal every PC's install would give, exiting 1.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, repo] = args.as_slice() else {
        eprintln!("usage: manifest-check <file> <owner/repo>");
        std::process::exit(2);
    };
    let (parse, name): (fn(&[u8], &str) -> Result<at_app::Manifest, at_app::Error>, _) =
        if file.to_ascii_lowercase().ends_with(".json") {
            (at_app::parse_json, at_app::JSON_FILE)
        } else {
            (at_app::parse, at_app::FILE)
        };
    let read = std::fs::read(file).map_err(|e| format!("{file}: {e}"));
    match read.and_then(|b| parse(&b, repo).map_err(|e| e.to_string())) {
        Ok(m) => {
            let names: Vec<String> = m.apps.unwrap_or_default().into_keys().collect();
            println!("{repo}: {name} reads as at-update installs it: {}", names.join(", "));
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
