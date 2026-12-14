//! System tray: show/hide the window, manual start/stop of the stack, a
//! live status label, and a link to the desktop log file. No watchdog
//! auto-restart of a crashed stack in v1 — this loop only reports status and
//! offers manual controls.
//!
//! The icon's tooltip names the app and its status. Windows reads it out as
//! the icon's name.
//!
//! While a new version is ready, the menu also has "Update to <version>"
//! right under Show (app_update.rs decides when; `set_update_item` puts it
//! there and takes it away).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;

use crate::{app_update, local_model, presence, stack_manager, StackPathsState};

const POLL_INTERVAL: Duration = Duration::from_secs(9);

/// The tray icon's name: its tooltip and what a screen reader announces.
const TRAY_NAME: &str = "Companion Memory";

/// The tray icon's id, so the status loop can look it up on the main thread.
const TRAY_ID: &str = "companion-memory";

/// Wakes the status loop before its next poll, so Start and Stop show at once.
struct StatusRefresh(Arc<Notify>);

/// Set once Quit starts. Every menu item is ignored from then on, so a second
/// Quit cannot run the teardown again and a Start cannot begin an `up` while the
/// app exits.
static QUITTING: AtomicBool = AtomicBool::new(false);

/// The menu item id of "Update to <version>".
const UPDATE_ITEM_ID: &str = "update";

/// Where "Update to <version>" goes: right under "Show Companion Memory".
const UPDATE_ITEM_POSITION: usize = 1;

/// The tray menu and its update item, which is in the menu only while there is something to say.
pub struct TrayUpdateItem {
    menu: Menu<tauri::Wry>,
    item: MenuItem<tauri::Wry>,
    shown: AtomicBool,
}

pub fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Companion Memory", true, None::<&str>)?;
    let update = MenuItem::with_id(app, UPDATE_ITEM_ID, "Update", false, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "Start Stack", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop Stack", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "View Logs", true, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", "Status: checking…", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &PredefinedMenuItem::separator(app)?,
            &start,
            &stop,
            &PredefinedMenuItem::separator(app)?,
            &logs,
            &PredefinedMenuItem::separator(app)?,
            &status,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let icon = app
        .default_window_icon()
        .cloned()
        .expect("bundle.icon must be configured in tauri.conf.json");

    app.manage(TrayUpdateItem {
        menu: menu.clone(),
        item: update,
        shown: AtomicBool::new(false),
    });

    let refresh = Arc::new(Notify::new());
    app.manage(StatusRefresh(refresh.clone()));

    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .build(app)?;
    // Named once the icon is there, not in the builder. Windows 11 keeps the
    // tooltip an icon was added with and puts it in front of the current one in
    // the icon's accessible name, so a builder tooltip was read out twice
    // ("Companion Memory Companion Memory: Running").
    let _ = tray.set_tooltip(Some(TRAY_NAME));
    // Not handed to the status loop: see set_tray_tooltip.
    drop(tray);

    spawn_status_loop(app.clone(), refresh, status, start, stop);

    Ok(())
}

/// Shows `label` as the update item (clickable when `enabled`), or takes the item out of the menu.
///
/// Called from background threads only. A menu change made off the main thread waits for the main
/// thread, so no lock is held across one.
pub fn set_update_item(app: &AppHandle, label: Option<(String, bool)>) {
    let Some(tray) = app.try_state::<TrayUpdateItem>() else {
        return;
    };
    match label {
        Some((text, enabled)) => {
            let _ = tray.item.set_text(text);
            let _ = tray.item.set_enabled(enabled);
            if !tray.shown.swap(true, Ordering::SeqCst)
                && tray.menu.insert(&tray.item, UPDATE_ITEM_POSITION).is_err()
            {
                tray.shown.store(false, Ordering::SeqCst);
            }
        }
        None => {
            if tray.shown.swap(false, Ordering::SeqCst) && tray.menu.remove(&tray.item).is_err() {
                tray.shown.store(true, Ordering::SeqCst);
            }
        }
    }
}

/// Quits the app as the tray's Quit does: the containers keep running, the
/// model processes this app runs stop and Memory is told the app is closed.
/// Also how an update closes the old version once the new one is installed.
/// Only the first call does anything.
pub fn quit(app: &AppHandle, why: &str) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    stack_manager::refuse_new_starts();
    log::info!("Quit ({why}): marking this app closed for Memory; the containers keep running");
    app.state::<Arc<presence::Presence>>().mark_closed();
    app.state::<local_model::LocalModelHandles>().shutdown();
    app.exit(0);
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    if QUITTING.load(Ordering::SeqCst) {
        return;
    }

    match id {
        "show" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        "start" => {
            // A launch whose own start failed leaves the container checks owed
            // (see local_model::container_reach and containers_ollama). When
            // this Start is the one that brings the api up, it runs them.
            //
            // Starting from the click on, as with Stop: the user-stopped marker
            // still says Stopped until `up` returns.
            let starting = stack_manager::StartUnderWay::begin();
            refresh_status(app);
            let handle = app.clone();
            run_in_background(app, move |paths| {
                let started = stack_manager::start_stack(&paths);
                drop(starting);
                if started.is_ok() {
                    let handles = handle.state::<local_model::LocalModelHandles>();
                    handles.check_container_reach();
                    handles.check_containers_model(&paths);
                }
                started
            })
        }
        "stop" => {
            // Stopping from the click on. Compose takes a moment to start and
            // the status loop polls every few seconds.
            let stopping = stack_manager::StopInFlight::begin();
            refresh_status(app);
            run_in_background(app, move |paths| {
                let stopped = stack_manager::stop_stack(&paths);
                drop(stopping);
                stopped
            })
        }
        "logs" => {
            let state = app.state::<StackPathsState>();
            let _ = app
                .opener()
                .open_path(state.0.logs_dir.to_string_lossy().to_string(), None::<String>);
        }
        UPDATE_ITEM_ID => {
            let handle = app.clone();
            std::thread::spawn(move || app_update::start_from_tray(&handle));
        }
        "quit" => {
            // Docker containers deliberately outlive the app (see main.rs's
            // hide-to-tray close handler) — a real appliance server should
            // keep running. The local-model child processes exist only to
            // serve requests from this app's own stack, so they don't get
            // the same treatment: kill them before quitting, or an orphaned
            // Ollama sidecar / Apple bridge process lingers with nothing left
            // to talk to it.
            //
            // When one of them served the stack its model, Memory keeps
            // running without one. The presence file is what lets Memory say
            // so: it reads "closed" from here on, and the web app and MCP tell
            // people that chat, search and summaries come back when the app is
            // opened again. Nothing here waits on Docker, so Quit cannot hang.
            quit(app, "tray");
        }
        _ => {}
    }
}

/// Runs a blocking stack_manager operation off the async executor via
/// spawn_blocking — `docker compose up` can take minutes on a first-run
/// image pull, and must not stall Tauri's runtime while it does.
/// The tray shows the outcome as soon as the operation returns.
fn run_in_background(
    app: &AppHandle,
    op: impl FnOnce(stack_manager::StackPaths) -> Result<(), String> + Send + 'static,
) {
    let state = app.state::<StackPathsState>();
    let paths = state.0.clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        match tokio::task::spawn_blocking(move || op(paths)).await {
            Ok(Ok(())) => {}
            // A preflight refusal (port taken, Docker down, Compose too old)
            // reaches no other log.
            Ok(Err(e)) => log::error!("tray action failed: {e}"),
            Err(join_error) => log::error!("tray action panicked: {join_error}"),
        }
        refresh_status(&handle);
    });
}

/// Has the status loop poll now rather than at its next tick.
fn refresh_status(app: &AppHandle) {
    if let Some(refresh) = app.try_state::<StatusRefresh>() {
        refresh.0.notify_one();
    }
}

fn spawn_status_loop(
    app: AppHandle,
    refresh: Arc<Notify>,
    status_item: MenuItem<tauri::Wry>,
    start_item: MenuItem<tauri::Wry>,
    stop_item: MenuItem<tauri::Wry>,
) {
    tauri::async_runtime::spawn(async move {
        let mut shown_tooltip = String::new();
        loop {
            let paths = app.state::<StackPathsState>().0.clone();
            let status = stack_manager::probe_status(&paths).await;
            let (label, start_enabled, stop_enabled) = describe_status(&status);

            let _ = status_item.set_text(format!("Status: {label}"));
            let _ = start_item.set_enabled(start_enabled);
            let _ = stop_item.set_enabled(stop_enabled);

            // Only when it changes: each set is a name change a screen reader
            // can announce.
            let next_tooltip = tooltip(&label);
            if next_tooltip != shown_tooltip {
                set_tray_tooltip(&app, next_tooltip.clone());
                shown_tooltip = next_tooltip;
            }

            tokio::select! {
                _ = tokio::time::sleep(POLL_INTERVAL) => {}
                _ = refresh.notified() => {}
            }
        }
    });
}

/// "Companion Memory: Running". Windows reads a tray icon's tooltip out as its
/// name, so the status reaches a screen reader without opening the menu.
fn tooltip(label: &str) -> String {
    format!("{TRAY_NAME}: {label}")
}

/// Sets the icon's tooltip from the main thread, looking the icon up there.
///
/// The loop does not keep a handle of its own. Tauri removes the icon from the
/// Windows notification area when the last handle is dropped at Quit. The
/// loop's task is never dropped, so a handle held here left a dead icon behind
/// after every Quit and update. The handle also counts its references without
/// atomics, so cloning it off the main thread raced the app's own copy.
fn set_tray_tooltip(app: &AppHandle, text: String) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = handle.tray_by_id(TRAY_ID) {
            let _ = tray.set_tooltip(Some(text));
        }
    });
}

fn describe_status(status: &stack_manager::StackStatus) -> (String, bool, bool) {
    use stack_manager::StackStatus::*;
    match status {
        DockerNotInstalled => ("Docker not installed".to_string(), false, false),
        DockerNotRunning => ("Docker not running".to_string(), false, false),
        Stopped => ("Stopped".to_string(), true, false),
        // Neither while compose stops the containers: a Start now would race
        // the stop and a second Stop would run a second `compose stop`
        // alongside the first. A stop that is stuck reads as Stopping only for
        // 90 seconds, then as what Docker says (see probe_status).
        Stopping => ("Stopping…".to_string(), false, false),
        Starting => ("Starting…".to_string(), false, true),
        Running => ("Running".to_string(), false, true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stack_manager::StackStatus;

    /// The whole tray menu's enable/disable behaviour lives in this one
    /// function, and getting it wrong is silently bad rather than loud: the
    /// user sees a menu item that looks pressable and does nothing, or — worse
    /// — a Start that fires `docker compose up` on a machine with no daemon and
    /// dead-ends in the log instead of on screen.
    ///
    /// Asserted as the full table because the interesting content is the
    /// *pattern* across states, not any single row: Start is offered in exactly
    /// one state (Stopped), Stop in exactly the two where something is up or
    /// coming up, and neither is offered while Docker itself is unusable.
    #[test]
    fn the_tray_offers_start_only_when_the_stack_is_actually_stopped() {
        let row = |status| {
            let (label, start, stop) = describe_status(&status);
            (label, start, stop)
        };

        assert_eq!(
            row(StackStatus::DockerNotInstalled),
            ("Docker not installed".to_string(), false, false)
        );
        assert_eq!(
            row(StackStatus::DockerNotRunning),
            ("Docker not running".to_string(), false, false)
        );
        assert_eq!(row(StackStatus::Stopped), ("Stopped".to_string(), true, false));
        assert_eq!(row(StackStatus::Stopping), ("Stopping…".to_string(), false, false));
        // Starting keeps Stop live on purpose: a cold start pulling several GB
        // of images is the one time a user most wants a way out of it, and
        // Start would be a no-op while an `up` is already running.
        assert_eq!(row(StackStatus::Starting), ("Starting…".to_string(), false, true));
        assert_eq!(row(StackStatus::Running), ("Running".to_string(), false, true));
    }

    /// The icon is named before the first status poll. From then on its name
    /// carries the status line.
    #[test]
    fn the_tray_icon_is_named_after_the_app_and_its_status() {
        assert_eq!(TRAY_NAME, "Companion Memory");
        let (label, _, _) = describe_status(&StackStatus::Stopping);
        assert_eq!(tooltip(&label), "Companion Memory: Stopping…");
    }
}
