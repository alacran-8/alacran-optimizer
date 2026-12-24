//! Staying next to the clock after the window is closed (off by default), and
//! one running copy per mode: starting the program again shows the open one.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE};
use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

use crate::settings::Settings;

const TRAY: &str = "main";

/// The auto-reset event a second copy sets to ask the first one to show itself.
fn show_event(dry_run: bool) -> Option<(HANDLE, bool)> {
    let name = crate::wide(if dry_run {
        "Local\\AlacranTweakTool.Show.DryRun"
    } else {
        "Local\\AlacranTweakTool.Show"
    });
    unsafe {
        let event = CreateEventW(None, false, false, PCWSTR(name.as_ptr())).ok()?;
        Some((event, GetLastError() == ERROR_ALREADY_EXISTS))
    }
}

/// False when another copy is running; that copy was told to show its window.
/// The handle stays open on purpose: it marks this copy as running until it ends.
pub fn first_instance(dry_run: bool) -> bool {
    let Some((event, true)) = show_event(dry_run) else {
        return true;
    };
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        SetEvent(event).is_err()
    }
}

pub fn spawn_show_listener(app: AppHandle, dry_run: bool) {
    std::thread::spawn(move || {
        let Some((event, _)) = show_event(dry_run) else {
            return;
        };
        while unsafe { WaitForSingleObject(event, INFINITE) } == WAIT_OBJECT_0 {
            show_window(&app);
        }
    });
}

fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Hides the window instead of closing it, only while the icon is there to bring it back.
pub fn hide_window(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY).is_some()
        && app.get_webview_window("main").is_some_and(|w| w.hide().is_ok())
}

/// Adds, renames or removes the icon to match the settings.
pub fn sync(app: &AppHandle, s: Settings) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        drop(handle.remove_tray_by_id(TRAY));
        if s.tray {
            let _ = add(&handle, s.lang == "tr");
        }
    });
}

fn add(app: &AppHandle, turkish: bool) -> tauri::Result<()> {
    let (open, quit) = if turkish { ("Aç", "Kapat") } else { ("Open", "Quit") };
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", open, true, None::<&str>)?,
            &MenuItem::with_id(app, "quit", quit, true, None::<&str>)?,
        ],
    )?;
    let mut icon = TrayIconBuilder::with_id(TRAY)
        .tooltip("Alacran Tweak Tool")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => show_window(app),
            // Runs `RunEvent::Exit`, which undoes the game mode changes.
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                show_window(tray.app_handle());
            }
        });
    if let Some(image) = app.default_window_icon() {
        icon = icon.icon(image.clone());
    }
    icon.build(app)?;
    Ok(())
}
