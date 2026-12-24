mod job;
mod worker;

use std::{
    io::{self, Write},
    os::windows::process::CommandExt,
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
use worker::{resolve_workspace_root, WorkerSupervisor};

struct Desktop {
    worker: WorkerSupervisor,
    reveal_pending: AtomicBool,
}

impl Desktop {
    fn report(&self, error: impl std::fmt::Display) {
        eprintln!("{error}");
        if let Ok(mut log) = self.worker.open_log() {
            let _ = writeln!(log, "[KeepSpace] {error}");
        }
    }

    fn open_vault(&self) -> io::Result<()> {
        let path = self.worker.root()?.join("vault");
        std::fs::create_dir_all(&path)?;
        Command::new("explorer.exe").arg(path).spawn()?;
        Ok(())
    }

    fn open_logs(&self) -> io::Result<()> {
        self.worker.open_log()?;
        // Expand the quoted path only once, even with %, ! or & in the workspace.
        Command::new("cmd.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .env("KEEPSPACE_LOG", self.worker.log_path()?)
            .raw_arg(r#"/D /V:OFF /C start "" "%KEEPSPACE_LOG%""#)
            .spawn()?;
        Ok(())
    }
}

fn show_main(app: &AppHandle, pairing: bool) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window
            .state::<Desktop>()
            .reveal_pending
            .store(false, Ordering::Release);
        window.unminimize()?;
        window.show()?;
        window.set_focus()?;
        if pairing {
            window.eval("window.dispatchEvent(new CustomEvent('ks:open-pairing'))")?;
        }
    }
    Ok(())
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
fn desktop_open_vault(state: State<'_, Desktop>) -> Result<(), String> {
    state.open_vault().map_err(|err| err.to_string())
}

#[tauri::command]
fn desktop_open_logs(state: State<'_, Desktop>) -> Result<(), String> {
    state.open_logs().map_err(|err| err.to_string())
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, title: &str| MenuItem::with_id(app, id, title, true, None::<&str>);
    let open = item("open", "打开 KeepSpace")?;
    let pairing = item("pairing", "手机配对与出门远程")?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机静默自启",
        true,
        app.autolaunch().is_enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let vault = item("vault", "打开空间目录 (Vault)")?;
    let logs = item("logs", "查看运行日志")?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = item("quit", "退出 KeepSpace")?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &pairing, &autostart, &vault, &logs, &separator, &quit,
        ],
    )?;

    TrayIconBuilder::new()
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
                    let launcher = app.autolaunch();
                    let result = launcher.is_enabled().and_then(|enabled| {
                        if enabled {
                            launcher.disable()
                        } else {
                            launcher.enable()
                        }
                    });
                    let checked = launcher.is_enabled().unwrap_or(false);
                    if let Err(err) = autostart.set_checked(checked) {
                        desktop.report(err);
                    }
                    result.map_err(io::Error::other)
                }
                "vault" => desktop.open_vault(),
                "logs" => desktop.open_logs(),
                "quit" => {
                    desktop.worker.shutdown();
                    app.exit(0);
                    Ok(())
                }
                _ => Ok(()),
            };
            if let Err(err) = result {
                desktop.report(err);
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
                    app.state::<Desktop>().report(err);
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
                if let Err(err) = show_main(app, false) {
                    eprintln!("{err}");
                }
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .setup(move |app| {
            app.manage(Desktop {
                worker: WorkerSupervisor::new(resolve_workspace_root()),
                reveal_pending: AtomicBool::new(!background),
            });
            setup_tray(app.handle())?;
            let handle = app.handle().clone();
            thread::spawn(move || {
                let state = handle.state::<Desktop>();
                if let Err(err) = state.worker.ensure_running() {
                    state.report(err);
                }
            });
            if !background {
                let handle = app.handle().clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(2500));
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Err(err) = reveal_once(&window) {
                            handle.state::<Desktop>().report(err);
                        }
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let desktop = window.state::<Desktop>();
                desktop.reveal_pending.store(false, Ordering::Release);
                if let Err(err) = window.hide() {
                    desktop.report(err);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_window_ready,
            desktop_worker_url,
            desktop_window_minimize,
            desktop_window_toggle_maximize,
            desktop_window_is_maximized,
            desktop_window_hide,
            desktop_window_start_dragging,
            desktop_open_vault,
            desktop_open_logs,
        ])
        .run(tauri::generate_context!())
        .expect("KeepSpace desktop failed to run");
}
