#[tauri::command]
fn is_desktop() -> bool {
    cfg!(desktop)
}

#[tauri::command]
fn read_local_sandbox_token(window: tauri::WebviewWindow) -> Option<String> {
    if window.label() != "main" {
        return None;
    }
    let path = std::env::home_dir()?.join(".config/hilbert-sandbox/ui.token");
    let info = path.symlink_metadata().ok()?;
    if !info.is_file() || info.len() > 4096 {
        return None;
    }
    let token = std::fs::read_to_string(path).ok()?.trim().to_owned();
    (!token.is_empty()).then_some(token)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            is_desktop,
            read_local_sandbox_token
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hilbert Sandbox");
}
