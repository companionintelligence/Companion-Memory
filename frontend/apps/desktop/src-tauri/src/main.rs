#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_update;
mod device_key;
mod image_pins;
mod installer_signature;
mod local_model;
mod port_check;
mod presence;
mod stack_manager;
mod tray;
mod update_signature;
mod updater;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::OnceLock;

use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;

/// Shared app state: the resolved on-disk paths for the compose files,
/// `.env`, and logs. Cloned cheaply (all fields are PathBuf) into each
/// command/tray-action invocation.
#[derive(Clone)]
pub struct StackPathsState(pub stack_manager::StackPaths);

/// Shared startup progress, written by whichever task is running the start and
/// read by the splash page's poll.
pub struct StartupProgressState(pub stack_manager::ProgressHandle);

/// The server image tag this build ships with — what `.env` pins and what the
/// splash waits for the gateway to be running before it navigates.
pub struct BundledImageTag(pub String);

/// A deep link that arrived before the frontend had a listener up — the cold-start
/// case (app not yet running when the OS delivers the URL) and, defensively, any
/// warm-start delivery that raced page load. The web app's addAppUrlOpenListener
/// (nativeBridge.ts) subscribes to the live `companion-deep-link` DOM event first,
/// then takes this once per page load via take_pending_deep_link_command and
/// dispatches it as that same event, so every listener mounted at that moment gets
/// it. It is the two-mechanism shape iOS's getLaunchUrl (cold start) + appUrlOpen
/// (live) already uses, adapted to Tauri's own event surface instead of Capacitor's.
#[derive(Default)]
struct PendingDeepLink(Mutex<Option<String>>);

/// Deliver a deep-link URL to the frontend: dispatch it live if a window exists
/// (covers the warm-start case, where the page — and hopefully its listener — is
/// already up), and ALWAYS also record it in PendingDeepLink so
/// take_pending_deep_link_command can hand it to the listeners of a page that
/// loads later, whether that's because this delivery raced page load or because
/// it arrived before any window existed at all (true cold start). The page takes
/// it once, when its first listener subscribes, so a link that reached a live
/// listener stays here until the next page load takes it.
///
/// Two callers, both in .setup() below. The on_open_url listener takes every
/// link that arrives while the app runs: macOS/iOS's RunEvent::Opened and the
/// warm-start relaunch we feed the plugin in the single-instance callback both
/// funnel through the SAME "deep-link://new-url" Tauri event the plugin emits.
/// The other caller hands over the Windows/Linux link that STARTED the app,
/// which the plugin emitted before that listener existed (see
/// deliver_cold_start_deep_link).
fn dispatch_deep_link(app: &tauri::AppHandle, url: &str) {
    log::info!("deep link received: {}", redacted_url_log_label(url));

    if let Ok(mut pending) = app.state::<PendingDeepLink>().0.lock() {
        *pending = Some(url.to_string());
    }

    // Looked up once and shared by every branch below — each needs the same
    // state, and the branches are mutually exclusive per call.
    let state = app.try_state::<StackPathsState>();

    if let Some(window) = app.get_webview_window("main") {
        // serde_json::to_string on a &str produces a properly quoted-and-escaped JS
        // string literal — the safe way to splice an arbitrary URL (OAuth `code`/
        // `state` params included) into an eval'd script.
        match serde_json::to_string(url) {
            Ok(js_literal) => {
                // Whether the eval reached the page is the other half of the answer:
                // a delivered-but-not-dispatched link and a never-delivered one look
                // identical from the frontend, and they have completely different fixes.
                let dispatched = window.eval(format!(
                    "window.dispatchEvent(new CustomEvent('companion-deep-link', {{ detail: {js_literal} }}));"
                ));

                if let Some(state) = state {
                    let outcome = match &dispatched {
                        Ok(()) => "dispatched to the webview".to_string(),
                        Err(e) => format!("FAILED to dispatch to the webview: {e}"),
                    };
                    stack_manager::append_desktop_log(&state.0, "deep-link", &outcome);
                }
            }
            Err(e) => {
                if let Some(state) = state {
                    stack_manager::append_desktop_log(
                        &state.0,
                        "deep-link",
                        &format!("FAILED to encode the URL for the webview: {e}"),
                    );
                }
            }
        }
    } else if let Some(state) = state {
        // The pending slot above still holds it, so this is recoverable rather
        // than lost — take_pending_deep_link_command hands it over on mount.
        stack_manager::append_desktop_log(
            &state.0,
            "deep-link",
            "no main window yet; held for take_pending_deep_link_command",
        );
    }
}

/// A window's minimum width and height from tauri.conf.json. Tauri applies each one on its
/// own, so a config may name either without the other.
#[cfg(any(target_os = "linux", test))]
fn configured_minimum(config: &tauri::Config, label: &str) -> (Option<f64>, Option<f64>) {
    config
        .app
        .windows
        .iter()
        .find(|window| window.label == label)
        .map_or((None, None), |window| (window.min_width, window.min_height))
}

/// Keep the window's content at least its configured minimum on Linux.
///
/// tao passes the minimum to GTK as geometry hints for the whole window. With GTK's own
/// decorations (GNOME on Wayland) the whole window includes its drop shadow. GTK takes the
/// shadow off again before it tells the compositor, so the window could be dragged down to a
/// 908 x 588 frame although tauri.conf.json says 960 x 640; a plain GTK window given the same
/// hints stops at the same size. A size request on the box that holds the webview is measured
/// without the shadow, so the content keeps the minimum the config names, as it does on macOS
/// and Windows.
///
/// `configured` names the window in tauri.conf.json whose minimum applies: the window's
/// own label for the main window, "main" for a Memory window, which takes the main
/// window's config under a label of its own.
///
/// GTK objects belong to the main thread, which is where `setup` and the new-window
/// handler run.
#[cfg(target_os = "linux")]
fn hold_minimum_content_size(window: &tauri::WebviewWindow, config: &tauri::Config, configured: &str) {
    use gtk::prelude::WidgetExt;

    let (width, height) = configured_minimum(config, configured);
    if width.is_none() && height.is_none() {
        return;
    }

    // GTK reads -1 as no request for that dimension.
    let pixels = |value: Option<f64>| value.map_or(-1, |value| value.round() as i32);

    match window.default_vbox() {
        Ok(content) => content.set_size_request(pixels(width), pixels(height)),
        Err(e) => log::warn!("could not hold the window's minimum size: {e}"),
    }
}

/// Hand over the deep link that started the app on Windows and Linux.
///
/// There the OS starts the app with the link as its one CLI argument, and
/// tauri_plugin_deep_link::init() reads it inside the plugin's own setup and
/// emits "deep-link://new-url" at once. That is before .setup() registers the
/// on_open_url listener, so the event reached nobody: a Companion sign-in
/// finished in the browser after the app was quit started the app and was
/// dropped. The window stayed on the sign-in screen. The plugin keeps the
/// link it read in get_current(), so it is taken from there instead.
///
/// macOS is left out: it delivers through RunEvent::Opened, which only fires
/// once the event loop runs, after the listener is up, so the link reaches
/// on_open_url and must not be handed over a second time here.
fn deliver_cold_start_deep_link(app: &tauri::AppHandle) {
    if !cfg!(any(windows, target_os = "linux")) {
        return;
    }

    if let Ok(Some(urls)) = app.deep_link().get_current() {
        if let Some(url) = urls.first() {
            dispatch_deep_link(app, url.as_str());
        }
    }
}

/// The only part of a URL that may reach the log file.
///
/// Both the incoming OIDC callback deep link and the outgoing sign-in URL this
/// app opens in the system browser carry short-lived (or, for `signup_code`,
/// single-use) credentials in their query string, and desktop.log is a file
/// the UI invites the user to open and paste into a bug report — so everything
/// from the first `?` on is dropped. What survives is enough to confirm which
/// URL was involved (`companion://auth/callback`, `.../api/authenticate/oidc`),
/// which is the whole reason the line exists. A fragment goes too, from the
/// first `#`: CI Portal's sign-in hands its tokens over in one.
///
/// Split out of its callers so the redaction is pinned by a test: it is one
/// `.split()` away from logging a live credential, and nothing else in this
/// file would notice if it went missing.
fn redacted_url_log_label(url: &str) -> &str {
    url.split(['?', '#']).next().unwrap_or(url)
}

/// Where the `log::` bridge and the panic hook append, once the data dir is known.
///
/// Set once, early in `setup` — before `initialize_stack` runs, so a failure
/// inside that call is captured rather than being the one thing that still
/// vanishes.
static DESKTOP_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Sends `log::` records to the same file the UI's "View Logs" button opens.
///
/// `env_logger` writes to stderr, and a packaged .app has no stderr — macOS
/// discards it. A panic hook alone did not fix that: it captured panics while
/// every `log::error!` and `log::warn!` in this binary still went nowhere, so
/// the failures the shell actually reports about itself (a compose start that
/// returned non-zero, a self-heal that could not clear the conflict) remained
/// invisible. Records still go to stderr as well, which is what a `yarn dev`
/// run reads.
struct ShellLogger {
    level: log::LevelFilter,
}

impl log::Log for ShellLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= self.level
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }

        let line = format!("[{}] {}", record.target(), record.args());
        eprintln!("{} {line}", record.level());

        if let Some(dir) = DESKTOP_LOG_DIR.get() {
            stack_manager::append_desktop_log_in(dir, &record.level().to_string().to_lowercase(), &line);
        }
    }

    fn flush(&self) {}
}

/// Render a panic payload for the log line.
///
/// Rust stores the two common payload shapes differently and there is no
/// blanket "as a string" for `dyn Any`: `panic!("literal")` boxes a `&'static
/// str`, while any panic with formatting — `panic!("{e}")`, `.expect(&msg)`,
/// every `unwrap()` on an `Err` — boxes a `String`. Handling only the first
/// would silently reduce most real launch failures to "panic with no message",
/// which is exactly the blindness this logging exists to remove, so both are
/// tried before the fallback.
///
/// Takes the payload rather than the `PanicHookInfo` because that type has no
/// public constructor: passing `&dyn Any` is what makes the branch testable
/// without actually panicking.
fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic with no message".to_string())
}

/// Mirror everything the shell knows about itself into the log the UI can open.
///
/// Installed as early as the data dir is knowable, which is the point: the
/// hook used to go up *after* `initialize_stack`, so the most likely silent
/// launch failure — a panic while creating the app-data layout or copying the
/// bundled compose files — was the one case it could not explain.
fn install_file_logging(logs_dir: &Path) {
    let _ = std::fs::create_dir_all(logs_dir);
    let _ = DESKTOP_LOG_DIR.set(logs_dir.to_path_buf());

    let panic_dir = logs_dir.to_path_buf();
    let previous = std::panic::take_hook();

    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "unknown location".to_string());
        let message = panic_payload_message(info.payload());

        stack_manager::append_desktop_log_in(&panic_dir, "panic", &format!("{message} ({location})"));
        previous(info);
    }));
}

/// How verbose [`ShellLogger`] is, from `RUST_LOG`.
///
/// An unparseable value must not silence the log: a typo'd `RUST_LOG=infoo`
/// leaving the app with no diagnostics at all is the worst possible reading of
/// an operator's intent, so anything `LevelFilter` cannot parse falls back to
/// the same Info default as an unset variable. Takes the value rather than
/// reading the env itself so a test can cover every branch without mutating
/// process env vars — which races the rest of `cargo test`, the same reason
/// stack_manager::choose_docker_host is split from its own probes.
fn configured_log_level(raw: Option<String>) -> log::LevelFilter {
    raw.and_then(|value| value.parse::<log::LevelFilter>().ok())
        .unwrap_or(log::LevelFilter::Info)
}

/// Drop the webview's cached frontend if the server images have moved since
/// the webview was last cleared. Returns whether a clear was issued.
///
/// The web app installs a service worker that precaches its bundle, and the
/// webview keeps it across launches — so after an upgrade the page the shell
/// navigates to would be served by LAST release's worker: old frontend, new
/// API, and a blank window with no asset request ever reaching the gateway.
/// The worker never updates itself because the stale bundle fails before its
/// registration code runs. See stack_manager::image_tag_change for the marker,
/// including why a missing one clears too.
///
/// A command rather than a step in `setup`, because WHEN this runs is the whole
/// fix. bootstrap.js calls it once check_stack_status_command says the gateway
/// is up on the bundled tag and immediately before window.location.replace():
/// any earlier — in `setup`, say — and a still-running previous stack could
/// hand the webview the old worker again between the clear and the redirect.
/// It takes cookies with it, so an upgrade costs one sign-in; that is the
/// price of a screen that renders.
///
/// The clear is dispatched, not awaited: wry hands WebKit an empty completion
/// handler. So Ok here means "asked", and the caller waits a beat before
/// navigating. The marker moves only on Ok — written any earlier, one failed
/// clear would leave the stale worker in place for good, since the next
/// launch would find the marker current and do nothing.
#[tauri::command]
fn forget_stale_frontend_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, StackPathsState>,
    bundled: tauri::State<'_, BundledImageTag>,
) -> bool {
    let paths = &state.0;
    let image_tag = bundled.0.as_str();
    if image_tag.is_empty() {
        return false;
    }

    let change = stack_manager::image_tag_change(&paths.data_dir, image_tag);
    if !change.changed {
        return false;
    }

    let from = change.previous.as_deref().unwrap_or("(no record)");
    let Some(window) = app.get_webview_window("main") else {
        stack_manager::append_desktop_log(paths, "upgrade", &format!("{from} -> {image_tag}, but no main window to clear"));
        return false;
    };

    match window.clear_all_browsing_data() {
        Ok(()) => {
            stack_manager::append_desktop_log(
                paths,
                "upgrade",
                &format!("{from} -> {image_tag}: clearing the webview's cached frontend"),
            );
            if let Err(e) = stack_manager::mark_image_tag_seen(&paths.data_dir, image_tag) {
                stack_manager::append_desktop_log(paths, "upgrade", &format!("could not record image tag: {e}"));
            }
            true
        }
        Err(e) => {
            stack_manager::append_desktop_log(
                paths,
                "upgrade",
                &format!("{from} -> {image_tag}: FAILED to clear the webview's cached frontend: {e}"),
            );
            false
        }
    }
}

fn main() {
    // Installed before anything can log. The file half stays dormant until
    // `install_file_logging` learns the data dir a few lines into `setup`.
    let level = configured_log_level(std::env::var("RUST_LOG").ok());
    if log::set_boxed_logger(Box::new(ShellLogger { level })).is_ok() {
        log::set_max_level(level);
    }

    tauri::Builder::default()
        .manage(PendingDeepLink::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // The updated version started while this, the old one, was still closing for the
            // update: it handed its launch here instead of running. Start it again once this one
            // has exited, then exit (see updater::install::prepare_self_restart_for_update).
            if args
                .iter()
                .any(|arg| arg == updater::RELAUNCH_AFTER_UPDATE_FLAG)
            {
                match updater::prepare_self_restart_for_update() {
                    Ok(()) => tray::quit(app, "restarting onto the updated app"),
                    Err(e) => log::error!("could not restart onto the updated app: {e}"),
                }
                return;
            }

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }

            // Windows/Linux deep-link delivery when the app is ALREADY running: the OS
            // launches a new instance with the URL as its one CLI arg, which
            // single-instance intercepts and hands us here instead of actually
            // starting a second process. Feed it to the deep-link plugin's own
            // parser/validator (it checks the arg against the configured schemes
            // and ignores anything that isn't a match) rather than re-implementing
            // that match ourselves — doing so also makes it emit the SAME
            // "deep-link://new-url" event our on_open_url listener below already
            // handles, so this path and every other one converge on one place.
            //
            // The link that STARTS the app (its first launch, not a relaunch)
            // never comes through here: see deliver_cold_start_deep_link.
            app.deep_link().handle_cli_arguments(args.iter());
        }))
        // Without its click handler. That script turned every `target="_blank"` click into a
        // `plugin:opener|open_url` call, which the Memory page is deliberately not granted
        // (capabilities/oidc-remote-deep-link.json), so the click was cancelled and went nowhere.
        // Those clicks now reach the windows' new-window handler (window_builder).
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(tauri_plugin_deep_link::init())
        // OS keychain for the web app's device key (`secure_set` / `secure_remove`, granted to
        // the remote origin in capabilities/remote-device-key.json). The page reads it only
        // through device_secure_get_command, which never returns the key (device_key.rs).
        .plugin(tauri_plugin_ci_auth::init())
        .setup(|app| {
            build_main_window(app.handle())?;

            let resource_dir = app.path().resource_dir()?;
            let data_dir = app.path().app_data_dir()?;

            // Before initialize_stack, not after: the logs dir is just
            // <data_dir>/logs, so it is knowable here, and a panic inside
            // initialize_stack is exactly the failure this is meant to explain.
            install_file_logging(&data_dir.join("logs"));

            let paths = stack_manager::initialize_stack(&resource_dir, &data_dir)?;
            let paths_for_log = paths.clone();
            stack_manager::append_desktop_log(
                &paths,
                "launch",
                &format!("v{} starting", updater::running_version()),
            );
            app.manage(StackPathsState(paths.clone()));
            // The device key stays here; the page gets short-lived tokens (device_key.rs).
            app.manage(device_key::DeviceTokens::for_gateway(
                stack_manager::gateway_proof_key(&paths.data_dir),
            ));
            let progress = stack_manager::new_progress();
            app.manage(StartupProgressState(progress.clone()));
            app.manage(local_model::LocalModelHandles::default());
            app.manage(local_model::recommended::Downloader::default());
            // initialize_stack has just read this same file to write .env, so a
            // failure here is one it already reported; the fallback only keeps
            // the shell from refusing to start over a readiness check.
            let bundled_tag = stack_manager::bundled_image_tag(&resource_dir).unwrap_or_default();
            app.manage(BundledImageTag(bundled_tag));

            tray::create_tray(app.handle())?;

            // Looks for a new version now and every four hours; installs nothing by itself.
            app.manage(app_update::AppUpdate::new(&data_dir));
            app_update::spawn_checks(app.handle().clone());
            app_update::spawn_old_image_removal(app.handle().clone());

            // Before the first `compose up`: the api reads this file from its
            // first request on (see presence.rs). The first beat is written
            // here rather than by the thread, so it is on disk before the stack
            // starts.
            let presence = Arc::new(presence::Presence::new(presence::dir(&paths.compose_dir)));
            presence.beat();
            app.manage(presence.clone());
            std::thread::spawn(move || loop {
                std::thread::sleep(presence::HEARTBEAT);
                if !presence.beat() {
                    break;
                }
            });

            // The listener every deep link delivered while the app runs (macOS/iOS's
            // RunEvent::Opened and our own warm-start relaunch handling above)
            // converges on — see dispatch_deep_link's doc comment.
            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    dispatch_deep_link(&deep_link_handle, url.as_str());
                }
            });
            deliver_cold_start_deep_link(app.handle());

            // Kick off the stack in the background so the window can appear
            // immediately instead of blocking startup on `docker compose up`
            // (which, on a first run, can take minutes to pull images). The
            // bootstrap page polls check_stack_status_command until it's
            // healthy, and separately calls start_stack_command itself — both
            // paths go through ensure_local_model_then_start_stack. Two guards
            // sit on that path and they answer different questions:
            // LocalModelHandles::resolve_once makes the FIRST `up` wait for a
            // finalised .env; stack_manager's START_IN_FLIGHT makes sure there
            // is only ONE `up` at all (see its doc comment for what two did).
            let app_handle = app.handle().clone();
            let startup_progress = progress.clone();
            tauri::async_runtime::spawn(async move {
                let join_result = tokio::task::spawn_blocking(move || {
                    ensure_local_model_then_start_stack(&app_handle, &paths, &startup_progress)
                })
                .await;

                match join_result {
                    Ok(Err(e)) => log::error!("initial start_stack failed: {e}"),
                    Err(join_error) => log::error!("initial start_stack panicked: {join_error}"),
                    Ok(Ok(())) => {}
                }
            });

            // Hide to tray on close instead of quitting — the stack keeps running.
            let paths_for_events = paths_for_log.clone();
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "linux")]
                hold_minimum_content_size(&window, app.config(), "main");

                let hide_target = window.clone();
                let event_paths = paths_for_events.clone();
                window.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            stack_manager::append_desktop_log(&event_paths, "window", "close requested — hiding to tray");
                            let _ = hide_target.hide();
                            api.prevent_close();
                        }
                        tauri::WindowEvent::Destroyed => {
                            stack_manager::append_desktop_log(&event_paths, "window", "destroyed");
                        }
                        _ => {}
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_gateway_url_command,
            check_stack_status_command,
            start_stack_command,
            stop_stack_command,
            get_stack_status_command,
            check_docker_available_command,
            check_docker_installed_command,
            open_logs_dir_command,
            open_docker_downloads_command,
            read_desktop_logs_command,
            get_local_model_status_command,
            get_recommended_model_command,
            download_recommended_model_command,
            get_startup_progress_command,
            open_external_url_command,
            take_pending_deep_link_command,
            forget_stale_frontend_command,
            device_secure_get_command,
            device_access_token_command,
            get_desktop_update_command,
            check_desktop_update_command,
            start_desktop_update_command,
            set_desktop_update_reminders_command,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Companion Memory desktop app");
}

/// Shared by main.rs's own startup task and start_stack_command — see the
/// call sites for why both need to go through the same
/// LocalModelHandles::resolve_once gate rather than each calling
/// stack_manager::start_stack directly.
fn ensure_local_model_then_start_stack(
    app_handle: &tauri::AppHandle,
    paths: &stack_manager::StackPaths,
    progress: &stack_manager::ProgressHandle,
) -> Result<(), String> {
    let handles = app_handle.state::<local_model::LocalModelHandles>();
    let apple_bridge_binary = match app_handle.path().resource_dir() {
        Ok(resource_dir) => resource_dir.join("resources/apple-bridge/ci-apple-bridge"),
        Err(e) => return Err(format!("Failed to resolve resource dir: {e}")),
    };

    if let Err(e) = handles.resolve_once(paths, &apple_bridge_binary) {
        log::error!("Local model resolution failed, continuing with defaults: {e}");
    }

    let started = stack_manager::start_stack_reporting(paths, progress);

    // Linux: with the api container up, check from inside it that it reaches
    // the model. After the start has reported ready, so the splash never waits
    // on it. See local_model::container_reach. Windows: check the chat model
    // against the Ollama the containers reach, if that could not be done
    // before the start (local_model::containers_ollama). The tray's Start does
    // the same.
    if started.is_ok() {
        handles.check_container_reach();
        handles.check_containers_model(paths);
    }

    started
}

#[tauri::command]
fn get_gateway_url_command() -> String {
    gateway_url()
}

/// The local Memory every page of this app comes from. bootstrap.js sends the main window
/// here once the stack is up (get_gateway_url_command). A link to it that asks for a new
/// window opens in a Memory window rather than the browser ([`new_window_target`]).
fn gateway_url() -> String {
    format!("http://127.0.0.1:{}", stack_manager::GATEWAY_PORT)
}

/// Ready means healthy AND our own gateway container running this build's
/// images with the port published. Health alone passes on the first poll after
/// an upgrade, because Quit leaves the previous release's containers running,
/// and it passes for any other program that answers on 127.0.0.1:8642. See
/// stack_manager::gateway_runs_image_tag for both.
#[tauri::command]
async fn check_stack_status_command(bundled: tauri::State<'_, BundledImageTag>) -> Result<bool, String> {
    if !stack_manager::is_healthy().await {
        return Ok(false);
    }

    let image_tag = bundled.0.clone();

    tokio::task::spawn_blocking(move || {
        // An unknown bundled tag skips the tag comparison, never the check that
        // the container answering is ours.
        if image_tag.is_empty() {
            stack_manager::gateway_serves_port()
        } else {
            stack_manager::gateway_runs_image_tag(&image_tag)
        }
    })
    .await
    .map_err(|e| format!("readiness check panicked: {e}"))
}

/// Kick off a start and return immediately.
///
/// This used to await the whole cold start — Ollama download, model pulls, every
/// image, and compose's own wait for `api` to become healthy — which is why the
/// splash could only show one frozen line for the length of it: the page was
/// blocked on this call before it ever reached its polling loop. The work now
/// runs in the background and reports through `get_startup_progress_command`.
///
/// Still routed through ensure_local_model_then_start_stack rather than
/// stack_manager::start_stack directly, so the model resolution happens before
/// the first `up` (LocalModelHandles::resolve_once). The bootstrap page calls
/// this moments after launch, while main.rs's own startup task is usually
/// mid-`up`; stack_manager's START_IN_FLIGHT is what turns that second call
/// into a no-op instead of a second, racing `docker compose up`.
#[tauri::command]
fn start_stack_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, StackPathsState>,
    progress: tauri::State<'_, StartupProgressState>,
) -> Result<(), String> {
    let paths = state.0.clone();
    let progress = progress.0.clone();

    // Here rather than in the task below: the splash asks for the progress as
    // soon as this returns.
    stack_manager::clear_last_outcome(&progress);

    tauri::async_runtime::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || {
            ensure_local_model_then_start_stack(&app, &paths, &progress)
        })
        .await;
    });

    Ok(())
}

/// What the splash renders: the current phase, the line to show, and the reason
/// if it failed.
#[tauri::command]
fn get_startup_progress_command(
    progress: tauri::State<'_, StartupProgressState>,
) -> stack_manager::StartupProgress {
    progress.0.lock().map(|p| p.clone()).unwrap_or_default()
}

#[tauri::command]
async fn stop_stack_command(state: tauri::State<'_, StackPathsState>) -> Result<(), String> {
    let paths = state.0.clone();
    tokio::task::spawn_blocking(move || stack_manager::stop_stack(&paths))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_stack_status_command(
    state: tauri::State<'_, StackPathsState>,
) -> Result<stack_manager::StackStatus, String> {
    Ok(stack_manager::probe_status(&state.0).await)
}

#[tauri::command]
fn check_docker_available_command() -> bool {
    stack_manager::is_docker_available()
}

#[tauri::command]
fn check_docker_installed_command() -> bool {
    stack_manager::is_docker_installed()
}

#[tauri::command]
fn open_logs_dir_command(app: tauri::AppHandle, state: tauri::State<'_, StackPathsState>) -> Result<(), String> {
    app.opener()
        .open_path(state.0.logs_dir.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_docker_downloads_command(app: tauri::AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("https://www.docker.com/products/docker-desktop/", None::<String>)
        .map_err(|e| e.to_string())
}

/// The allowlist behind [`open_external_url_command`] — this is the whole of
/// the check, so it is worth pinning on its own rather than only through a
/// command that needs a live `AppHandle` to call.
///
/// An exact `http://` / `https://` prefix, deliberately fail-closed: it rejects
/// scheme-relative (`//evil`), other schemes (`file:`, `smb:`, `javascript:`,
/// `data:`), and anything with leading whitespace, which is how a "just trim it
/// first" convenience would smuggle one of those through. Uppercase schemes are
/// rejected too even though the OS would honour them — the one caller
/// (OidcButton.tsx) builds its URL from a lowercase constant, so tightening
/// costs nothing real and keeps the rule a single comparison anyone can audit.
fn is_openable_external_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

/// How long a browser launcher gets to fail before the open counts as done.
///
/// An `xdg-open` that cannot run the browser exits non-zero within a moment.
/// One that started the browser in the foreground (a BROWSER program that only
/// returns when the browser closes) is still running after this. That is a
/// browser that opened.
#[cfg(target_os = "linux")]
const BROWSER_LAUNCH_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// Open `url` in the default browser. Fail when the launcher says it could not.
///
/// On Linux tauri_plugin_opener starts `xdg-open` detached and returns Ok as soon
/// as the process exists. So a launcher that then failed to run the browser (a
/// BROWSER pointing at a missing program, an http handler whose desktop entry is
/// gone) left Sign in with Companion account doing nothing: the system showed
/// its own error, desktop.log said "opened" and the window said nothing, because
/// its "Could not open your browser" message only shows when this command fails.
/// The same launchers are tried in the same order (open::commands, which the
/// plugin uses). The first one that starts gets BROWSER_LAUNCH_GRACE to fail.
/// When none starts, the error names every launcher tried and why it failed.
#[cfg(target_os = "linux")]
fn open_in_browser(_app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    use std::os::unix::process::CommandExt as _;
    use std::process::Stdio;

    let mut not_started = Vec::new();
    for mut command in open::commands(url) {
        let launcher = command.get_program().to_string_lossy().into_owned();
        // Detached from the app's process group and its output, as the plugin's
        // own launch is, so a browser started in the foreground outlives Quit.
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);

        match command.spawn() {
            Ok(child) => return launcher_outcome(child, &launcher, BROWSER_LAUNCH_GRACE),
            Err(e) => not_started.push(format!("{launcher}: {e}")),
        }
    }

    if not_started.is_empty() {
        return Err("no browser launcher could be started".to_string());
    }

    Err(not_started.join("; "))
}

/// macOS and Windows already report a launch that failed: the plugin waits for
/// `open` there and ShellExecute answers directly.
#[cfg(not(target_os = "linux"))]
fn open_in_browser(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    app.opener().open_url(url, None::<String>).map_err(|e| e.to_string())
}

/// What a started launcher did within `grace`: its exit status if it ended,
/// otherwise success. A launcher still running is left to finish on a thread
/// that waits for it, so it does not stay behind as a zombie.
#[cfg(target_os = "linux")]
fn launcher_outcome(
    mut child: std::process::Child,
    launcher: &str,
    grace: std::time::Duration,
) -> Result<(), String> {
    let deadline = std::time::Instant::now() + grace;

    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("{launcher} could not open the browser ({status})")),
            Ok(None) if std::time::Instant::now() >= deadline => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
            Err(e) => return Err(format!("{launcher}: {e}")),
        }
    }
}

/// Builds the window tauri.conf.json describes (`create: false` there, so Tauri
/// leaves it to this), with a handler for links that ask for a new window. Called
/// first thing in `setup`, which is where Tauri would have made it.
fn build_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    window_builder(app, &main_window_config(app))?.build()?;

    Ok(())
}

fn main_window_config(app: &tauri::AppHandle) -> tauri::utils::config::WindowConfig {
    app.config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .expect("tauri.conf.json describes the main window")
}

/// A builder for a window from `config` with the handler for links that ask for a new
/// window ([`open_new_window`]) and, on macOS, one that lets downloads through. Only a
/// builder takes them. The main window and every Memory window get them, so a link in a
/// Memory window is routed the same way.
fn window_builder<'a>(
    app: &'a tauri::AppHandle,
    config: &tauri::utils::config::WindowConfig,
) -> tauri::Result<tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>> {
    let handle = app.clone();
    let builder = tauri::WebviewWindowBuilder::from_config(app, config)?.on_new_window(move |url, _features| {
        open_new_window(&handle, &url);
        tauri::webview::NewWindowResponse::Deny
    });

    // Without a download handler WKWebView saves nothing, so Settings > Your data said that the
    // export was downloaded and there was no file. With one a file goes to Downloads under a name
    // that is still free. A Memory window replaces it with its own ([`memory_window_download`]).
    #[cfg(target_os = "macos")]
    let builder = builder.on_download(|_webview, _event| true);

    Ok(builder)
}

/// Where a link that asks for a new window goes.
#[derive(Debug, PartialEq, Eq)]
enum NewWindowTarget {
    /// One of Memory's own pages: a Memory window ([`open_memory_window`]).
    Memory,
    /// Any other http(s) address: the default browser ([`open_new_window_outside`]). A
    /// file Memory signs as a download goes there too.
    Browser,
    /// Anything else (`mailto:`, `tel:`, `about:blank`): nowhere.
    Refused,
}

/// Memory's own pages are the ones on `memory`'s origin: the same scheme, host and port,
/// compared on the parsed address. So `http://localhost:8642`, another port, https,
/// `127.0.0.1.example.com` and `127.0.0.1:8642@example.com` (whose host is example.com)
/// are all somewhere else. An address carrying a user name or password is too: Memory
/// never links to one. A file Memory signs as a download ([`is_signed_download`]) shows
/// no page, so it goes to the browser as it did before Memory windows.
fn new_window_target(url: &tauri::Url, memory: &tauri::Url) -> NewWindowTarget {
    if !is_openable_external_url(url.as_str()) {
        return NewWindowTarget::Refused;
    }

    if url.origin() == memory.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && !is_signed_download(url)
    {
        NewWindowTarget::Memory
    } else {
        NewWindowTarget::Browser
    }
}

/// A signed `/static/` file that Memory serves as a download. The API signs every file a
/// browser shouldn't show inline with an `attachment` disposition
/// (domains/files/services/downloadResponse.ts), which the link carries in its query. In
/// a Memory window such a file would leave the window blank. On Linux it stays blank for
/// good while WebKitGTK saves the file with nothing on screen. Elsewhere it stays blank
/// until the download catchers ([`hand_download_to_the_browser`]) close it again.
fn is_signed_download(url: &tauri::Url) -> bool {
    url.path().starts_with("/static/")
        && url.query_pairs().any(|(name, value)| {
            name.eq_ignore_ascii_case("response-content-disposition")
                && value
                    .trim_start()
                    .get(.."attachment".len())
                    .is_some_and(|start| start.eq_ignore_ascii_case("attachment"))
        })
}

/// A link that asks for a new window: `target="_blank"`, a Ctrl or Shift click or
/// `window.open`. In a browser that is a new tab. Help > Support and Docs, a file's
/// Open, the import guides and links in chat replies are built that way. These windows
/// have no tabs and WebView2 drops the request unless a handler takes it. Memory's own
/// pages open in a Memory window, which leaves this one where it was and is signed in
/// as it is. Other http(s) addresses go to the default browser. Anything else is
/// refused. Clicks only get here because the opener plugin's click script is off (see
/// its registration in `main`).
///
/// Runs on the main thread, so a window can be built here. On Windows that is after
/// WebView2's own callback has returned (wry posts it). On macOS and Linux it runs inside
/// the webview's callback, which builds a window there as Tauri's own example does.
fn open_new_window(app: &tauri::AppHandle, url: &tauri::Url) {
    let memory = tauri::Url::parse(&gateway_url()).expect("the gateway address parses");

    match new_window_target(url, &memory) {
        NewWindowTarget::Memory => open_memory_window(app, url),
        NewWindowTarget::Browser | NewWindowTarget::Refused => open_new_window_outside(app, url.as_str()),
    }
}

/// Labels of the windows that show Memory's own pages beside the main one: `memory-1`,
/// `memory-2` and on. capabilities/memory-window.json grants them by this prefix and no
/// other capability names them.
const MEMORY_WINDOW_LABEL_PREFIX: &str = "memory-";

/// How many Memory windows this run has opened. A closed window's label is never reused.
static MEMORY_WINDOWS_OPENED: AtomicU32 = AtomicU32::new(0);

/// A Memory window: the main window's size and title under its own label, showing `url`.
/// Not centred, so it doesn't land exactly on top of the main window. It opens at
/// `position` when one is given ([`beside_the_main_window`]). It uses the same WebView2
/// profile as every window of this app, so the page has the main window's cookies and
/// storage. A Companion account sign-in lives in the keychain instead, which
/// capabilities/memory-window.json lets the page reach as the main window's page does.
fn memory_window_config(
    main: &tauri::utils::config::WindowConfig,
    label: String,
    url: tauri::Url,
    position: Option<(f64, f64)>,
) -> tauri::utils::config::WindowConfig {
    tauri::utils::config::WindowConfig {
        label,
        create: true,
        url: tauri::WebviewUrl::External(url),
        center: false,
        x: position.map(|(x, _)| x),
        y: position.map(|(_, y)| y),
        ..main.clone()
    }
}

/// Where a Memory window opens on macOS: a little below and right of the main window.
/// tao centres a window that names no position there, so a Memory window, the main
/// window's size, would cover it exactly. Windows cascades a new window by itself and
/// Linux leaves it to the window manager, so neither asks for this.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn beside_the_main_window(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    const OFFSET: f64 = 32.0;

    let main = app.get_webview_window("main")?;
    let scale = main.scale_factor().ok()?;
    let position = main.outer_position().ok()?.to_logical::<f64>(scale);

    Some((position.x + OFFSET, position.y + OFFSET))
}

/// Opens one of Memory's own pages in a new Memory window. In the main window a file's
/// Open would replace the page the person was on with the bare file. The browser is
/// usually not signed in to Memory. If the window can't be built the address goes to
/// the browser like any other link.
fn open_memory_window(app: &tauri::AppHandle, url: &tauri::Url) {
    let Some(paths) = app.try_state::<StackPathsState>().map(|state| state.0.clone()) else {
        return;
    };
    let number = MEMORY_WINDOWS_OPENED.fetch_add(1, Ordering::Relaxed) + 1;
    #[cfg(target_os = "macos")]
    let position = beside_the_main_window(app);
    #[cfg(not(target_os = "macos"))]
    let position = None;
    let config = memory_window_config(
        &main_window_config(app),
        format!("{MEMORY_WINDOW_LABEL_PREFIX}{number}"),
        url.clone(),
        position,
    );
    let label = redacted_url_log_label(url.as_str());
    let shown = Arc::new(ShowedAPage::default());
    let built = window_builder(app, &config).and_then(|builder| {
        let page_loads = shown.clone();
        let builder = builder.on_page_load(move |_window, payload| page_loads.page_load(payload.event()));

        #[cfg(target_os = "macos")]
        let builder = {
            let handle = app.clone();
            let shown = shown.clone();
            builder.on_download(move |webview, event| memory_window_download(&handle, webview.window(), &shown, event))
        };

        builder.build()
    });

    match built {
        Ok(window) => {
            // The main window's minimum: GNOME would otherwise let this one shrink below it.
            #[cfg(target_os = "linux")]
            hold_minimum_content_size(&window, app.config(), "main");
            #[cfg(windows)]
            catch_blank_window_downloads(app, &window, shown, paths.clone());
            #[cfg(not(windows))]
            let _ = window;

            stack_manager::append_desktop_log(&paths, "open-url", &format!("opened new window in Memory {label}"));
        }
        Err(e) => {
            stack_manager::append_desktop_log(&paths, "open-url", &format!("FAILED new window in Memory {label}: {e}"));
            open_new_window_outside(app, url.as_str());
        }
    }
}

/// Whether a Memory window has shown a page yet. A Memory window opened on a file Memory
/// sends as a download (a CSV, say) never does: the webview saves the file and the window
/// stays blank.
///
/// Set when a page load starts, which every platform reports only once a navigation has
/// committed (WebView2's ContentLoading, WKWebView's didCommitNavigation, WebKitGTK's
/// Committed). A navigation that turned into a download never commits. WebView2 still
/// reports it as finished, so a finished load alone doesn't count. This is read instead
/// of the webview's address, which wry's macOS `url()` unwraps and would panic on for a
/// window that never had one.
#[derive(Default)]
struct ShowedAPage(AtomicBool);

impl ShowedAPage {
    fn page_load(&self, event: tauri::webview::PageLoadEvent) {
        if event == tauri::webview::PageLoadEvent::Started {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    #[cfg_attr(target_os = "linux", allow(dead_code))]
    fn get(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// A download that starts in a Memory window that hasn't shown a page: the address the
/// window was opened on is a download. It is cancelled by the caller, its address goes to
/// the browser (where every file went before Memory windows) and the blank window closes.
/// A download from a page the window shows is left to the webview, as in the main window.
///
/// Where that download is caught differs by platform:
/// - Windows: WebView2's own DownloadStarting event ([`catch_blank_window_downloads`]).
///   Tauri's download handler would hide WebView2's download bar for every download in
///   the window, so a file saved from a page there would reach Downloads with nothing on
///   screen.
/// - macOS: Tauri's download handler ([`memory_window_download`]). WKWebView has no
///   download bar. A window without a handler doesn't download at all.
/// - Linux: nowhere. WebKitGTK takes download handlers on the context every window
///   shares. Tauri's then cancels every download in the app once the window that set it
///   has closed. A file Memory signs as a download never opens a window
///   ([`is_signed_download`]). Any other address that turns out to be one (a type
///   WebKitGTK can't show) leaves a blank window. WebKitGTK saves the file to Downloads
///   as it does from the main window.
///
/// Runs on the main thread inside the webview's callback, so the window is closed from
/// another thread, after the callback has returned.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn hand_download_to_the_browser(app: &tauri::AppHandle, window: tauri::Window, url: &str) {
    if let Some(paths) = app.try_state::<StackPathsState>().map(|state| state.0.clone()) {
        let label = redacted_url_log_label(url);
        stack_manager::append_desktop_log(&paths, "open-url", &format!("download in a new Memory window, sent to the browser {label}"));
    }
    open_new_window_outside(app, url);
    std::thread::spawn(move || {
        let _ = window.close();
    });
}

/// Tauri's download handler for a Memory window on macOS ([`hand_download_to_the_browser`]).
/// Returns whether the download goes ahead.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn memory_window_download(
    app: &tauri::AppHandle,
    window: tauri::Window,
    shown: &ShowedAPage,
    event: tauri::webview::DownloadEvent<'_>,
) -> bool {
    match event {
        tauri::webview::DownloadEvent::Requested { url, .. } if !shown.get() => {
            hand_download_to_the_browser(app, window, url.as_str());
            false
        }
        _ => true,
    }
}

/// WebView2's DownloadStarting event for a Memory window on Windows
/// ([`hand_download_to_the_browser`]). A download the handler leaves alone keeps WebView2's
/// own download bar, which Tauri's handler would take away.
///
/// Called on the main thread right after the window is built (open_memory_window runs in
/// the new-window handler), where `with_webview` runs at once. So the handler is in place
/// before WebView2 can report the response to the window's first navigation.
#[cfg(windows)]
fn catch_blank_window_downloads(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    shown: Arc<ShowedAPage>,
    paths: stack_manager::StackPaths,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_4;
    use webview2_com::{take_pwstr, DownloadStartingEventHandler};
    use windows_core::{Interface, PWSTR};

    let handle = app.clone();
    let target = window.as_ref().window();
    let log_paths = paths.clone();
    let download_log_paths = paths.clone();
    let reached = window.with_webview(move |platform| {
        let handler = DownloadStartingEventHandler::create(Box::new(move |_webview, args| {
            let Some(args) = args else {
                return Ok(());
            };
            if shown.get() {
                return Ok(());
            }

            // A failure here leaves the download to WebView2 and the window blank, so it
            // is logged: WebView2 drops what the handler returns.
            let cancelled = || -> windows_core::Result<String> {
                let mut uri = PWSTR::null();
                // SAFETY: WebView2 COM calls on the main thread, inside WebView2's own
                // callback, on the args it handed over. take_pwstr frees the string Uri
                // allocated.
                unsafe {
                    args.DownloadOperation()?.Uri(&mut uri)?;
                    let url = take_pwstr(uri);
                    args.SetCancel(true)?;
                    Ok(url)
                }
            };
            match cancelled() {
                Ok(url) => hand_download_to_the_browser(&handle, target.clone(), &url),
                Err(e) => stack_manager::append_desktop_log(
                    &download_log_paths,
                    "open-url",
                    &format!("FAILED to hand a Memory window's download to the browser: {e}"),
                ),
            }

            Ok(())
        }));

        let mut token = 0i64;
        // SAFETY: WebView2 COM calls on the main thread, where with_webview runs this.
        let added = unsafe {
            platform
                .controller()
                .CoreWebView2()
                .and_then(|webview| webview.cast::<ICoreWebView2_4>())
                .and_then(|webview| webview.add_DownloadStarting(&handler, &mut token))
        };
        if let Err(e) = added {
            stack_manager::append_desktop_log(&log_paths, "open-url", &format!("FAILED to watch a Memory window's downloads: {e}"));
        }
    });

    if let Err(e) = reached {
        stack_manager::append_desktop_log(&paths, "open-url", &format!("FAILED to watch a Memory window's downloads: {e}"));
    }
}

/// An address [`open_new_window`] sends to the default browser, the way the sign-in
/// button's address goes there ([`open_external_url_command`]). Only http(s) ones.
///
/// Runs on the main thread, so the browser is started on another one.
fn open_new_window_outside(app: &tauri::AppHandle, url: &str) {
    let Some(paths) = app.try_state::<StackPathsState>().map(|state| state.0.clone()) else {
        return;
    };
    if !is_openable_external_url(url) {
        // Only the scheme: the rest of a mailto: link is someone's address.
        let scheme = url.split_once(':').map_or("?", |(scheme, _)| scheme);
        stack_manager::append_desktop_log(&paths, "open-url", &format!("REJECTED new window {scheme}: link, not http(s)"));
        return;
    }

    let label = redacted_url_log_label(url).to_string();
    let app = app.clone();
    let url = url.to_string();
    std::thread::spawn(move || {
        let opened = open_in_browser(&app, &url);
        if stays_out_of_the_log(&url) {
            return;
        }
        match opened {
            Ok(()) => stack_manager::append_desktop_log(&paths, "open-url", &format!("opened new window {label}")),
            Err(e) => stack_manager::append_desktop_log(&paths, "open-url", &format!("FAILED new window {label}: {e}")),
        }
    });
}

/// Whether nothing at all is logged about opening `url`. The help card in Chat links to a finder
/// for crisis helplines. That somebody opened it must not end up in desktop.log, which the UI
/// invites them to paste into a bug report.
fn stays_out_of_the_log(url: &str) -> bool {
    tauri::Url::parse(url)
        .is_ok_and(|url| url.domain().is_some_and(|host| host.trim_start_matches("www.") == "findahelpline.com"))
}

/// Open an arbitrary URL in the system's default browser. The one caller today is
/// "Sign in with CI Portal" (see OidcButton.tsx): OAuth must run in a browser the
/// user already trusts and may already be signed into, not this app's own webview.
/// Restricted to http(s) so a compromised webview can't use this as a generic
/// local-file/other-scheme open primitive.
///
/// Async because open_in_browser can wait out BROWSER_LAUNCH_GRACE. A
/// synchronous command runs on the main thread, which would freeze the window.
#[tauri::command]
async fn open_external_url_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, StackPathsState>,
    url: String,
) -> Result<(), String> {
    // Logged on every path on purpose, including rejection. This is the sign-in
    // button: when it does nothing, the only question that matters is whether
    // the command was even reached and what happened — and the frontend can
    // only console.error into a devtools nobody has open. The URL itself is
    // never logged in full: it can carry a `signup_code` invite credential
    // (OidcButton.tsx), and desktop.log is a file the UI invites the user to
    // paste into a bug report.
    let label = redacted_url_log_label(&url).to_string();

    if !is_openable_external_url(&url) {
        stack_manager::append_desktop_log(&state.0, "open-url", &format!("REJECTED {label}: not an http(s) URL"));
        return Err("open_external_url_command only accepts http(s) URLs".to_string());
    }

    let result = tokio::task::spawn_blocking(move || open_in_browser(&app, &url))
        .await
        .map_err(|e| format!("Task join error: {e}"))
        .and_then(|opened| opened);

    match &result {
        Ok(()) => stack_manager::append_desktop_log(&state.0, "open-url", &format!("opened {label}")),
        Err(e) => stack_manager::append_desktop_log(&state.0, "open-url", &format!("FAILED {label}: {e}")),
    }

    result
}

/// Drain (return and clear) any deep-link URL that reached this process before the
/// frontend had a listener up — see PendingDeepLink's doc comment for why this
/// exists alongside the live `companion-deep-link` DOM event.
#[tauri::command]
fn take_pending_deep_link_command(state: tauri::State<'_, PendingDeepLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut pending| pending.take())
}

#[tauri::command]
fn read_desktop_logs_command(state: tauri::State<'_, StackPathsState>) -> String {
    stack_manager::read_desktop_logs(&state.0, 200)
}

/// `None` while resolution is still in flight (or the initial background
/// task hasn't gotten there yet) — the bootstrap page/tray should treat that
/// as "figuring out the local model" rather than an error.
#[tauri::command]
fn get_local_model_status_command(
    state: tauri::State<'_, local_model::LocalModelHandles>,
) -> Option<local_model::LocalModelResolution> {
    state.status()
}

/// Settings > Model asks this whether to offer "Download recommended model"
/// and, while a download runs, how far it has got. See
/// local_model::recommended. Lists the models of the user's own Ollama, so it
/// runs off the main thread.
#[tauri::command]
async fn get_recommended_model_command(
    app: tauri::AppHandle,
) -> Result<local_model::recommended::RecommendedModelStatus, String> {
    tokio::task::spawn_blocking(move || recommended_model_status(&app))
        .await
        .map_err(|e| format!("Task join error: {e}"))
}

/// Settings > Model's "Download recommended model". Returns once the download
/// has started; the page follows it with get_recommended_model_command.
#[tauri::command]
async fn download_recommended_model_command(
    app: tauri::AppHandle,
) -> Result<local_model::recommended::RecommendedModelStatus, String> {
    tokio::task::spawn_blocking(move || {
        let paths = app.state::<StackPathsState>().0.clone();
        local_model::recommended::start(
            &paths,
            resolved_chat_backend(&app),
            &app.state::<local_model::recommended::Downloader>(),
        )?;

        Ok(recommended_model_status(&app))
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

fn recommended_model_status(app: &tauri::AppHandle) -> local_model::recommended::RecommendedModelStatus {
    let paths = &app.state::<StackPathsState>().0;

    local_model::recommended::status(
        paths,
        resolved_chat_backend(app),
        &app.state::<local_model::recommended::Downloader>(),
    )
}

/// The page's keychain read: tauri-plugin-ci-auth's `secure_get`, except that the device key
/// itself always reads as absent. See device_key.rs.
#[tauri::command]
async fn device_secure_get_command(
    auth: tauri::State<'_, Arc<tauri_plugin_ci_auth::AuthState>>,
    key: String,
) -> Result<device_key::SecureValue, tauri_plugin_ci_auth::AuthError> {
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || device_key::page_secure_get(&auth, &key))
        .await
        .map_err(|_| tauri_plugin_ci_auth::AuthError::InternalError)?
}

/// A short-lived access token for the device key, which never leaves Rust. See device_key.rs.
#[tauri::command]
async fn device_access_token_command(
    auth: tauri::State<'_, Arc<tauri_plugin_ci_auth::AuthState>>,
    tokens: tauri::State<'_, device_key::DeviceTokens>,
    refresh: Option<bool>,
) -> Result<device_key::DeviceAccessToken, String> {
    Ok(tokens
        .resolve(auth.inner().clone(), refresh.unwrap_or(false), device_key::now_ms())
        .await)
}

/// Settings > App updates: this version, the last check's answer and any update running. Asks
/// nothing of the network. See app_update.rs.
///
/// These four are async so they never run on the main thread: they update the tray menu and a
/// menu change from another thread waits for the main thread.
#[tauri::command]
async fn get_desktop_update_command(
    app: tauri::AppHandle,
) -> Result<app_update::DesktopUpdateStatus, String> {
    tokio::task::spawn_blocking(move || app.state::<app_update::AppUpdate>().status())
        .await
        .map_err(|e| format!("Task join error: {e}"))
}

/// "Check now": asks the update feed and returns what it said.
#[tauri::command]
async fn check_desktop_update_command(
    app: tauri::AppHandle,
) -> Result<app_update::DesktopUpdateStatus, String> {
    tokio::task::spawn_blocking(move || app_update::check_now(&app))
        .await
        .map_err(|e| format!("Task join error: {e}"))
}

/// "Update and restart": starts the update to the newest version and returns at once. Takes no
/// argument, so the page cannot choose what is downloaded: the version, the installer and the images
/// all come from the signed release manifest. The page follows it with get_desktop_update_command.
#[tauri::command]
async fn start_desktop_update_command(
    app: tauri::AppHandle,
) -> Result<app_update::DesktopUpdateStatus, String> {
    tokio::task::spawn_blocking(move || app_update::start(&app))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

/// "Tell me when an update is ready", kept in this app's data folder so the tray follows it too.
#[tauri::command]
async fn set_desktop_update_reminders_command(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<app_update::DesktopUpdateStatus, String> {
    tokio::task::spawn_blocking(move || app_update::set_reminders(&app, enabled))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

/// What serves chat, once this launch's local-model resolution has finished.
fn resolved_chat_backend(app: &tauri::AppHandle) -> Option<local_model::ChatBackend> {
    app.state::<local_model::LocalModelHandles>().status().map(|status| status.chat_backend)
}

#[cfg(test)]
mod tests {
    use super::*;
    use log::Log;

    /// desktop.log is the file the UI's "View Logs" button opens and the user
    /// is invited to paste into a bug report, so an OAuth `code` — or, for the
    /// outgoing sign-in URL, a `signup_code` invite credential — reaching it is
    /// a credential leak with a long tail. Every branch of the redaction is
    /// covered because the fallback (`unwrap_or(url)`) is what runs for the
    /// links that carry no query at all.
    #[test]
    fn a_urls_query_string_never_reaches_the_log() {
        assert_eq!(
            redacted_url_log_label("companion://auth/callback?code=4/0AY0e-g7&state=xyzzy"),
            "companion://auth/callback"
        );
        assert_eq!(
            redacted_url_log_label("https://ci-server.localhost/api/authenticate/oidc?client=native&signup_code=abc123"),
            "https://ci-server.localhost/api/authenticate/oidc"
        );
        // No query: the whole URL is already safe, and must survive intact
        // rather than being truncated to nothing.
        assert_eq!(redacted_url_log_label("companion://auth/callback"), "companion://auth/callback");
        assert_eq!(redacted_url_log_label(""), "");
        // A bare `?` still redacts to the path — the split always yields a
        // first element, so this can never fall through to logging the rest.
        assert_eq!(redacted_url_log_label("companion://x?"), "companion://x");
        // Tokens in a fragment, with or without a query before it.
        assert_eq!(
            redacted_url_log_label("http://127.0.0.1:8642/oauth/callback#access_token=abc"),
            "http://127.0.0.1:8642/oauth/callback"
        );
        assert_eq!(redacted_url_log_label("http://127.0.0.1:8642/x?a=1#t=2"), "http://127.0.0.1:8642/x");
    }

    /// The address on Chat's help card (CrisisHelp.tsx), as the webview hands it over. Every
    /// other link keeps its line, which is how a link that does nothing gets found.
    #[test]
    fn opening_the_helpline_finder_never_reaches_the_log() {
        assert!(stays_out_of_the_log("https://findahelpline.com/"));
        assert!(stays_out_of_the_log("https://findahelpline.com"));
        assert!(stays_out_of_the_log("https://www.findahelpline.com/countries/us?lang=es"));

        assert!(!stays_out_of_the_log("https://ci.computer/"));
        assert!(!stays_out_of_the_log("https://example.com/findahelpline.com"));
        assert!(!stays_out_of_the_log("https://findahelpline.com.example.com/"));
        assert!(!stays_out_of_the_log(""));
    }

    /// The webview is the untrusted side of this boundary: a compromised page
    /// (or a malicious deep link that reached the frontend) can invoke this
    /// command with any string, and the OS opener will happily act on
    /// `file:///` or `smb://`. Only http(s) may get through.
    #[test]
    fn only_http_and_https_urls_may_be_handed_to_the_os_opener() {
        assert!(is_openable_external_url("https://hub.ci.computer/oauth/authorize?client_id=x"));
        assert!(is_openable_external_url("http://127.0.0.1:8642/"));

        assert!(!is_openable_external_url("file:///etc/passwd"));
        assert!(!is_openable_external_url("smb://192.168.1.9/share"));
        assert!(!is_openable_external_url("javascript:alert(1)"));
        assert!(!is_openable_external_url("data:text/html,<script>alert(1)</script>"));
        // Scheme-relative — the browser would resolve it, the opener would not,
        // and either way it is not what this command promises to accept.
        assert!(!is_openable_external_url("//evil.example.com"));
        assert!(!is_openable_external_url(""));
        // Leading whitespace is the classic way past a prefix check that
        // trims first; this one deliberately does not trim.
        assert!(!is_openable_external_url(" https://example.com"));
        assert!(!is_openable_external_url("\thttps://example.com"));
        // Fail-closed on case, as documented on the function.
        assert!(!is_openable_external_url("HTTPS://example.com"));
        // A prefix that merely starts the same way is not the scheme.
        assert!(!is_openable_external_url("https:/example.com"));
        assert!(!is_openable_external_url("httpsx://example.com"));
    }

    /// The launcher's exit is what tells the window whether a browser opened:
    /// an early non-zero exit is the failure the sign-in button must show. A
    /// launcher still running after the grace period is a browser that
    /// started in the foreground, not a failure.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_launcher_that_fails_within_the_grace_period_is_reported() {
        let grace = std::time::Duration::from_secs(5);
        let spawn = |script: &str| {
            std::process::Command::new("sh").args(["-c", script]).spawn().expect("sh starts")
        };

        assert_eq!(launcher_outcome(spawn("exit 0"), "xdg-open", grace), Ok(()));

        let failed = launcher_outcome(spawn("exit 3"), "xdg-open", grace).unwrap_err();
        assert!(failed.starts_with("xdg-open could not open the browser"), "{failed}");

        let started = std::time::Instant::now();
        let short = std::time::Duration::from_millis(200);
        assert_eq!(launcher_outcome(spawn("sleep 5"), "xdg-open", short), Ok(()));
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "it must not wait for the browser to close");
    }

    /// The panic hook exists because a packaged .app has no stderr, so this
    /// string is the *only* record of a crash during launch. `panic!` boxes a
    /// `&'static str` only for a literal with no formatting; everything else —
    /// including every `.expect(&format!(...))` and every `unwrap()` on an
    /// `Err` — boxes a `String`, so dropping that second branch would blank out
    /// the message for most real failures while still passing a naive test.
    #[test]
    fn both_panic_payload_shapes_survive_into_the_log_line() {
        assert_eq!(panic_payload_message(&"bundle.icon must be configured"), "bundle.icon must be configured");

        let formatted: String = format!("Failed to copy bundled resource {}", "docker-compose.yml");
        assert_eq!(
            panic_payload_message(&formatted),
            "Failed to copy bundled resource docker-compose.yml"
        );

        // panic_any with a non-string payload is rare but must not be rendered
        // as an empty line — "something panicked, no message" is still the
        // difference between a silent launch failure and a explicable one.
        assert_eq!(panic_payload_message(&42i32), "panic with no message");
    }

    /// The real payloads, taken from actual unwinds rather than hand-boxed
    /// values — this is what proves the downcast targets match what the runtime
    /// stores, which the assertions above assume.
    #[test]
    fn panic_payloads_taken_from_a_real_unwind_are_rendered() {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));

        let literal = std::panic::catch_unwind(|| panic!("a literal panic")).unwrap_err();
        let formatted = std::panic::catch_unwind(|| panic!("formatted {}", 7)).unwrap_err();

        std::panic::set_hook(previous);

        assert_eq!(panic_payload_message(literal.as_ref()), "a literal panic");
        assert_eq!(panic_payload_message(formatted.as_ref()), "formatted 7");
    }

    #[test]
    fn an_unreadable_rust_log_falls_back_to_info_rather_than_silence() {
        assert_eq!(configured_log_level(Some("debug".to_string())), log::LevelFilter::Debug);
        assert_eq!(configured_log_level(Some("WARN".to_string())), log::LevelFilter::Warn);
        assert_eq!(configured_log_level(Some("off".to_string())), log::LevelFilter::Off);

        assert_eq!(configured_log_level(None), log::LevelFilter::Info);
        assert_eq!(configured_log_level(Some("infoo".to_string())), log::LevelFilter::Info);
        assert_eq!(configured_log_level(Some(String::new())), log::LevelFilter::Info);
        // env_logger's per-module syntax is not LevelFilter syntax; it parses
        // as garbage here, and garbage must not mean "log nothing".
        assert_eq!(
            configured_log_level(Some("ci_server_desktop=trace".to_string())),
            log::LevelFilter::Info
        );
    }

    /// `Level` sorts most-severe-first (Error < Warn < Info), so the comparison
    /// in `enabled` reads backwards at a glance and is easy to invert — an
    /// inversion that would either log nothing or log everything, including at
    /// Off.
    #[test]
    fn the_shell_logger_admits_records_at_or_above_its_level() {
        let metadata = |level| log::Metadata::builder().level(level).target("test").build();
        let logger = ShellLogger { level: log::LevelFilter::Warn };

        assert!(logger.enabled(&metadata(log::Level::Error)));
        assert!(logger.enabled(&metadata(log::Level::Warn)));
        assert!(!logger.enabled(&metadata(log::Level::Info)));
        assert!(!logger.enabled(&metadata(log::Level::Debug)));

        let silent = ShellLogger { level: log::LevelFilter::Off };
        assert!(!silent.enabled(&metadata(log::Level::Error)));

        let verbose = ShellLogger { level: log::LevelFilter::Trace };
        assert!(verbose.enabled(&metadata(log::Level::Trace)));
    }

    /// Tauri builds a config window before `setup` and with no new-window handler, so
    /// a link that asks for one did nothing. build_main_window makes this one with a
    /// handler, which only works while the config leaves it out.
    #[test]
    fn the_app_builds_the_main_window_itself() {
        let config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses");

        let main = config.app.windows.iter().find(|window| window.label == "main").expect("a main window");
        assert!(!main.create, "Tauri would make a second main window, without the handler");
        assert_eq!(config.app.windows.len(), 1);
    }

    fn url(address: &str) -> tauri::Url {
        tauri::Url::parse(address).expect("a valid address")
    }

    /// Memory's own pages open in a Memory window, where the person is signed in. The check
    /// is the whole origin: a look-alike host, another port or https is somewhere else and
    /// goes to the browser like any outside link.
    #[test]
    fn only_memorys_own_origin_opens_in_a_memory_window() {
        let memory = url("http://127.0.0.1:8642");
        let target = |address: &str| new_window_target(&url(address), &memory);

        // A file's Open (a signed /static/ link), a page and an agent chat's connect page.
        assert_eq!(
            target("http://127.0.0.1:8642/static/files/0b7e5c1a-2f4d-4a8e-9c3b-5d6e7f8a9b0c?X-Amz-Signature=abc"),
            NewWindowTarget::Memory
        );
        assert_eq!(target("http://127.0.0.1:8642/memory/places"), NewWindowTarget::Memory);
        assert_eq!(target("http://127.0.0.1:8642/connect/openclaw?token=x"), NewWindowTarget::Memory);
        assert_eq!(target("http://127.0.0.1:8642"), NewWindowTarget::Memory);

        // A file Memory signs as a download shows no page, so it goes to the browser as every
        // file did before Memory windows. One shown inline (a PDF, an image) stays in Memory.
        assert_eq!(
            target(
                "http://127.0.0.1:8642/static/files/0b7e5c1a-2f4d-4a8e-9c3b-5d6e7f8a9b0c\
                 ?response-content-disposition=attachment%3B%20filename%3D%22notes.csv%22&X-Amz-Signature=abc"
            ),
            NewWindowTarget::Browser
        );
        assert_eq!(
            target(
                "http://127.0.0.1:8642/static/files/0b7e5c1a-2f4d-4a8e-9c3b-5d6e7f8a9b0c\
                 ?response-content-disposition=ATTACHMENT&X-Amz-Signature=abc"
            ),
            NewWindowTarget::Browser
        );
        assert_eq!(
            target(
                "http://127.0.0.1:8642/static/files/0b7e5c1a-2f4d-4a8e-9c3b-5d6e7f8a9b0c\
                 ?response-content-type=application%2Fpdf&X-Amz-Signature=abc"
            ),
            NewWindowTarget::Memory
        );
        // Only a signed file is read that way: a page whose query says the same is a page.
        assert_eq!(
            target("http://127.0.0.1:8642/memory/places?response-content-disposition=attachment"),
            NewWindowTarget::Memory
        );

        // Another scheme, host or port.
        assert_eq!(target("https://127.0.0.1:8642/memory/places"), NewWindowTarget::Browser);
        assert_eq!(target("http://localhost:8642/memory/places"), NewWindowTarget::Browser);
        assert_eq!(target("http://[::1]:8642/memory/places"), NewWindowTarget::Browser);
        assert_eq!(target("http://127.0.0.1:8643/memory/places"), NewWindowTarget::Browser);
        assert_eq!(target("http://127.0.0.1/memory/places"), NewWindowTarget::Browser);

        // Look-alikes: the host is what counts, not how the address starts or what it carries.
        assert_eq!(target("http://127.0.0.1.example.com:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://127.0.0.1:8642@example.com/"), NewWindowTarget::Browser);
        assert_eq!(target("http://example.com/?next=http://127.0.0.1:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://user@127.0.0.1:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://user:secret@127.0.0.1:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://example.com\\@127.0.0.1:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://localhost.:8642/"), NewWindowTarget::Browser);
        assert_eq!(target("http://[::ffff:127.0.0.1]:8642/"), NewWindowTarget::Browser);

        // Other spellings of 127.0.0.1:8642 are Memory. The window is sent to the parsed
        // address, so it loads the host and port that were checked.
        for spelling in [
            "HTTP://127.0.0.1:8642/memory/places",
            "http://127.0.0.1.:8642/memory/places",
            "http://2130706433:8642/memory/places",
            "http://0x7f.0.0.1:8642/memory/places",
            "http://127.0.0.1:08642/memory/places",
        ] {
            assert_eq!(target(spelling), NewWindowTarget::Memory, "{spelling}");
            assert_eq!(url(spelling).as_str(), "http://127.0.0.1:8642/memory/places");
        }
        // A backslash ends the host as a slash does, in the parser and in WebView2 alike.
        assert_eq!(target("http://127.0.0.1:8642\\@example.com/"), NewWindowTarget::Memory);
        assert_eq!(url("http://127.0.0.1:8642\\@example.com/").host_str(), Some("127.0.0.1"));

        // Outside links still go to the browser. Other schemes go nowhere.
        assert_eq!(target("https://ci.computer/support"), NewWindowTarget::Browser);
        assert_eq!(target("mailto:someone@example.com"), NewWindowTarget::Refused);
        assert_eq!(target("tel:+15551234567"), NewWindowTarget::Refused);
        assert_eq!(target("about:blank"), NewWindowTarget::Refused);
        assert_eq!(target("javascript:alert(1)"), NewWindowTarget::Refused);
        assert_eq!(target("file:///C:/Windows/win.ini"), NewWindowTarget::Refused);
        assert_eq!(target("data:text/html,<script>alert(1)</script>"), NewWindowTarget::Refused);
        assert_eq!(target("ws://127.0.0.1:8642/"), NewWindowTarget::Refused);
        assert_eq!(target("view-source:http://127.0.0.1:8642/"), NewWindowTarget::Refused);
        // A blob: address has the origin of the page that made it, Memory's here. The scheme
        // check comes first, so it is refused like every other non-http(s) address.
        let blob = "blob:http://127.0.0.1:8642/0b7e5c1a-2f4d-4a8e-9c3b-5d6e7f8a9b0c";
        assert_eq!(url(blob).origin(), memory.origin());
        assert_eq!(target(blob), NewWindowTarget::Refused);
    }

    /// The origin the routing compares with is the one bootstrap.js sends the main window
    /// to, so the two can't drift apart.
    #[test]
    fn the_address_the_main_window_is_sent_to_is_memorys_own() {
        let memory = url(&gateway_url());
        let page = url(&format!("{}/memory/places", get_gateway_url_command()));

        assert_eq!(new_window_target(&page, &memory), NewWindowTarget::Memory);
        assert_eq!(memory.port(), Some(stack_manager::GATEWAY_PORT));
    }

    /// A Memory window that hasn't shown a page was sent to a download (a CSV's Open), so
    /// the download goes to the browser and the window closes. One that has shown a page
    /// keeps its downloads. A navigation that turned into a download is reported as
    /// finished by WebView2 but never as started, so only a start counts.
    #[test]
    fn only_a_window_left_blank_hands_its_download_to_the_browser() {
        use tauri::webview::PageLoadEvent;

        let shown = ShowedAPage::default();
        assert!(!shown.get());

        shown.page_load(PageLoadEvent::Finished);
        assert!(!shown.get());

        shown.page_load(PageLoadEvent::Started);
        assert!(shown.get());

        shown.page_load(PageLoadEvent::Finished);
        assert!(shown.get());
    }

    /// A Memory window is the main window's config under a label of its own: one that
    /// capabilities/memory-window.json names and the main window's capabilities don't.
    #[test]
    fn a_memory_window_is_the_main_window_under_its_own_label() {
        let config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses");
        let main = config.app.windows.iter().find(|window| window.label == "main").expect("a main window");
        let page = url("http://127.0.0.1:8642/memory/places");

        let window = memory_window_config(main, format!("{MEMORY_WINDOW_LABEL_PREFIX}1"), page.clone(), None);

        assert_eq!(window.label, "memory-1");
        assert_eq!(window.url, tauri::WebviewUrl::External(page.clone()));
        assert!(!window.center);
        assert_eq!((window.x, window.y), (None, None));
        assert_eq!((window.width, window.height), (main.width, main.height));
        assert_eq!((window.min_width, window.min_height), (main.min_width, main.min_height));
        assert_eq!(window.title, main.title);
        // The main window's own config is untouched: Tauri must still leave it to the app.
        assert!(!main.create);

        // On macOS it opens beside the main window rather than on top of it.
        let beside = memory_window_config(main, format!("{MEMORY_WINDOW_LABEL_PREFIX}2"), page, Some((132.0, 64.0)));
        assert_eq!((beside.x, beside.y), (Some(132.0), Some(64.0)));
        assert!(!beside.center);
    }

    /// A Memory window gets no more than the main window's Memory page: only
    /// memory-window.json names it, for the same origins, with a subset of the
    /// permissions the main window's remote capabilities grant and without the deep-link
    /// take. Every other capability names the main window alone, so none of them (the
    /// bootstrap page's included) reaches a Memory window.
    #[test]
    fn a_memory_window_reaches_no_more_than_the_main_windows_page() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut memory_window = None;
        let mut main_remote_urls = Vec::new();
        let mut main_remote_permissions = std::collections::BTreeSet::new();

        for entry in std::fs::read_dir(&dir).expect("capabilities/ is readable") {
            let path = entry.expect("a directory entry").path();
            // Tauri reads json, json5 and toml capabilities, in folders below this one too,
            // and skips any other file (a .DS_Store, an editor's swap file). This reads JSON
            // here only, so a capability anywhere else fails the test rather than going unchecked.
            assert!(!path.is_dir(), "{} holds capabilities this test doesn't read", path.display());
            match path.extension().and_then(|extension| extension.to_str()) {
                Some("json") => {}
                Some("json5" | "toml") => panic!("{} is a capability this test doesn't read", path.display()),
                _ => continue,
            }
            let capability: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&path).expect("readable")).expect("valid JSON");

            if capability["identifier"] == "memory-window" {
                memory_window = Some(capability);
                continue;
            }

            assert_eq!(capability["windows"], serde_json::json!(["main"]), "{} names other windows", path.display());

            if capability["local"] == false {
                main_remote_urls.push(capability["remote"]["urls"].clone());
                for permission in capability["permissions"].as_array().expect("a permission list") {
                    main_remote_permissions.insert(permission.as_str().expect("a permission name").to_string());
                }
            }
        }

        let memory_window = memory_window.expect("capabilities/memory-window.json");
        assert_eq!(memory_window["windows"], serde_json::json!([format!("{MEMORY_WINDOW_LABEL_PREFIX}*")]));
        assert_eq!(memory_window["local"], false);
        assert!(!main_remote_urls.is_empty());
        for urls in &main_remote_urls {
            assert_eq!(&memory_window["remote"]["urls"], urls, "a Memory window would be granted another origin");
        }

        let permissions: Vec<&str> = memory_window["permissions"]
            .as_array()
            .expect("a permission list")
            .iter()
            .map(|permission| permission.as_str().expect("a permission name"))
            .collect();
        for permission in &permissions {
            assert!(
                main_remote_permissions.contains(*permission),
                "{permission} is more than the main window's page has"
            );
        }
        assert!(!permissions.contains(&"allow-take-pending-deep-link-command"));
        assert!(permissions.contains(&"allow-device-access-token-command"), "a keychain sign-in would be signed out there");
    }

    /// The Linux size request is built from these numbers, so a config that stopped naming a
    /// minimum would quietly leave GNOME shrinking the window below it again.
    #[test]
    fn the_main_window_minimum_is_read_from_the_config() {
        let config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses");

        assert_eq!(configured_minimum(&config, "main"), (Some(960.0), Some(640.0)));
        assert_eq!(configured_minimum(&config, "no-such-window"), (None, None));

        // On Linux Tauri merges tauri.linux.conf.json over that file as a JSON merge patch,
        // which replaces arrays whole. A `windows` list there would drop the minimum at run time
        // while the check above still passed.
        let linux: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.linux.conf.json")).expect("tauri.linux.conf.json parses");
        assert!(
            linux.pointer("/app/windows").is_none(),
            "tauri.linux.conf.json would replace the window list, minimum included"
        );
    }

    /// On Linux the browser returns sign-in as `companion://oidc/callback?code=...`
    /// through the installed launcher. Tauri's default launcher says `Exec=<bin>`
    /// with no `%u`, so the app started with no URL and sign-in never finished.
    /// Both Linux packages have to use our template, and it has to keep the `%u`.
    #[test]
    fn the_linux_launcher_hands_the_sign_in_link_to_the_app() {
        let template = include_str!("../linux/companion-memory.desktop");
        assert!(
            template.lines().any(|line| line == "Exec={{exec}} %u"),
            "the launcher must pass the opened URL to the app as %u"
        );
        assert!(
            template.lines().any(|line| line == "MimeType={{mime_type}}"),
            "without MimeType the companion:// scheme has no handler at all"
        );

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.linux.conf.json")).expect("tauri.linux.conf.json parses");
        for package in ["deb", "rpm"] {
            assert_eq!(
                config["bundle"]["linux"][package]["desktopTemplate"], "linux/companion-memory.desktop",
                "the {package} package would fall back to Tauri's launcher, which drops the URL"
            );
        }
    }
}
