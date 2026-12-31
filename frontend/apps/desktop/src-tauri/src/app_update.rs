//! Memory Desktop's updates as the window and the tray see them.
//!
//! The app asks the update feed when it starts and every four hours (`spawn_checks`) and keeps
//! the last answer here. The web app's Settings > App updates and its reminder read it through
//! `get_desktop_update_command`, ask again with `check_desktop_update_command` and start an update
//! with `start_desktop_update_command` (main.rs; capabilities/remote-desktop-update.json grants
//! them to the page). The tray shows "Update to <version>" while one is ready. Every change is also
//! sent to the page as a `companion-desktop-update` DOM event, the way deep links reach it.
//!
//! Nothing installs without a click: the checks only look. The update itself is `updater`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::updater::{self, images, UpdateCheck, UpdatePhase};
use crate::{image_pins, stack_manager, tray, BundledImageTag, StackPathsState};

/// How often the app asks the feed while it runs.
pub(crate) const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);

/// The first check waits this long after launch, so it doesn't compete with the stack's start.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);

/// How long this version's server has to stay up before older versions' images are removed.
const SETTLED_AFTER: Duration = Duration::from_secs(10 * 60);

/// Present in the data folder when the person turned "Tell me when an update is ready" off.
const REMINDERS_OFF_MARKER: &str = "update-reminders-off";

/// The DOM event the page listens for.
pub(crate) const UPDATE_EVENT: &str = "companion-desktop-update";

/// A newer version, as the page shows it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
    pub version: String,
    /// The installer's size, when the release has one for this computer.
    pub app_size: Option<u64>,
    /// What is left to download of the new server images for this computer's Docker (zero when
    /// they are all here already), when the manifest says.
    pub server_size: Option<u64>,
    pub image_count: usize,
    /// Whether the app can install it itself. Not when the release has no installer in the format
    /// this app was installed from (an AppImage, for one): then the page links to the download.
    pub can_install: bool,
    /// Whether installing asks for the computer's password.
    pub asks_for_password: bool,
    /// The GitHub release, for "What's new" and for downloading it by hand.
    pub release_page: String,
}

/// An update that is running, or the one that failed last.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    /// The version being installed. Empty until the release has been checked again.
    pub version: String,
    pub phase: UpdatePhase,
    pub done_bytes: u64,
    pub total_bytes: Option<u64>,
    /// Set when it failed: what went wrong. This version keeps running.
    pub error: Option<String>,
}

/// Everything the page needs, in one answer.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateStatus {
    pub current_version: String,
    /// When the feed last answered (RFC 3339).
    pub last_checked: Option<String>,
    pub checking: bool,
    /// Why the last check failed, when it did.
    pub check_error: Option<String>,
    pub update: Option<AvailableUpdate>,
    pub progress: Option<UpdateProgress>,
    /// "Tell me when an update is ready".
    pub reminders: bool,
    /// Where every release can be downloaded by hand.
    pub releases_page: String,
}

#[derive(Default)]
struct State {
    last_checked: Option<chrono::DateTime<chrono::Utc>>,
    /// Checks under way: the launch's timer and Check now can overlap, and the first to finish
    /// must not say the other is done.
    checks_running: u32,
    /// How many updates have started. A check that began before the latest one must not clear
    /// that update's failure.
    update_runs: u64,
    /// How many checks have started, an update's own included. Numbers them, so an answer that
    /// comes back after a later check's doesn't replace it.
    checks_started: u64,
    /// The number of the check whose answer `check` and `check_error` hold.
    answered_check: u64,
    check_error: Option<String>,
    check: Option<UpdateCheck>,
    /// What is left to download of the server images for this computer's Docker, worked out at
    /// the check.
    server_size: Option<u64>,
    progress: Option<UpdateProgress>,
    reminders: bool,
}

/// The app's update state. Managed by Tauri.
pub struct AppUpdate {
    data_dir: PathBuf,
    state: Mutex<State>,
}

impl AppUpdate {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            state: Mutex::new(State {
                reminders: reminders_on(data_dir),
                ..State::default()
            }),
        }
    }

    pub fn status(&self) -> DesktopUpdateStatus {
        // Before the lock: the first current_host() asks the package database (dpkg-query, rpm).
        let (version, host) = (updater::running_version(), updater::current_host());
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        status_of(&state, &version, host)
    }

    fn with_state<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        change(&mut state)
    }
}

fn status_of(
    state: &State,
    current_version: &str,
    host: Option<updater::Host>,
) -> DesktopUpdateStatus {
    let update = state
        .check
        .as_ref()
        .filter(|check| check.update_available)
        .map(|check| AvailableUpdate {
            version: check.latest_version.clone(),
            app_size: check.installer.as_ref().map(|installer| installer.size),
            server_size: state.server_size,
            image_count: check
                .server
                .as_ref()
                .map_or(0, |server| server.unique().len()),
            can_install: check.installer.is_some(),
            asks_for_password: host.is_some_and(|host| host.asks_for_password()),
            release_page: updater::release_page(&check.latest_version),
        });
    DesktopUpdateStatus {
        current_version: current_version.to_string(),
        last_checked: state.last_checked.map(|at| at.to_rfc3339()),
        checking: state.checks_running > 0,
        check_error: state.check_error.clone(),
        update,
        progress: state.progress.clone(),
        reminders: state.reminders,
        releases_page: updater::RELEASES_PAGE.to_string(),
    }
}

/// What the tray shows for updates: "Update to <version>" while one is ready and the person wants
/// to hear about it and "Updating to <version>…" (not clickable) while one runs.
pub(crate) fn tray_item(status: &DesktopUpdateStatus) -> Option<(String, bool)> {
    if let Some(progress) = status.progress.as_ref().filter(|p| p.error.is_none()) {
        let version = if progress.version.is_empty() {
            status
                .update
                .as_ref()
                .map(|u| u.version.as_str())
                .unwrap_or_default()
        } else {
            progress.version.as_str()
        };
        let label = if version.is_empty() {
            "Updating…".to_string()
        } else {
            format!("Updating to {version}…")
        };
        return Some((label, false));
    }
    let update = status.update.as_ref()?;
    (status.reminders && update.can_install)
        .then(|| (format!("Update to {}", update.version), true))
}

fn reminders_on(data_dir: &Path) -> bool {
    !data_dir.join(REMINDERS_OFF_MARKER).exists()
}

fn write_reminders(data_dir: &Path, enabled: bool) -> Result<(), String> {
    let marker = data_dir.join(REMINDERS_OFF_MARKER);
    if enabled {
        match std::fs::remove_file(&marker) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Could not save the setting: {e}")),
        }
    } else {
        std::fs::write(
            &marker,
            "Memory Desktop shows no update reminders while this file exists.\n",
        )
        .map_err(|e| format!("Could not save the setting: {e}"))
    }
}

fn log(app: &AppHandle, message: &str) {
    if let Some(paths) = app.try_state::<StackPathsState>() {
        stack_manager::append_desktop_log(&paths.0, "update", message);
    }
}

/// Sends the status to the page as a `companion-desktop-update` event. `open_settings` asks it to
/// show Settings > App updates (the tray's "Update to" does).
fn notify_webview(app: &AppHandle, status: &DesktopUpdateStatus, open_settings: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let detail = serde_json::json!({ "status": status, "openSettings": open_settings });
    // serde_json writes a JSON value that is also a valid JS expression.
    let _ = window.eval(format!(
        "window.dispatchEvent(new CustomEvent('{UPDATE_EVENT}', {{ detail: {detail} }}));"
    ));
}

/// One publish at a time. Each reads the state and then changes the tray, so two at once could
/// apply an older status after a newer one (an "Update to" left in the menu after reminders were
/// turned off). Held across the tray change, which waits for the main thread: safe, because the
/// main thread never publishes (tray clicks start a thread, the commands run in spawn_blocking).
static PUBLISHING: Mutex<()> = Mutex::new(());

/// Brings the tray item and the page up to date with the state.
fn publish(app: &AppHandle, open_settings: bool) {
    let _one_at_a_time = PUBLISHING.lock().unwrap_or_else(|p| p.into_inner());
    let status = app.state::<AppUpdate>().status();
    tray::set_update_item(app, tray_item(&status));
    notify_webview(app, &status, open_settings);
}

/// Asks the feed now. Returns the status, which says whether it worked.
pub(crate) fn check_now(app: &AppHandle) -> DesktopUpdateStatus {
    let update = app.state::<AppUpdate>();
    if updater::update_in_progress() {
        return update.status();
    }
    let started = update.with_state(|state| {
        state.checks_running += 1;
        state.checks_started += 1;
        CheckStart {
            number: state.checks_started,
            update_runs: state.update_runs,
        }
    });
    publish(app, false);

    let result = updater::check_for_update(&updater::running_version());
    let server_size = result
        .as_ref()
        .ok()
        .and_then(|check| check.server.as_ref())
        .and_then(|server| {
            // Only what is not here yet. A release that keeps the server images of the one
            // installed downloads none of them, so saying 3.5 GB would put people off for nothing.
            // With Docker not answering (still starting at login, say) nothing is known about what
            // is here: no size, rather than every image counted as missing.
            crate::stack_manager::is_docker_available()
                .then(|| server.missing_size(&images::daemon_platform(), &mut images::DockerCli))?
        });
    update
        .with_state(|state| record_check(state, started, result, server_size, chrono::Utc::now()));
    if let Some(error) = update.status().check_error {
        log(app, &format!("Update check failed: {error}"));
    }
    publish(app, false);
    update.status()
}

/// What the state was when a check began.
#[derive(Debug, Clone, Copy)]
struct CheckStart {
    /// The check's place in `State::checks_started`.
    number: u64,
    /// How many updates had started.
    update_runs: u64,
}

/// Keeps what a check found.
///
/// The newest answer replaces everything an earlier one left. A failed check offers nothing
/// rather than the release an earlier check found, which the feed may now be refusing. An
/// earlier failed update is old news either way, but not one from an update that started while
/// this check was under way. Newest means started last: a check that began earlier and answers
/// later leaves the later check's answer alone. The launch's timer and Check now can overlap.
/// A failure can take 30 seconds to come.
fn record_check(
    state: &mut State,
    started: CheckStart,
    result: Result<UpdateCheck, String>,
    server_size: Option<u64>,
    now: chrono::DateTime<chrono::Utc>,
) {
    state.checks_running = state.checks_running.saturating_sub(1);
    if started.number < state.answered_check {
        return;
    }
    state.answered_check = started.number;
    if state.update_runs == started.update_runs
        && state.progress.as_ref().is_some_and(|p| p.error.is_some())
    {
        state.progress = None;
    }
    match result {
        Ok(check) => {
            state.last_checked = Some(now);
            state.check_error = None;
            state.check = Some(check);
            state.server_size = server_size;
        }
        Err(error) => {
            state.check_error = Some(error);
            state.check = None;
            state.server_size = None;
        }
    }
}

/// Asks the feed at launch and every [`CHECK_INTERVAL`] after.
pub(crate) fn spawn_checks(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK_DELAY);
        loop {
            check_now(&app);
            std::thread::sleep(CHECK_INTERVAL);
        }
    });
}

/// Removes the server images of versions before the previous one, once this version's server has
/// stayed up for [`SETTLED_AFTER`]. At every launch, so what one launch leaves the next one gets.
pub(crate) fn spawn_old_image_removal(app: AppHandle) {
    std::thread::spawn(move || {
        let image_tag = app.state::<BundledImageTag>().0.clone();
        images::remove_old_images_once_settled(
            &image_tag,
            &mut || {
                stack_manager::wait_until_healthy(Duration::ZERO, || true)
                    && stack_manager::gateway_runs_image_tag(&image_tag)
            },
            &mut || std::thread::sleep(SETTLED_AFTER),
            &|| {
                app.try_state::<StackPathsState>()
                    .map(|paths| image_pins::images(&paths.0.compose_dir))
                    .unwrap_or_default()
            },
            &mut images::DockerCli,
            &|message| log(&app, message),
        );
    });
}

pub(crate) fn set_reminders(app: &AppHandle, enabled: bool) -> Result<DesktopUpdateStatus, String> {
    let update = app.state::<AppUpdate>();
    write_reminders(&update.data_dir, enabled)?;
    update.with_state(|state| state.reminders = enabled);
    publish(app, false);
    Ok(update.status())
}

/// Starts the update to the newest version and returns at once; the page follows it through the
/// status. The release is checked again first, so what installs is what the feed says now.
pub(crate) fn start(app: &AppHandle) -> Result<DesktopUpdateStatus, String> {
    let guard = updater::UpdateGuard::acquire()?;
    let update = app.state::<AppUpdate>();
    let version = update.with_state(|state| {
        let version = state
            .check
            .as_ref()
            .filter(|check| check.update_available)
            .map(|check| check.latest_version.clone())
            .unwrap_or_default();
        state.update_runs += 1;
        state.progress = Some(UpdateProgress {
            version: version.clone(),
            phase: UpdatePhase::Preparing,
            done_bytes: 0,
            total_bytes: None,
            error: None,
        });
        version
    });
    log(
        app,
        &format!(
            "Update to {} started",
            if version.is_empty() {
                "the newest version"
            } else {
                &version
            }
        ),
    );
    publish(app, false);

    let app = app.clone();
    std::thread::spawn(move || {
        let _guard = guard;
        // A panic would otherwise end the thread with the progress still "running": the page and
        // the tray would say the update is getting ready until the app restarts. The panic itself
        // is in the desktop log (main.rs's panic hook).
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&app)))
            .unwrap_or_else(|_| {
                Err("The update stopped unexpectedly. The desktop log says why.".to_string())
            });
        match outcome {
            Ok(version) => {
                log(
                    &app,
                    &format!("Installed {version}; closing so the new version can start"),
                );
                tray::quit(&app, "closing for the update");
            }
            Err(error) => {
                app.state::<AppUpdate>().with_state(|state| {
                    let progress = state.progress.get_or_insert(UpdateProgress {
                        version: String::new(),
                        phase: UpdatePhase::Preparing,
                        done_bytes: 0,
                        total_bytes: None,
                        error: None,
                    });
                    progress.error = Some(error);
                });
                publish(&app, false);
            }
        }
    });
    Ok(update.status())
}

/// The update itself, on its own thread. Ok with the version once it is installed. A failure is
/// logged once: here before the update proper starts, by `updater::install::run_update` after.
fn run(app: &AppHandle) -> Result<String, String> {
    let check = updater::check_for_update(&updater::running_version())
        .and_then(|check| {
            if check.update_available {
                Ok(check)
            } else {
                Err(format!(
                    "Memory Desktop {} is the newest version.",
                    updater::running_version()
                ))
            }
        })
        .inspect_err(|error| log(app, &format!("Update not started: {error}")))?;
    let update = app.state::<AppUpdate>();
    let version = check.latest_version.clone();
    update.with_state(|state| {
        // The newest answer: a check that began before this update doesn't replace it.
        state.checks_started += 1;
        state.answered_check = state.checks_started;
        state.check = Some(check.clone());
        if let Some(progress) = state.progress.as_mut() {
            progress.version = version.clone();
        }
    });

    // The page is told when the phase changes and polls for the bytes in between.
    let last_published = Mutex::new((UpdatePhase::Preparing, Instant::now()));
    let report = |phase: UpdatePhase, done_bytes: u64, total_bytes: Option<u64>| {
        update.with_state(|state| {
            if let Some(progress) = state.progress.as_mut() {
                progress.phase = phase;
                progress.done_bytes = done_bytes;
                progress.total_bytes = total_bytes;
            }
        });
        let mut last = last_published.lock().unwrap_or_else(|p| p.into_inner());
        if last.0 != phase || last.1.elapsed() >= Duration::from_secs(2) {
            *last = (phase, Instant::now());
            drop(last);
            publish(app, false);
        }
    };
    let log_line = |message: &str| log(app, message);
    let image_tag = app.state::<BundledImageTag>().0.clone();
    updater::perform_update(&check, &image_tag, &report, &log_line)?;
    Ok(version)
}

/// The tray's "Update to <version>": shows the window on Settings > App updates and starts it.
pub(crate) fn start_from_tray(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Err(error) = start(app) {
        log(
            app,
            &format!("The tray could not start the update: {error}"),
        );
    }
    let status = app.state::<AppUpdate>().status();
    notify_webview(app, &status, true);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::images::{ImagePlatform, ServerImage, ServerImages};
    use crate::updater::{Host, HostOs, Installer};

    fn check(version: &str, installer: bool) -> UpdateCheck {
        UpdateCheck {
            latest_version: version.to_string(),
            update_available: true,
            installer: installer.then(|| Installer {
                url: format!("https://dl.ci.computer/memory/v{version}/linux/deb/x64/m.deb"),
                size: 4_500_000,
                sha256: "a".repeat(64),
                format: "deb",
            }),
            server: Some(ServerImages {
                image_tag: version.to_string(),
                images: vec![
                    ServerImage {
                        reference: format!("ghcr.io/companionintelligence/companion/api:{version}"),
                        platforms: [(
                            "linux/amd64".to_string(),
                            ImagePlatform {
                                size: 10,
                                layers: vec![],
                            },
                        )]
                        .into(),
                    },
                    ServerImage {
                        reference: format!("ghcr.io/companionintelligence/companion/api:{version}"),
                        platforms: Default::default(),
                    },
                ],
            }),
        }
    }

    const DEB: Option<Host> = Some(Host {
        os: HostOs::Linux,
        arch: "x86_64",
        format: "deb",
    });

    #[test]
    fn the_status_describes_a_ready_update() {
        let state = State {
            check: Some(check("2026.11.26", true)),
            server_size: Some(3_100_000_000),
            reminders: true,
            last_checked: Some(
                chrono::DateTime::parse_from_rfc3339("2026-11-30T09:14:00Z")
                    .unwrap()
                    .into(),
            ),
            ..State::default()
        };
        let status = status_of(&state, "2026.11.19", DEB);
        assert_eq!(status.current_version, "2026.11.19");
        assert_eq!(
            status.last_checked.as_deref(),
            Some("2026-11-30T09:14:00+00:00")
        );
        let update = status.update.clone().expect("update");
        assert_eq!(update.version, "2026.11.26");
        assert_eq!(update.app_size, Some(4_500_000));
        assert_eq!(update.server_size, Some(3_100_000_000));
        assert_eq!(update.image_count, 1);
        assert!(update.can_install && update.asks_for_password);
        assert!(update
            .release_page
            .ends_with("/releases/tag/desktop-v2026.11.26"));
        assert_eq!(
            tray_item(&status),
            Some(("Update to 2026.11.26".to_string(), true))
        );

        let json = serde_json::to_value(&status).expect("json");
        assert_eq!(json["update"]["appSize"], 4_500_000);
        assert_eq!(json["currentVersion"], "2026.11.19");
    }

    #[test]
    fn the_tray_offers_an_update_only_when_it_can_install_and_reminders_are_on() {
        let mut state = State {
            check: Some(check("2026.11.26", true)),
            reminders: false,
            ..State::default()
        };
        assert_eq!(tray_item(&status_of(&state, "2026.11.19", DEB)), None);

        state.reminders = true;
        state.check = Some(check("2026.11.26", false));
        let status = status_of(&state, "2026.11.19", DEB);
        assert!(!status.update.as_ref().unwrap().can_install);
        assert_eq!(tray_item(&status), None);

        state.check = Some(UpdateCheck {
            update_available: false,
            ..check("2026.11.19", true)
        });
        let status = status_of(&state, "2026.11.19", DEB);
        assert!(status.update.is_none());
        assert_eq!(tray_item(&status), None);
    }

    #[test]
    fn the_tray_says_an_update_is_running_and_drops_it_once_it_failed() {
        let mut state = State {
            check: Some(check("2026.11.26", true)),
            reminders: false,
            progress: Some(UpdateProgress {
                version: "2026.11.26".to_string(),
                phase: UpdatePhase::Images,
                done_bytes: 1,
                total_bytes: Some(2),
                error: None,
            }),
            ..State::default()
        };
        // Even with reminders off: the person started it.
        assert_eq!(
            tray_item(&status_of(&state, "2026.11.19", DEB)),
            Some(("Updating to 2026.11.26…".to_string(), false))
        );
        state.progress.as_mut().unwrap().version.clear();
        state.check = None;
        assert_eq!(
            tray_item(&status_of(&state, "2026.11.19", DEB)),
            Some(("Updating…".to_string(), false))
        );
        state.progress.as_mut().unwrap().error = Some("docker pull failed".to_string());
        assert_eq!(tray_item(&status_of(&state, "2026.11.19", DEB)), None);
    }

    #[test]
    fn the_reminder_setting_is_kept_on_this_computer() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(reminders_on(dir.path()));
        write_reminders(dir.path(), false).expect("off");
        assert!(!reminders_on(dir.path()));
        assert!(!AppUpdate::new(dir.path()).status().reminders);
        write_reminders(dir.path(), true).expect("on");
        write_reminders(dir.path(), true).expect("on twice");
        assert!(reminders_on(dir.path()));
        assert!(AppUpdate::new(dir.path()).status().reminders);
    }

    #[test]
    fn it_says_checking_while_any_check_is_under_way() {
        let mut state = State {
            checks_running: 2,
            ..State::default()
        };
        assert!(status_of(&state, "2026.11.19", DEB).checking);
        state.checks_running = 1;
        assert!(status_of(&state, "2026.11.19", DEB).checking);
        state.checks_running = 0;
        assert!(!status_of(&state, "2026.11.19", DEB).checking);
    }

    fn failed_update() -> UpdateProgress {
        UpdateProgress {
            version: "2026.11.26".to_string(),
            phase: UpdatePhase::Download,
            done_bytes: 0,
            total_bytes: None,
            error: Some("The download is larger than the release says".to_string()),
        }
    }

    fn now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-12-01T09:14:00Z")
            .unwrap()
            .into()
    }

    fn started(number: u64, update_runs: u64) -> CheckStart {
        CheckStart {
            number,
            update_runs,
        }
    }

    #[test]
    fn a_failed_check_stops_offering_what_an_earlier_check_found() {
        let mut state = State {
            checks_running: 1,
            check: Some(check("2026.11.26", true)),
            server_size: Some(3_100_000_000),
            reminders: true,
            ..State::default()
        };
        assert!(status_of(&state, "2026.11.19", DEB).update.is_some());

        let refused = "The release manifest is not signed by Companion Intelligence".to_string();
        record_check(&mut state, started(1, 0), Err(refused.clone()), None, now());

        let status = status_of(&state, "2026.11.19", DEB);
        assert!(status.update.is_none());
        assert_eq!(status.check_error, Some(refused));
        assert_eq!(tray_item(&status), None);
        assert_eq!(state.server_size, None);
        assert_eq!(state.checks_running, 0);
    }

    #[test]
    fn the_newest_check_clears_an_earlier_failed_update_whatever_it_found() {
        for result in [Ok(check("2026.11.26", true)), Err("offline".to_string())] {
            let mut state = State {
                checks_running: 1,
                update_runs: 1,
                progress: Some(failed_update()),
                ..State::default()
            };
            record_check(&mut state, started(1, 1), result, None, now());
            assert_eq!(state.progress, None);
        }
    }

    #[test]
    fn a_check_keeps_the_failure_of_an_update_that_started_while_it_ran() {
        for result in [Ok(check("2026.11.26", true)), Err("offline".to_string())] {
            let mut state = State {
                checks_running: 1,
                update_runs: 2,
                progress: Some(failed_update()),
                ..State::default()
            };
            record_check(&mut state, started(1, 1), result, None, now());
            assert_eq!(state.progress, Some(failed_update()));
        }
    }

    #[test]
    fn a_check_that_answers_offers_its_update_and_forgets_the_last_error() {
        let mut state = State {
            checks_running: 1,
            check_error: Some("offline".to_string()),
            ..State::default()
        };
        record_check(
            &mut state,
            started(1, 0),
            Ok(check("2026.11.26", true)),
            Some(42),
            now(),
        );
        let status = status_of(&state, "2026.11.19", DEB);
        assert_eq!(status.check_error, None);
        assert_eq!(status.update.expect("update").server_size, Some(42));
        assert_eq!(
            status.last_checked.as_deref(),
            Some("2026-12-01T09:14:00+00:00")
        );
    }

    #[test]
    fn a_check_that_answers_late_leaves_a_later_checks_answer_alone() {
        let mut state = State {
            checks_running: 2,
            checks_started: 2,
            ..State::default()
        };
        // Check now (the second) answers first; the launch's timer (the first) times out after.
        record_check(
            &mut state,
            started(2, 0),
            Ok(check("2026.11.26", true)),
            Some(42),
            now(),
        );
        record_check(
            &mut state,
            started(1, 0),
            Err("timed out".to_string()),
            None,
            now(),
        );

        let status = status_of(&state, "2026.11.19", DEB);
        assert_eq!(status.update.expect("update").version, "2026.11.26");
        assert_eq!(status.check_error, None);
        assert!(!status.checking);
    }

    #[test]
    fn the_first_check_waits_20_seconds_and_the_rest_come_every_four_hours() {
        assert_eq!(FIRST_CHECK_DELAY, Duration::from_secs(20));
        assert_eq!(CHECK_INTERVAL, Duration::from_secs(14_400));
    }
}
