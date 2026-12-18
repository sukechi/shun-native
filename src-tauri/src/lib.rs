mod files;
mod settings;

use files::RecvState;
use serde_json::{json, Value};
use settings::Settings;
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

pub struct AppState {
    settings: Mutex<Settings>,
    config_dir: PathBuf,
    log_path: PathBuf,
    recv: Mutex<HashMap<String, RecvState>>,
    recv_counter: AtomicU64,
    quitting: AtomicBool,
    pending_paths: Mutex<Vec<String>>,
    /// Set once the frontend has collected its startup paths. Before that,
    /// drops are only queued (never emitted), so a path is delivered exactly
    /// once: either via take_pending_paths or via the drop-paths event.
    frontend_ready: AtomicBool,
    pause_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

const LOG_MAX_BYTES: u64 = 1024 * 1024;

fn log_line(path: &PathBuf, message: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Keep the log bounded: one rotated generation (.old) is enough.
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > LOG_MAX_BYTES {
            let _ = std::fs::rename(path, path.with_extension("log.old"));
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{}] {}", now_secs(), message);
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn open_folder(path: &str) {
    if path.is_empty() {
        return;
    }
    let _ = std::fs::create_dir_all(path);
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(path).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(path).spawn();
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(path).spawn();
    }
}

fn setup_complete(settings: &Settings) -> bool {
    !settings.device_name.trim().is_empty() && !settings.save_folder.trim().is_empty()
}

/// Argument the autostart registration passes so a login launch can be
/// told apart from a manual launch.
const AUTOSTART_ARG: &str = "--autostart";

fn is_autostart_launch(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| a == AUTOSTART_ARG)
}

/// Window visibility decision (mirrors protocol.js launchDecision):
/// - Autostart (login) launch: stay in the tray, never open the window.
/// - Drop (existing paths in argv): never show the window when setup is
///   complete; the resident process queues/sends silently and reports via
///   toast/tray. Only an unfinished first-run setup may show it.
/// - Plain manual launch (no paths): open the window as before.
fn should_show_window(has_paths: bool, setup_done: bool, autostart: bool) -> bool {
    if autostart {
        false
    } else if has_paths {
        !setup_done
    } else {
        true
    }
}

fn existing_paths_from_args(args: &[String]) -> Vec<String> {
    args.iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .filter(|a| PathBuf::from(a).exists())
        .cloned()
        .collect()
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: Settings) -> Result<(), String> {
    settings::save_settings(&state.config_dir, &settings)?;
    *state.settings.lock().unwrap() = settings;
    Ok(())
}

fn data_paths_value(state: &AppState) -> Value {
    json!({
        "configDir": state.config_dir.to_string_lossy().to_string(),
        "settingsPath": settings::settings_path(&state.config_dir).to_string_lossy().to_string(),
        "logPath": state.log_path.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn get_data_paths(state: State<'_, AppState>) -> Value {
    data_paths_value(&state)
}

/// Reset this app's own data (settings + pairing) without uninstalling.
/// Received files in the save folder are deliberately left untouched.
#[tauri::command(async)]
fn clear_settings_data(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    // Stop any in-flight receives so a reset cannot leave a half-written
    // temporary file behind in the old save folder.
    let drained: Vec<RecvState> = state
        .recv
        .lock()
        .unwrap()
        .drain()
        .map(|(_, v)| v)
        .collect();
    for st in drained {
        let RecvState {
            file, temp_path, ..
        } = st;
        drop(file);
        let _ = std::fs::remove_file(&temp_path);
    }
    state.pending_paths.lock().unwrap().clear();

    // A reset PC should not keep launching the app at login until the
    // first-run setup is completed again.
    use tauri_plugin_autostart::ManagerExt;
    let autostart_disabled = app.autolaunch().disable().is_ok();

    let reset = settings::clear_settings(&state.config_dir)?;
    *state.settings.lock().unwrap() = reset.clone();
    if let Some(item) = state.pause_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(false);
    }
    log_line(&state.log_path, "設定データを削除しました（保存フォルダ内のファイルは残しています）");
    Ok(json!({
        "settings": reset,
        "dataPaths": data_paths_value(&state),
        "autostartDisabled": autostart_disabled,
    }))
}

// `async` commands run off the main thread: blocking dialogs and large
// file I/O must not freeze the window / tray.
#[tauri::command(async)]
fn pick_save_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().blocking_pick_folder()?;
    match picked {
        tauri_plugin_dialog::FilePath::Path(p) => Some(p.to_string_lossy().to_string()),
        _ => None,
    }
}

#[tauri::command(async)]
fn pick_files(app: AppHandle) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;
    match app.dialog().file().blocking_pick_files() {
        Some(list) => list
            .into_iter()
            .filter_map(|fp| match fp {
                tauri_plugin_dialog::FilePath::Path(p) => Some(p.to_string_lossy().to_string()),
                _ => None,
            })
            .collect(),
        None => Vec::new(),
    }
}

#[tauri::command(async)]
fn expand_paths(paths: Vec<String>) -> Vec<String> {
    files::expand_paths(&paths)
}

#[tauri::command(async)]
fn file_info(path: String) -> Result<Value, String> {
    let p = PathBuf::from(&path);
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("ファイルではありません".to_string());
    }
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let sha256 = files::sha256_of_file(&p)?;
    Ok(json!({
        "name": name,
        "size": meta.len(),
        "sha256": sha256,
        "type": files::guess_mime(&p),
    }))
}

#[tauri::command(async)]
fn read_chunk(path: String, offset: u64, length: usize) -> Result<tauri::ipc::Response, String> {
    let bytes = files::read_chunk(&PathBuf::from(&path), offset, length)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command(async)]
fn recv_begin(state: State<'_, AppState>, name: String) -> Result<String, String> {
    let save_folder = state.settings.lock().unwrap().save_folder.clone();
    if save_folder.is_empty() {
        return Err("保存先フォルダが設定されていません".to_string());
    }
    let dir = PathBuf::from(&save_folder);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = format!(
        "{}-{}-{}",
        std::process::id(),
        now_secs(),
        state.recv_counter.fetch_add(1, Ordering::SeqCst)
    );
    let temp_path = dir.join(format!(".shun-recv-{}.part", id));
    let file = std::fs::File::create(&temp_path).map_err(|e| e.to_string())?;
    let save_name = files::sanitize_file_name(&name);
    state.recv.lock().unwrap().insert(
        id.clone(),
        RecvState {
            file,
            hasher: sha2::Sha256::default(),
            received: 0,
            temp_path,
            save_name,
        },
    );
    Ok(id)
}

#[tauri::command(async)]
fn recv_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let recv_id = request
        .headers()
        .get("x-recv-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        tauri::ipc::InvokeBody::Json(_) => return Err("raw body required".to_string()),
    };
    let mut map = state.recv.lock().unwrap();
    let st = map
        .get_mut(&recv_id)
        .ok_or_else(|| "受信セッションが見つかりません".to_string())?;
    st.write(&bytes)
}

#[tauri::command(async)]
fn recv_finish(
    state: State<'_, AppState>,
    recv_id: String,
    expected_sha256: String,
    declared_size: u64,
) -> Result<Value, String> {
    let st = state
        .recv
        .lock()
        .unwrap()
        .remove(&recv_id)
        .ok_or_else(|| "受信セッションが見つかりません".to_string())?;
    let RecvState {
        mut file,
        hasher,
        received,
        temp_path,
        save_name,
    } = st;
    file.flush().map_err(|e| e.to_string())?;
    drop(file);
    use sha2::Digest;
    let sha256 = files::hex(&hasher.finalize());
    let expected = expected_sha256.trim().to_lowercase();
    let hash_ok = if expected.is_empty() {
        Value::Null
    } else {
        Value::Bool(sha256 == expected)
    };
    let size_ok = received == declared_size;
    if !size_ok || hash_ok == Value::Bool(false) {
        let _ = std::fs::remove_file(&temp_path);
        return Ok(json!({
            "savedName": "",
            "hashOk": hash_ok,
            "sha256": sha256,
            "received": received,
        }));
    }
    let dir = temp_path
        .parent()
        .ok_or_else(|| "保存先フォルダが分かりません".to_string())?
        .to_path_buf();
    let final_path = files::unique_path(&dir, &save_name)?;
    // unique_path reserved final_path with an empty placeholder; rename
    // replaces it. On failure drop both so nothing is left behind.
    if let Err(e) = std::fs::rename(&temp_path, &final_path) {
        let _ = std::fs::remove_file(&temp_path);
        let _ = std::fs::remove_file(&final_path);
        return Err(e.to_string());
    }
    let saved_name = final_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or(save_name);
    Ok(json!({
        "savedName": saved_name,
        "hashOk": hash_ok,
        "sha256": sha256,
        "received": received,
    }))
}

#[tauri::command]
fn recv_abort(state: State<'_, AppState>, recv_id: String) {
    if let Some(st) = state.recv.lock().unwrap().remove(&recv_id) {
        let RecvState { file, temp_path, .. } = st;
        drop(file);
        let _ = std::fs::remove_file(&temp_path);
    }
}

#[tauri::command]
fn open_save_folder(state: State<'_, AppState>) -> Result<(), String> {
    let folder = state.settings.lock().unwrap().save_folder.clone();
    if folder.is_empty() {
        return Err("保存先フォルダが設定されていません".to_string());
    }
    open_folder(&folder);
    Ok(())
}

#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_tray_status(app: AppHandle, status: String, tooltip: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let bytes: &[u8] = match status.as_str() {
            "online" => include_bytes!("../icons/tray-online.png"),
            "busy" => include_bytes!("../icons/tray-busy.png"),
            _ => include_bytes!("../icons/tray-offline.png"),
        };
        let icon = tauri::image::Image::from_bytes(bytes).map_err(|e| e.to_string())?;
        tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
        tray.set_tooltip(Some(tooltip)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| e.to_string())
    } else {
        manager.disable().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn show_window(app: AppHandle) {
    show_main_window(&app);
}

#[tauri::command]
fn app_log(state: State<'_, AppState>, message: String) {
    // One line per entry, bounded length (the message comes from the UI /
    // peers' names, so never let it forge extra log lines or flood the disk).
    let clean: String = message
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(500)
        .collect();
    log_line(&state.log_path, &clean);
}

#[tauri::command]
fn take_pending_paths(state: State<'_, AppState>) -> Vec<String> {
    let mut pending = state.pending_paths.lock().unwrap();
    let out = pending.clone();
    pending.clear();
    // From now on drops are delivered by the drop-paths event only.
    state.frontend_ready.store(true, Ordering::SeqCst);
    out
}

fn build_tray(app: &AppHandle, paused: bool) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "ウィンドウを開く", true, None::<&str>)?;
    let folder_item = MenuItem::with_id(app, "folder", "保存フォルダを開く", true, None::<&str>)?;
    let pause_item = CheckMenuItem::with_id(app, "pause", "受信を一時停止", true, paused, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &folder_item, &pause_item, &quit_item])?;
    if let Some(state) = app.try_state::<AppState>() {
        *state.pause_item.lock().unwrap() = Some(pause_item);
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-offline.png"))?;
    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("シュン転送")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "folder" => {
                if let Some(state) = app.try_state::<AppState>() {
                    let folder = state.settings.lock().unwrap().save_folder.clone();
                    open_folder(&folder);
                }
            }
            "pause" => {
                if let Some(state) = app.try_state::<AppState>() {
                    let paused = {
                        let mut s = state.settings.lock().unwrap();
                        s.paused = !s.paused;
                        s.paused
                    };
                    let snapshot = state.settings.lock().unwrap().clone();
                    let _ = settings::save_settings(&state.config_dir, &snapshot);
                    if let Some(item) = state.pause_item.lock().unwrap().as_ref() {
                        let _ = item.set_checked(paused);
                    }
                    let _ = app.emit("tray-pause-changed", json!({ "paused": paused }));
                }
            }
            "quit" => {
                if let Some(state) = app.try_state::<AppState>() {
                    state.quitting.store(true, Ordering::SeqCst);
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Desktop-icon drop: hand the paths to the resident process and
            // send silently. The window is NOT shown (progress/result go to
            // Windows notifications + tray). Only a plain relaunch with no
            // paths brings the window up.
            let paths = existing_paths_from_args(&argv);
            if !paths.is_empty() {
                // Deliver each drop exactly once: queue it until the frontend
                // has collected its startup paths, then emit it as an event.
                let mut emit_now = true;
                if let Some(state) = app.try_state::<AppState>() {
                    let mut pending = state.pending_paths.lock().unwrap();
                    if !state.frontend_ready.load(Ordering::SeqCst) {
                        pending.extend(paths.clone());
                        emit_now = false;
                    }
                    drop(pending);
                    log_line(
                        &state.log_path,
                        &format!("アイコンへのドロップを受け取りました（{}件、ウィンドウは開きません）", paths.len()),
                    );
                }
                if emit_now {
                    let _ = app.emit("drop-paths", json!({ "paths": paths }));
                }
                // Only an unfinished first-run setup may surface the window
                // on a drop (same decision as a cold start).
                let setup_done = app
                    .try_state::<AppState>()
                    .map(|state| setup_complete(&state.settings.lock().unwrap()))
                    .unwrap_or(true);
                if should_show_window(true, setup_done, false) {
                    show_main_window(app);
                }
            } else if !is_autostart_launch(&argv) {
                // Plain relaunch brings the window up; an autostart
                // relaunch stays in the tray.
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let log_dir = app.path().app_log_dir()?;
            let log_path = log_dir.join("shun-transfer.log");
            let _ = LOG_PATH.set(log_path.clone());
            std::panic::set_hook(Box::new(|info| {
                if let Some(path) = LOG_PATH.get() {
                    log_line(path, &format!("panic: {}", info));
                }
            }));
            let settings = settings::load_settings(&config_dir);
            let paused = settings.paused;
            let setup_done = setup_complete(&settings);
            let args: Vec<String> = std::env::args().collect();
            let pending = existing_paths_from_args(&args);
            let autostart = is_autostart_launch(&args);
            let show_window = should_show_window(!pending.is_empty(), setup_done, autostart);
            // Leftover temp files from a crash / forced quit mid-receive.
            files::cleanup_orphan_parts(std::path::Path::new(&settings.save_folder));
            app.manage(AppState {
                settings: Mutex::new(settings),
                config_dir,
                log_path: log_path.clone(),
                recv: Mutex::new(HashMap::new()),
                recv_counter: AtomicU64::new(0),
                quitting: AtomicBool::new(false),
                pending_paths: Mutex::new(pending),
                frontend_ready: AtomicBool::new(false),
                pause_item: Mutex::new(None),
            });
            build_tray(app.handle(), paused)?;
            // The window starts hidden (tauri.conf.json visible:false) so a
            // drop on the icon while the app was not running stays in the
            // tray and sends silently, and an autostart (login) launch
            // stays in the tray too. Plain manual launches show it here.
            if show_window {
                show_main_window(app.handle());
            }
            log_line(&log_path, "シュン転送を起動しました");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let quitting = window
                    .app_handle()
                    .try_state::<AppState>()
                    .map(|s| s.quitting.load(Ordering::SeqCst))
                    .unwrap_or(false);
                if !quitting {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            get_data_paths,
            clear_settings_data,
            pick_save_folder,
            pick_files,
            expand_paths,
            file_info,
            read_chunk,
            recv_begin,
            recv_write,
            recv_finish,
            recv_abort,
            open_save_folder,
            notify,
            set_tray_status,
            set_autostart,
            get_autostart,
            show_window,
            app_log,
            take_pending_paths
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drop_never_shows_window_when_setup_complete() {
        assert!(!should_show_window(true, true, false));
    }

    #[test]
    fn drop_shows_setup_only_when_unfinished() {
        assert!(should_show_window(true, false, false));
    }

    #[test]
    fn plain_launch_shows_window() {
        assert!(should_show_window(false, true, false));
        assert!(should_show_window(false, false, false));
    }

    #[test]
    fn autostart_launch_stays_in_tray() {
        assert!(!should_show_window(false, true, true));
        assert!(!should_show_window(false, false, true));
        assert!(!should_show_window(true, true, true));
        let args = vec!["shun-transfer.exe".to_string(), "--autostart".to_string()];
        assert!(is_autostart_launch(&args));
        let args = vec!["shun-transfer.exe".to_string()];
        assert!(!is_autostart_launch(&args));
        // The flag is filtered out of drop paths.
        assert!(existing_paths_from_args(&vec![
            "shun-transfer.exe".to_string(),
            "--autostart".to_string(),
        ])
        .is_empty());
    }

    #[test]
    fn setup_complete_needs_name_and_folder() {
        let mut s = Settings::default();
        assert!(!setup_complete(&s));
        s.device_name = "編集PC".into();
        assert!(!setup_complete(&s));
        s.save_folder = "C:\\Users\\x\\シュン転送".into();
        assert!(setup_complete(&s));
    }

    #[test]
    fn existing_paths_filters_flags_and_missing_files() {
        let dir = std::env::temp_dir().join(format!("shun-native-args-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("素材.mov");
        std::fs::write(&file, b"x").unwrap();
        let args = vec![
            "shun-transfer.exe".to_string(),
            "--flag".to_string(),
            file.to_string_lossy().to_string(),
            dir.join("missing.mov").to_string_lossy().to_string(),
        ];
        let paths = existing_paths_from_args(&args);
        assert_eq!(paths.len(), 1);
        assert!(paths[0].ends_with("素材.mov"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
