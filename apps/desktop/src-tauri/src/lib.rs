mod job;
mod worker;

use std::{
    env, io,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    sync::Mutex,
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};
use worker::{WorkerState, WorkerSupervisor};

struct Desktop {
    worker: WorkerSupervisor,
    supervisor: Mutex<Option<thread::JoinHandle<()>>>,
    reveal_pending: AtomicBool,
    last_maximized: AtomicBool,
}

fn normalize_explorer_path(path: &Path) -> PathBuf {
    let resolved = std::fs::canonicalize(path)
        .or_else(|_| std::path::absolute(path))
        .unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('/', "\\");
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = text.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        PathBuf::from(text)
    }
}

impl Desktop {
    fn open_vault(&self) -> io::Result<()> {
        let path = self.worker.vault()?;
        std::fs::create_dir_all(&path)?;
        let explorer_path = normalize_explorer_path(&path);
        Command::new("explorer.exe").arg(explorer_path).spawn()?;
        Ok(())
    }

    fn open_logs(&self) -> io::Result<()> {
        self.worker.open_log()?;
        let path = &self.worker.log_path;
        let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        // SAFETY: wide is terminated and valid through ShellExecuteW.
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                wide.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            Command::new("notepad.exe").arg(path).spawn()?;
        }
        Ok(())
    }
}

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

fn set_autostart(enabled: bool) -> io::Result<()> {
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN_KEY)?;
    if enabled {
        key.set_value(
            "KeepSpace",
            &format!("\"{}\" --background", env::current_exe()?.display()),
        )
    } else {
        match key.delete_value("KeepSpace") {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }
}

fn autostart_enabled() -> io::Result<bool> {
    let enabled = match RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_KEY)
        .and_then(|key| key.get_value::<String, _>("KeepSpace"))
    {
        Ok(command) => !command.trim().is_empty(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(err) => return Err(err),
    };
    if let Some(base) = env::var_os("APPDATA") {
        let legacy =
            PathBuf::from(base).join("Microsoft/Windows/Start Menu/Programs/Startup/KeepSpace.lnk");
        if legacy.is_file() {
            if !enabled {
                set_autostart(true)?;
            }
            std::fs::remove_file(legacy)?;
            return Ok(true);
        }
    }
    Ok(enabled)
}

fn allowed_navigation(url: &Url, dev: Option<&Url>) -> bool {
    (matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
        && url.port().is_none())
        || dev.is_some_and(|origin| origin.origin() == url.origin())
}

fn show_main(app: &AppHandle, pairing: bool) -> tauri::Result<()> {
    if app
        .try_state::<Desktop>()
        .is_some_and(|d| d.worker.is_quitting())
    {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("main") {
        window
            .state::<Desktop>()
            .reveal_pending
            .store(false, Ordering::Release);
        window.unminimize()?;
        window.show()?;
        window.set_focus()?;
        if pairing {
            window.eval(
                "window.__KS_OPEN_PAIRING__ = true; window.dispatchEvent(new CustomEvent('ks:open-pairing'));",
            )?;
        }
    }
    Ok(())
}

fn begin_quit(app: &AppHandle, desktop: &Desktop) {
    desktop.reveal_pending.store(false, Ordering::Release);
    if let Some(window) = app.get_webview_window("main") {
        if let Err(err) = window.hide() {
            desktop.worker.report(err);
        }
    }
    if let Some(tray) = app.tray_by_id("keepspace") {
        if let Err(err) = tray.set_tooltip(Some("KeepSpace · 正在安全关闭…")) {
            desktop.worker.report(err);
        }
    }
    desktop.worker.quit();
}

fn reveal_once(window: &WebviewWindow) -> tauri::Result<()> {
    // The ready event and fallback race only once. Never undo a subsequent hide.
    let state = window.state::<Desktop>();
    if state.reveal_pending.swap(false, Ordering::AcqRel) {
        if let Err(err) = window.show() {
            state.reveal_pending.store(true, Ordering::Release);
            return Err(err);
        }
        window.set_focus()?;
    }
    Ok(())
}

#[tauri::command]
fn desktop_window_ready(window: WebviewWindow) -> tauri::Result<()> {
    reveal_once(&window)
}

#[tauri::command]
fn desktop_worker_url(state: State<'_, Desktop>) -> String {
    format!("http://127.0.0.1:{}", state.worker.port)
}

#[tauri::command]
fn desktop_window_minimize(window: WebviewWindow) -> tauri::Result<()> {
    window.minimize()
}

#[tauri::command]
fn desktop_window_toggle_maximize(window: WebviewWindow) -> tauri::Result<bool> {
    let maximized = window.is_maximized()?;
    if maximized {
        window.unmaximize()?;
    } else {
        window.maximize()?;
    }
    Ok(!maximized)
}

#[tauri::command]
fn desktop_window_is_maximized(window: WebviewWindow) -> tauri::Result<bool> {
    window.is_maximized()
}

#[tauri::command]
fn desktop_window_hide(window: WebviewWindow) -> tauri::Result<()> {
    window
        .state::<Desktop>()
        .reveal_pending
        .store(false, Ordering::Release);
    window.hide()
}

#[tauri::command]
fn desktop_window_start_dragging(window: WebviewWindow) -> tauri::Result<()> {
    window.start_dragging()
}

#[tauri::command]
fn desktop_worker_state(state: State<'_, Desktop>) -> WorkerState {
    state.worker.state()
}

#[tauri::command]
fn desktop_restart_worker(state: State<'_, Desktop>) -> Result<(), String> {
    state.worker.restart().map_err(|err| err.to_string())
}

fn worker_tooltip(message: &str) -> String {
    // Windows allows 127 UTF-16 code units plus the terminator. Keep complete
    // characters even when a startup progress message contains emoji.
    let first_line = message.lines().next().unwrap_or_default();
    format!(
        "KeepSpace · {}",
        first_line.chars().take(57).collect::<String>()
    )
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, title: &str| MenuItem::with_id(app, id, title, true, None::<&str>);
    let open = item("open", "打开 KeepSpace")?;
    let pairing = item("pairing", "手机配对与出门远程")?;
    let restart = item("restart", "重启算力节点或重连外部节点")?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机静默自启",
        true,
        autostart_enabled().unwrap_or_else(|err| {
            app.state::<Desktop>().worker.report(err);
            false
        }),
        None::<&str>,
    )?;
    let vault = item("vault", "打开空间目录 (Vault)")?;
    let logs = item("logs", "查看运行日志")?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = item("quit", "退出 KeepSpace")?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &pairing, &restart, &autostart, &vault, &logs, &separator, &quit,
        ],
    )?;

    TrayIconBuilder::with_id("keepspace")
        .icon(
            app.default_window_icon()
                .expect("Missing KeepSpace icon")
                .clone(),
        )
        .tooltip("KeepSpace · 3D 空间相册")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            let desktop = app.state::<Desktop>();
            let result = match event.id.as_ref() {
                "open" | "pairing" => {
                    show_main(app, event.id.as_ref() == "pairing").map_err(io::Error::other)
                }
                "autostart" => {
                    let result = autostart_enabled().and_then(|enabled| set_autostart(!enabled));
                    let checked = autostart_enabled().unwrap_or(false);
                    if let Err(err) = autostart.set_checked(checked) {
                        desktop.worker.report(err);
                    }
                    result
                }
                "restart" => {
                    let result = desktop.worker.restart();
                    if let Err(err) = &result {
                        if let Some(tray) = app.tray_by_id("keepspace") {
                            if let Err(err) =
                                tray.set_tooltip(Some(worker_tooltip(&err.to_string())))
                            {
                                desktop.worker.report(err);
                            }
                        }
                    }
                    result
                }
                "vault" => {
                    let app = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let desktop = app.state::<Desktop>();
                        if let Err(err) = desktop.open_vault() {
                            desktop.worker.report(err);
                        }
                    });
                    Ok(())
                }
                "logs" => {
                    let app = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let desktop = app.state::<Desktop>();
                        if let Err(err) = desktop.open_logs() {
                            desktop.worker.report(err);
                        }
                    });
                    Ok(())
                }
                "quit" => {
                    begin_quit(app, &desktop);
                    Ok(())
                }
                _ => Ok(()),
            };
            if let Err(err) = result {
                desktop.worker.report(err);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Err(err) = show_main(app, false) {
                    app.state::<Desktop>().worker.report(err);
                }
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    let background = std::env::args_os().skip(1).any(|arg| arg == "--background");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().any(|arg| arg == "--background") {
                if app.get_webview_window("main").is_some() {
                    if let Err(err) = show_main(app, false) {
                        if let Some(desktop) = app.try_state::<Desktop>() {
                            desktop.worker.report(err);
                        } else {
                            eprintln!("{err}");
                        }
                    }
                } else if let Some(desktop) = app.try_state::<Desktop>() {
                    desktop.reveal_pending.store(true, Ordering::Release);
                }
            }
        }))
        .setup(move |app| {
            let (worker, actions) =
                WorkerSupervisor::new(app.path().resource_dir().ok().as_deref());
            app.manage(Desktop {
                worker,
                supervisor: Mutex::default(),
                reveal_pending: AtomicBool::new(!background),
                last_maximized: AtomicBool::new(false),
            });
            let dev = if tauri::is_dev() {
                app.config().build.dev_url.clone()
            } else {
                None
            };
            WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_navigation(move |url| allowed_navigation(url, dev.as_ref()))
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            setup_tray(app.handle())?;
            let handle = app.handle().clone();
            let supervisor = thread::spawn(move || {
                let desktop = handle.state::<Desktop>();
                desktop.worker.run(actions, |state| {
                    let app = handle.clone();
                    if let Err(err) = handle.run_on_main_thread(move || {
                        let desktop = app.state::<Desktop>();
                        if desktop.worker.is_quitting() {
                            return;
                        }
                        let label = state.message.as_deref().unwrap_or(match state.status {
                            "ready" => "算力节点已就绪",
                            "starting" => "算力节点启动中",
                            _ => "算力节点异常，请查看日志",
                        });
                        if let Some(tray) = app.tray_by_id("keepspace") {
                            if let Err(err) = tray.set_tooltip(Some(worker_tooltip(label))) {
                                desktop.worker.report(err);
                            }
                        }
                        if let Err(err) = app.emit("ks:worker-state", state) {
                            desktop.worker.report(err);
                        }
                    }) {
                        desktop.worker.report(err);
                    }
                });
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || app.exit(0));
            });
            *app.state::<Desktop>().supervisor.lock().unwrap() = Some(supervisor);
            if !background {
                let handle = app.handle().clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(2500));
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Err(err) = reveal_once(&window) {
                            handle.state::<Desktop>().worker.report(err);
                        }
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let desktop = window.state::<Desktop>();
                desktop.reveal_pending.store(false, Ordering::Release);
                if let Err(err) = window.hide() {
                    desktop.worker.report(err);
                }
            }
            WindowEvent::Resized(_) => {
                if let Ok(maximized) = window.is_maximized() {
                    let desktop = window.state::<Desktop>();
                    if desktop.last_maximized.swap(maximized, Ordering::AcqRel) != maximized {
                        if let Err(err) = window.emit("ks:window-maximized", maximized) {
                            desktop.worker.report(err);
                        }
                    }
                }
            }
            _ => (),
        })
        .invoke_handler(tauri::generate_handler![
            desktop_window_ready,
            desktop_worker_url,
            desktop_window_minimize,
            desktop_window_toggle_maximize,
            desktop_window_is_maximized,
            desktop_window_hide,
            desktop_window_start_dragging,
            desktop_worker_state,
            desktop_restart_worker,
        ])
        .build(tauri::generate_context!())
        .expect("KeepSpace desktop failed to build")
        .run(|app, event| {
            let Some(desktop) = app.try_state::<Desktop>() else {
                return;
            };
            match event {
                RunEvent::ExitRequested { api, .. }
                    if !desktop.worker.finished.load(Ordering::Acquire) =>
                {
                    api.prevent_exit();
                    begin_quit(app, &desktop);
                }
                RunEvent::Exit => {
                    desktop.worker.quit();
                    if let Some(thread) = desktop.supervisor.lock().unwrap().take() {
                        if thread.join().is_err() {
                            desktop.worker.report("Worker supervisor panicked");
                        }
                    }
                }
                _ => (),
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_reports_recovery_without_overflowing_the_windows_tooltip() {
        let tip = worker_tooltip("端口已变更，请退出后重开应用。\n其他详情");
        assert_eq!(tip, "KeepSpace · 端口已变更，请退出后重开应用。");
        assert!(worker_tooltip(&"🔄".repeat(100)).encode_utf16().count() <= 127);
    }

    #[test]
    fn navigation_is_limited_to_the_app_and_exact_dev_origin() {
        let dev = Url::parse("http://127.0.0.1:5173").unwrap();
        assert!(allowed_navigation(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            None
        ));
        assert!(allowed_navigation(&dev, Some(&dev)));
        assert!(!allowed_navigation(&dev, None));
        for other in [
            "https://tauri.localhost.example.org",
            "http://tauri.localhost:5000",
            "http://127.0.0.1:5174",
            "file:///C:/other.html",
            "data:text/html,hello",
        ] {
            assert!(!allowed_navigation(&Url::parse(other).unwrap(), Some(&dev)));
        }
    }

    #[test]
    fn explorer_path_normalizes_slashes_and_strips_verbatim_prefix() {
        let normalized = normalize_explorer_path(Path::new("C:/KeepSpace/vault/sub"));
        let text = normalized.to_string_lossy();
        assert!(!text.contains('/'), "unexpected forward slash: {text}");
        assert!(!text.starts_with(r"\\?\"), "verbatim prefix left on {text}");
        assert!(text.ends_with(r"KeepSpace\vault\sub"), "got {text}");

        let existing = normalize_explorer_path(Path::new(env!("CARGO_MANIFEST_DIR")));
        let existing_text = existing.to_string_lossy();
        assert!(!existing_text.contains('/'));
        assert!(!existing_text.starts_with(r"\\?\"));
    }
}
