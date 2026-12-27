//! A thin Windows shell around the Relay daemon: one window, a tray icon and toasts.
//! The page in the window gets no access to any of this: there are no commands, and `capabilities` is empty.
#![windows_subsystem = "windows"]

mod daemon;
mod tray;
mod win;

use std::{
    env, process,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{webview::NewWindowResponse, window::Color, AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// The `identifier` in tauri.conf.json.
const APP_ID: &str = "app.relay.desktop";
const SUMMON: &str = "Ctrl+Alt+R";
/// Start in the tray without a window; this is how Windows starts it at login.
const HIDDEN: &str = "--hidden";

struct Relay {
    daemon: daemon::Daemon,
    is_quitting: AtomicBool,
    opening: Mutex<()>,
}

/// Brings the window to the front, and makes it again if it was closed. On its own thread, because creating a WebView2
/// window inside an event handler deadlocks.
fn open(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        if let Err(message) = open_now(&app) {
            win::error(&message);
        }
    });
}

fn open_now(app: &AppHandle) -> Result<(), String> {
    let relay = app.state::<Relay>();
    let Ok(_one_at_a_time) = relay.opening.try_lock() else { return Ok(()) };
    let window = app.get_webview_window("main");
    if let Some(window) = &window {
        front(window);
    }
    relay.daemon.ensure()?;
    if window.is_none() {
        front(&create(app, &relay.daemon.url).map_err(|e| format!("The Relay window could not be opened.\n\n{e}"))?);
    }
    Ok(())
}

fn front(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

fn create(app: &AppHandle, url: &str) -> tauri::Result<WebviewWindow> {
    let home: Url = url.parse().expect("an address made from a port number");
    let origin = home.origin();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(home))
        .title("Relay")
        .inner_size(1440.0, 900.0)
        .min_inner_size(960.0, 640.0)
        .center()
        .theme(Some(Theme::Dark))
        .background_color(Color(9, 11, 15, 255))
        .visible(false) // shown once the title bar has its colour
        .zoom_hotkeys_enabled(true)
        .disable_drag_drop_handler() // Tauri's own handler would swallow Relay's drag and drop
        .on_navigation(move |to| to.origin() == origin)
        .on_new_window(|to, _| {
            win::browse(to.as_str());
            NewWindowResponse::Deny
        })
        .build()?;
    win::blend_titlebar(window.hwnd()?.0);
    Ok(window)
}

/// The shortcut hides a focused window and keeps it, with whatever you were typing. Only closing it frees its memory.
fn summon(app: &AppHandle) {
    match app.get_webview_window("main") {
        Some(window) if window.is_focused().unwrap_or(false) => drop(window.hide()),
        _ => open(app),
    }
}

fn quit(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let relay = app.state::<Relay>();
        let at_risk = app.state::<tray::Tray>().live.lock().unwrap().at_risk();
        if at_risk.is_some_and(|what| !win::confirm(&format!("{what}\n\nQuit anyway?"))) {
            return;
        }
        if relay.is_quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
        if !relay.daemon.stop() {
            win::error("The Relay daemon is still running. Use stop.bat in the Relay folder to stop it.");
        }
        leave(&app, 0);
    });
}

/// Ends the app from a background thread. Tauri loses an exit request that arrives while the tray menu is open, which
/// would leave a dead icon behind, so this does not count on it.
fn leave(app: &AppHandle, code: i32) -> ! {
    app.exit(code);
    thread::sleep(Duration::from_secs(1));
    app.cleanup_before_exit(); // takes the icon out of the tray
    process::exit(code)
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().any(|arg| arg == HIDDEN) {
                open(app);
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::Builder::new().args([HIDDEN]).app_name("Relay").build())
        .manage(Relay { daemon: daemon::Daemon::new(), is_quitting: AtomicBool::new(false), opening: Mutex::new(()) })
        .setup(|app| {
            let app = app.handle().clone();
            // Another program may already own the shortcut. The tray still works, so this is not an error.
            let shortcut = app.global_shortcut().on_shortcut(SUMMON, |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    summon(app);
                }
            });
            app.manage(tray::build(&app, shortcut.is_ok())?);
            thread::spawn(move || {
                let hidden = env::args().any(|arg| arg == HIDDEN);
                let started = if hidden { app.state::<Relay>().daemon.ensure() } else { open_now(&app) };
                if let Err(message) = started {
                    win::error(&message);
                    app.state::<Relay>().is_quitting.store(true, Ordering::SeqCst);
                    leave(&app, 1);
                }
                tray::watch(&app);
            });
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|app, event| {
            // Closing the window destroys it and frees its memory. The tray and the daemon stay.
            if let RunEvent::ExitRequested { api, .. } = event {
                if !app.state::<Relay>().is_quitting.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
        }),
        Err(error) => {
            win::error(&format!("Relay could not start.\n\n{error}"));
            process::exit(1);
        }
    }
}
