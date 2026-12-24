fn main() {
    // A fresh checkout can run the development shell against the repository
    // venv before the standalone resources have been staged.
    if std::env::var("PROFILE").as_deref() == Ok("debug") {
        std::fs::create_dir_all("resources/bundle").expect("create development resource directory");
    }
    tauri_build::build()
}
