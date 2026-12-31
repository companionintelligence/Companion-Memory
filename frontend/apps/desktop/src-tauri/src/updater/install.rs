//! Downloading, checking and installing the new version, then starting it.
//!
//! Copied from Companion Hub's `updater.rs` (download, staging, per-OS install, relaunch) with two
//! changes for Memory: the new version's server images are pulled first (see `images`) and nothing
//! stops Memory's containers. Replacing the app on disk doesn't touch them and the new app's
//! `compose up` recreates the ones whose image changed, from the images already pulled.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use sha2::{Digest, Sha256};

use super::UpdateSource;

/// Flag the updater starts the new version with. When the new version starts while the old one is
/// still exiting, the single-instance plugin hands this to the old one, which then restarts onto
/// the new program instead of swallowing the launch (see main.rs).
pub const RELAUNCH_AFTER_UPDATE_FLAG: &str = "--relaunch-after-update";

/// What happens once the installer is in place. It depends only on the platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InstallOutcome {
    /// Installed in place: this process starts the new version, then exits.
    Completed,
    /// A detached helper runs the installer once this process has exited, then starts the new
    /// version (Windows: an installer cannot replace a running program).
    DetachedInstallerWillRelaunch,
}

impl InstallOutcome {
    pub(crate) fn on_this_platform() -> Self {
        if cfg!(target_os = "windows") {
            Self::DetachedInstallerWillRelaunch
        } else {
            Self::Completed
        }
    }
}

/// The parts of an update that act on this computer. [`run_update`] decides their order and tests
/// stand in for them to check it.
pub(crate) trait UpdateSteps {
    /// Pulls the new version's server images.
    fn pull_images(&mut self) -> Result<(), String>;
    /// Downloads the installer and checks its size and SHA-256 against the signed manifest.
    fn download_and_verify(&mut self) -> Result<(), String>;
    /// Checks the installer's OS signature and installs it, or hands it to the detached helper.
    fn install(&mut self) -> Result<(), String>;
    /// Starts the installed version, which takes over from this process.
    fn relaunch(&mut self) -> Result<(), String>;
    fn log(&mut self, message: &str);
}

/// Runs an update in the order that leaves the old version running whenever it fails:
///
/// 1. the server images, while Memory keeps running on the old ones;
/// 2. the installer, checked against the signed manifest;
/// 3. the install itself (the OS signature check first);
/// 4. on macOS and Linux, the new version's start. On Windows the helper does that.
///
/// A failure in 1 to 3 changes nothing the old version runs on: at most some images are already
/// pulled, which the next try reuses. A failed relaunch leaves the new version installed and the
/// error says to open it again.
pub(crate) fn run_update(
    steps: &mut impl UpdateSteps,
    outcome: InstallOutcome,
) -> Result<(), String> {
    let before_install = steps
        .pull_images()
        .and_then(|()| steps.download_and_verify())
        .and_then(|()| steps.install());
    if let Err(err) = before_install {
        steps.log(&format!("Update failed; this version keeps running: {err}"));
        return Err(err);
    }
    match outcome {
        InstallOutcome::DetachedInstallerWillRelaunch => Ok(()),
        InstallOutcome::Completed => steps.relaunch().map_err(|err| {
            let err = err.trim_end_matches('.').to_string();
            steps.log(&format!("The update is installed, but the new version did not start: {err}"));
            format!("{err}. The update is installed: quit Companion Memory from its tray icon and open it again.")
        }),
    }
}

/// The name the installer is staged under: the URL's last path segment, decoded, with anything but
/// ASCII letters, digits, `.`, `_` and `-` replaced by `_`. A `%` left in the name reads as a batch
/// argument in the Windows helper script, which is how the Hub's 0.3.5 update ran a file that
/// didn't exist.
pub(crate) fn staged_installer_name(download_url: &str) -> String {
    let path = download_url.split(['?', '#']).next().unwrap_or_default();
    let segment = path.rsplit('/').next().unwrap_or_default();
    let decoded = super::decode_path_segment(segment).unwrap_or_else(|()| segment.to_string());
    let name: String = decoded
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if name.trim_matches('.').is_empty() {
        "update.bin".to_string()
    } else {
        name
    }
}

/// Downloads `url` to `dest`, reporting the bytes written so far. Stops once the body passes
/// `max_bytes`, the size the signed manifest gives: the download server is not trusted and a body
/// that never ends would otherwise fill the disk before the checksum could refuse it.
pub(crate) fn download_file(
    url: &str,
    dest: &Path,
    source: &UpdateSource,
    max_bytes: u64,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let too_large = || {
        format!(
            "The download is larger than the release says ({max_bytes} bytes), so it was stopped"
        )
    };
    let client = source.http_client(std::time::Duration::from_secs(600))?;
    let mut response = client
        .get(url)
        .send()
        .map_err(|e| format!("Download failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Download returned HTTP {}", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes)
    {
        return Err(too_large());
    }
    let mut file = std::fs::File::create(dest)
        .map_err(|e| format!("Failed to create the download file: {e}"))?;
    let mut buffer = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|e| format!("Download read error: {e}"))?;
        if read == 0 {
            break;
        }
        if written + read as u64 > max_bytes {
            return Err(too_large());
        }
        file.write_all(&buffer[..read])
            .map_err(|e| format!("Failed to write the download: {e}"))?;
        written += read as u64;
        on_bytes(written);
    }
    file.flush()
        .map_err(|e| format!("Failed to write the download: {e}"))?;
    Ok(())
}

pub(crate) fn normalize_sha256(value: &str) -> String {
    value
        .trim()
        .trim_start_matches("sha256:")
        .to_ascii_lowercase()
}

pub(crate) fn sha256_hex_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("Failed to open the download for hashing: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("Failed to read the download for hashing: {e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(crate::update_signature::hex(&hasher.finalize()))
}

/// Checks a downloaded installer against the signed manifest's size and SHA-256 before it runs.
/// The SHA-256 is what ties the download to the release; a size alone ties it to nothing.
pub(crate) fn verify_downloaded_artifact(
    path: &Path,
    expected_size: u64,
    expected_sha256: &str,
) -> Result<(), String> {
    let actual_size = std::fs::metadata(path)
        .map_err(|e| format!("Failed to read the download: {e}"))?
        .len();
    if actual_size != expected_size {
        return Err(format!(
            "The download is the wrong size (expected {expected_size} bytes, got {actual_size}), so it was not installed"
        ));
    }
    let expected = normalize_sha256(expected_sha256);
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("The release manifest's SHA-256 is not valid".to_string());
    }
    if sha256_hex_file(path)? != expected {
        return Err(
            "The download's SHA-256 doesn't match the release, so it was not installed".to_string(),
        );
    }
    Ok(())
}

// ── macOS ────────────────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
pub(crate) fn install_macos_dmg(dmg_path: &Path) -> Result<(), String> {
    let attach = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-plist"])
        .arg(dmg_path)
        .output()
        .map_err(|e| format!("hdiutil attach failed: {e}"))?;
    if !attach.status.success() {
        return Err(format!(
            "hdiutil attach failed: {}",
            String::from_utf8_lossy(&attach.stderr)
        ));
    }
    let mount_point = find_dmg_mount_point(&String::from_utf8_lossy(&attach.stdout))
        .ok_or_else(|| "Could not find where the update's disk image was mounted".to_string())?;
    let detach = || {
        let _ = Command::new("hdiutil")
            .args(["detach", &mount_point])
            .output();
    };

    let result = (|| -> Result<(), String> {
        let app_bundle = find_app_in_dir(Path::new(&mount_point))?;
        // Before the installed app is touched: an app not signed by our team is never put in place.
        crate::installer_signature::verify_macos_app(&app_bundle)?;
        let install_target = resolve_macos_install_target(&app_bundle)?;
        replace_app_bundle(&app_bundle, &install_target, |src, dest| {
            // ditto keeps symlinks, permissions and extended attributes: a plain recursive copy
            // can break the code signature of a notarized bundle.
            match Command::new("/usr/bin/ditto").arg(src).arg(dest).status() {
                Ok(status) if status.success() => Ok(()),
                Ok(status) => Err(format!("ditto failed ({status})")),
                Err(e) => Err(format!("Could not run ditto: {e}")),
            }
        })
    })();
    detach();
    result
}

/// Puts the new bundle in place of the old one without ever leaving neither: the new one is
/// copied beside the old one first, then the two are swapped by renames. Companion Hub removes the
/// old bundle first and then copies, which leaves no app at all when the copy fails.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn replace_app_bundle(
    new_bundle: &Path,
    target: &Path,
    copy: impl FnOnce(&Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "The app's folder has no parent folder".to_string())?;
    let name = target
        .file_name()
        .ok_or_else(|| "The app's folder has no name".to_string())?
        .to_string_lossy()
        .into_owned();
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    let staged = parent.join(format!(".{name}.update-{}", std::process::id()));
    let previous = parent.join(format!(".{name}.previous-{}", std::process::id()));
    // This one's own staging folder from an earlier try is among them.
    for leftover in leftover_staged_bundles(parent, &name) {
        let _ = std::fs::remove_dir_all(&leftover);
    }
    let _ = std::fs::remove_dir_all(&previous);

    if let Err(err) = copy(new_bundle, &staged) {
        let _ = std::fs::remove_dir_all(&staged);
        return Err(err);
    }
    let had_previous = target.exists();
    if had_previous {
        std::fs::rename(target, &previous).map_err(|e| {
            let _ = std::fs::remove_dir_all(&staged);
            format!("Could not move the old app aside: {e}")
        })?;
    }
    if let Err(e) = std::fs::rename(&staged, target) {
        if had_previous {
            let _ = std::fs::rename(&previous, target);
        }
        let _ = std::fs::remove_dir_all(&staged);
        return Err(format!("Could not put the new app in place: {e}"));
    }
    if had_previous {
        let _ = std::fs::remove_dir_all(&previous);
    }
    Ok(())
}

/// The staging folders earlier updates left beside the app, `.<name>.update-<pid>`. A Quit or a crash
/// during the copy leaves one behind, as large as the whole app, and nothing else ever removes it.
/// Only folders right in `parent` whose name is exactly that pattern, with a process id after the
/// dash: never a symlink (`DirEntry::file_type` doesn't follow one), a file or another app's folder.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn leftover_staged_bundles(parent: &Path, name: &str) -> Vec<PathBuf> {
    let prefix = format!(".{name}.update-");
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            let file_name = entry.file_name();
            let pid = file_name
                .to_str()
                .and_then(|file_name| file_name.strip_prefix(&prefix));
            pid.is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
        })
        .map(|entry| entry.path())
        .collect()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn find_dmg_mount_point(plist_output: &str) -> Option<String> {
    plist_output.lines().find_map(|line| {
        let trimmed = line.trim();
        trimmed
            .strip_prefix("<string>/Volumes/")
            .and_then(|rest| rest.strip_suffix("</string>"))
            .map(|rest| format!("/Volumes/{rest}"))
    })
}

#[cfg(target_os = "macos")]
fn find_app_in_dir(dir: &Path) -> Result<PathBuf, String> {
    for entry in
        std::fs::read_dir(dir).map_err(|e| format!("Failed to read the disk image: {e}"))?
    {
        let path = entry
            .map_err(|e| format!("Failed to read the disk image: {e}"))?
            .path();
        if path.extension().and_then(|s| s.to_str()) == Some("app") {
            return Ok(path);
        }
    }
    Err("No .app bundle in the update's disk image".to_string())
}

#[cfg(target_os = "macos")]
fn resolve_macos_install_target(source_app: &Path) -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(bundle) = exe
            .ancestors()
            .find(|dir| dir.extension().and_then(|s| s.to_str()) == Some("app"))
        {
            return Ok(bundle.to_path_buf());
        }
    }
    Ok(PathBuf::from("/Applications").join(
        source_app
            .file_name()
            .ok_or_else(|| "The update's app has no name".to_string())?,
    ))
}

// ── Windows ──────────────────────────────────────────────────────────────────

/// Batch script that waits for the app to exit, runs the installer, starts the app and cleans up.
/// Running the installer from the app itself does not work: a Windows installer cannot replace a
/// running program.
///
/// It waits on `app_pid` itself (up to two minutes), not a fixed delay: an app that takes longer to
/// close than the delay still holds its program file, and the MSI then leaves the new one for the
/// next reboot (`/norestart`) while the script starts the old one again.
///
/// The MSI runs with `/passive`, not the Hub's `/qn`. Tauri's MSI installs for every user of the
/// computer, so it needs Windows' elevation prompt and `/qn` suppresses that prompt and fails.
/// `/passive` shows a progress bar and lets the prompt appear. The NSIS installer installs for
/// this user alone and runs silently (`/S`), as the Hub's does.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn windows_update_script(
    installer: &Path,
    app_exe: &Path,
    app_pid: u32,
    relaunch_args: &[&str],
) -> String {
    // `%` starts a variable in a batch file, quotes or not and `%%` is a literal one.
    let installer_str = installer.display().to_string().replace('%', "%%");
    let exe_str = app_exe.display().to_string().replace('%', "%%");
    let install_line = if installer_str.to_ascii_lowercase().ends_with(".msi") {
        format!("msiexec /i \"{installer_str}\" /passive /norestart")
    } else {
        format!("\"{installer_str}\" /S")
    };
    let args = relaunch_args
        .iter()
        .map(|a| format!(" {a}"))
        .collect::<String>();
    // The staging folder holds only the installer and this script, so it is empty once both are
    // deleted. `rmdir` without `/s` leaves it alone if anything else is in there.
    let remove_staging_dir = installer_str
        .rsplit_once('\\')
        .map(|(dir, _)| dir)
        .filter(|dir| !dir.is_empty())
        .map(|dir| format!(" & rmdir \"{dir}\" >nul 2>&1"))
        .unwrap_or_default();
    // cmd reads the script in the console's OEM code page, so a user name such as `José` would
    // name a folder that doesn't exist; `chcp 65001` switches it to UTF-8. `ping` stands in for
    // sleep: `timeout` needs an interactive console. `tasklist` prints the app's row, with the
    // PID between spaces, until it has exited. The last line is the batch self-delete.
    format!(
        "@echo off\r\n\
         chcp 65001 >nul\r\n\
         set /a waited=0\r\n\
         :wait_for_app\r\n\
         tasklist /FI \"PID eq {app_pid}\" /NH 2>nul | find \" {app_pid} \" >nul || goto install\r\n\
         set /a waited+=1\r\n\
         if %waited% geq 120 goto install\r\n\
         ping -n 2 127.0.0.1 >nul\r\n\
         goto wait_for_app\r\n\
         :install\r\n\
         ping -n 2 127.0.0.1 >nul\r\n\
         {install_line}\r\n\
         start \"\" \"{exe_str}\"{args}\r\n\
         del \"{installer_str}\" >nul 2>&1\r\n\
         (goto) 2>nul & del \"%~f0\"{remove_staging_dir}\r\n"
    )
}

#[cfg(target_os = "windows")]
pub(crate) fn install_windows(installer: &Path) -> Result<(), String> {
    // Checked here, not by the helper script: once the script starts, this app has quit.
    crate::installer_signature::verify_windows_installer(installer)?;
    let app_exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let script = windows_update_script(
        installer,
        &app_exe,
        std::process::id(),
        &[RELAUNCH_AFTER_UPDATE_FLAG],
    );
    let script_path = installer.with_file_name("companion-memory-update.cmd");
    std::fs::write(&script_path, script)
        .map_err(|e| format!("Failed to write the update script: {e}"))?;
    spawn_detached_cmd(&script_path)
}

#[cfg(target_os = "windows")]
fn spawn_detached_cmd(script: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    // The path holds the person's Windows user name. With `.arg(script)` cmd cut it short at `&` or
    // `^` (`Tom&Ann`), so the app closed for the update and nothing installed or reopened it. `/S`
    // takes off the outer quotes and keeps the inner ones.
    Command::new("cmd")
        .raw_arg(format!("/D /S /C \"\"{}\"\"", script.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Failed to start the update helper: {e}"))?;
    Ok(())
}

// ── Linux ────────────────────────────────────────────────────────────────────

/// The commands that install `package`, tried in order: `pkexec` (the desktop's password prompt),
/// then `sudo -n`, which succeeds only where no password is needed and never waits for one.
/// `rpm -U --replacepkgs` because plain `rpm -U` refuses a package that is already installed. A
/// re-cut (2026.11.26.1) is release 2 of the same `.rpm` version (2026.11.26-2), an upgrade, but a
/// re-cut built before desktop-release.yml set that release is still 2026.11.26-1.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn linux_install_commands(package: &Path) -> Result<Vec<Vec<String>>, String> {
    let path = package.to_string_lossy().into_owned();
    let ext = package
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let tool: Vec<String> = match ext.as_str() {
        "deb" => vec!["dpkg".into(), "-i".into(), path],
        "rpm" => vec!["rpm".into(), "-U".into(), "--replacepkgs".into(), path],
        _ => {
            return Err(format!(
                "Unsupported installer format: {}",
                package.display()
            ))
        }
    };
    let with = |prefix: &[&str]| {
        prefix
            .iter()
            .map(|s| s.to_string())
            .chain(tool.iter().cloned())
            .collect::<Vec<_>>()
    };
    Ok(vec![with(&["pkexec"]), with(&["sudo", "-n"])])
}

#[cfg(target_os = "linux")]
pub(crate) fn install_linux_package(package: &Path) -> Result<(), String> {
    let mut failures = Vec::new();
    for args in linux_install_commands(package)? {
        match Command::new(&args[0])
            .args(&args[1..])
            .stdin(Stdio::null())
            .status()
        {
            Ok(status) if status.success() => return Ok(()),
            Ok(status) => failures.push(format!("{} {status}", args[0])),
            Err(e) => failures.push(format!("{}: {e}", args[0])),
        }
    }
    Err(format!(
        "The package was not installed ({}). If you closed the password prompt, try again.",
        failures.join("; ")
    ))
}

/// Installs in place, or on Windows starts the detached helper: see [`InstallOutcome`].
pub(crate) fn install_artifact(path: &Path) -> Result<(), String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    #[cfg(target_os = "macos")]
    if name.ends_with(".dmg") {
        return install_macos_dmg(path);
    }
    #[cfg(target_os = "windows")]
    if name.ends_with(".exe") || name.ends_with(".msi") {
        return install_windows(path);
    }
    #[cfg(target_os = "linux")]
    if name.ends_with(".deb") || name.ends_with(".rpm") {
        return install_linux_package(path);
    }
    let _ = name;
    Err(format!("Unsupported installer format: {}", path.display()))
}

// ── Starting the new version ─────────────────────────────────────────────────

const DELETED_SUFFIX: &str = " (deleted)";

/// The program to start for the new version. Not `current_exe` as it is: once a `.deb` or `.rpm`
/// has replaced the file, Linux reports it as `/usr/bin/ci-server-desktop (deleted)`, which can't
/// be started.
pub(crate) fn launch_path() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .map(|exe| strip_deleted_suffix(&exe))
}

fn strip_deleted_suffix(path: &Path) -> PathBuf {
    match path
        .to_str()
        .and_then(|text| text.strip_suffix(DELETED_SUFFIX))
    {
        Some(original) => PathBuf::from(original),
        None => path.to_path_buf(),
    }
}

/// Starts `exe` after `delay_secs`, from a detached shell, so the new instance starts only after
/// this one has exited. Otherwise the single-instance plugin hands the launch back to the exiting
/// process and it is lost.
#[cfg(unix)]
pub(crate) fn spawn_detached_respawn(
    exe: &Path,
    args: &[&str],
    delay_secs: u64,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(format!("sleep {delay_secs}; exec \"$0\" \"$@\""))
        .arg(exe)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Its own process group, so it outlives this app's exit.
        .process_group(0);
    cmd.spawn()
        .map_err(|e| format!("Failed to start the new version: {e}"))?;
    Ok(())
}

/// Batch script that waits, starts `exe` again and deletes itself. The path gets the same care as in
/// [`windows_update_script`]: `%` doubled and `chcp 65001` so a non-ASCII user name reads right.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn windows_respawn_script(exe: &Path, args: &[&str], delay_secs: u64) -> String {
    let arg_str = args.iter().map(|a| format!(" {a}")).collect::<String>();
    format!(
        "@echo off\r\n\
         chcp 65001 >nul\r\n\
         ping -n {} 127.0.0.1 >nul\r\n\
         start \"\" \"{}\"{}\r\n\
         (goto) 2>nul & del \"%~f0\"\r\n",
        delay_secs + 1,
        exe.display().to_string().replace('%', "%%"),
        arg_str
    )
}

#[cfg(windows)]
pub(crate) fn spawn_detached_respawn(
    exe: &Path,
    args: &[&str],
    delay_secs: u64,
) -> Result<(), String> {
    let script = windows_respawn_script(exe, args, delay_secs);
    let mut file = tempfile::Builder::new()
        .prefix("companion-memory-respawn-")
        .suffix(".cmd")
        .tempfile()
        .map_err(|e| format!("Failed to create the restart script: {e}"))?;
    file.write_all(script.as_bytes())
        .map_err(|e| format!("Failed to write the restart script: {e}"))?;
    let (_, path) = file
        .keep()
        .map_err(|e| format!("Failed to keep the restart script: {e}"))?;
    spawn_detached_cmd(&path)
}

/// Starts the new version a second after this process exits.
pub(crate) fn relaunch_new_version() -> Result<(), String> {
    let exe =
        launch_path().ok_or_else(|| "Could not find the Companion Memory program".to_string())?;
    spawn_detached_respawn(&exe, &[RELAUNCH_AFTER_UPDATE_FLAG], 1)
}

/// Restarts this (old) instance onto the program an update put in its place. Called from the
/// single-instance callback when the new version started before this one had exited and handed it
/// [`RELAUNCH_AFTER_UPDATE_FLAG`]. The caller exits once this returns Ok. The flag is kept, so a
/// restart that is still too early goes through the same hand-off again.
pub fn prepare_self_restart_for_update() -> Result<(), String> {
    let exe =
        launch_path().ok_or_else(|| "Could not find the Companion Memory program".to_string())?;
    spawn_detached_respawn(&exe, &[RELAUNCH_AFTER_UPDATE_FLAG], 2)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Stands in for an update: records the steps that ran and fails the ones in `failing`.
    #[derive(Default)]
    struct RecordedUpdate {
        failing: Vec<&'static str>,
        ran: Vec<&'static str>,
        logged: Vec<String>,
    }

    impl RecordedUpdate {
        fn failing(steps: &[&'static str]) -> Self {
            Self {
                failing: steps.to_vec(),
                ..Self::default()
            }
        }

        fn run(&mut self, step: &'static str) -> Result<(), String> {
            self.ran.push(step);
            if self.failing.contains(&step) {
                Err(format!("{step} failed"))
            } else {
                Ok(())
            }
        }
    }

    impl UpdateSteps for RecordedUpdate {
        fn pull_images(&mut self) -> Result<(), String> {
            self.run("images")
        }
        fn download_and_verify(&mut self) -> Result<(), String> {
            self.run("download")
        }
        fn install(&mut self) -> Result<(), String> {
            self.run("install")
        }
        fn relaunch(&mut self) -> Result<(), String> {
            self.run("relaunch")
        }
        fn log(&mut self, message: &str) {
            self.logged.push(message.to_string());
        }
    }

    #[test]
    fn pulls_the_images_before_it_downloads_or_installs_anything() {
        let mut update = RecordedUpdate::default();
        run_update(&mut update, InstallOutcome::Completed).expect("update");
        assert_eq!(update.ran, ["images", "download", "install", "relaunch"]);

        let mut windows = RecordedUpdate::default();
        run_update(&mut windows, InstallOutcome::DetachedInstallerWillRelaunch).expect("update");
        // The helper starts the new version on Windows.
        assert_eq!(windows.ran, ["images", "download", "install"]);
    }

    #[test]
    fn a_failure_before_the_install_installs_nothing() {
        for (failing, ran) in [
            ("images", &["images"][..]),
            ("download", &["images", "download"][..]),
            ("install", &["images", "download", "install"][..]),
        ] {
            for outcome in [
                InstallOutcome::Completed,
                InstallOutcome::DetachedInstallerWillRelaunch,
            ] {
                let mut update = RecordedUpdate::failing(&[failing]);
                let err = run_update(&mut update, outcome).expect_err(failing);
                assert_eq!(err, format!("{failing} failed"));
                assert_eq!(update.ran, ran, "{failing}");
                assert_eq!(
                    update.logged,
                    [format!(
                        "Update failed; this version keeps running: {failing} failed"
                    )]
                );
            }
        }
    }

    #[test]
    fn a_failed_relaunch_says_the_update_is_installed() {
        let mut update = RecordedUpdate::failing(&["relaunch"]);
        let err = run_update(&mut update, InstallOutcome::Completed).expect_err("relaunch");
        assert_eq!(update.ran, ["images", "download", "install", "relaunch"]);
        assert!(
            err.starts_with("relaunch failed. The update is installed"),
            "{err}"
        );
    }

    #[test]
    fn verify_download_accepts_matching_size_and_sha256() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        let path = tempdir.path().join("installer.bin");
        std::fs::write(&path, b"hello-update").expect("write");
        let digest = sha256_hex_file(&path).expect("hash");
        verify_downloaded_artifact(&path, 12, &digest).expect("verify");
        verify_downloaded_artifact(&path, 12, &format!("sha256:{}", digest.to_uppercase()))
            .expect("verify");
    }

    #[test]
    fn verify_download_refuses_a_wrong_size_or_sha256() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        let path = tempdir.path().join("installer.bin");
        std::fs::write(&path, b"hello-update").expect("write");
        let digest = sha256_hex_file(&path).expect("hash");
        assert!(verify_downloaded_artifact(&path, 13, &digest)
            .unwrap_err()
            .contains("wrong size"));
        assert!(verify_downloaded_artifact(&path, 12, &"0".repeat(64))
            .unwrap_err()
            .contains("SHA-256"));
        assert!(verify_downloaded_artifact(&path, 12, "not-a-hash")
            .unwrap_err()
            .contains("not valid"));
    }

    #[test]
    fn spells_a_sha256_as_the_manifest_does() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        let path = tempdir.path().join("abc");
        std::fs::write(&path, b"abc").expect("write");
        // FIPS 180-2's example digest of "abc".
        assert_eq!(
            sha256_hex_file(&path).expect("hash"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn stages_the_installer_under_a_name_the_batch_script_cannot_misread() {
        assert_eq!(
            staged_installer_name(
                "https://dl.ci.computer/memory/v2026.11.26/windows/x64/Companion%20Memory_2026.11.26_x64-setup.exe"
            ),
            "Companion_Memory_2026.11.26_x64-setup.exe"
        );
        assert_eq!(
            staged_installer_name(
                "https://dl.ci.computer/memory/v2026.11.26/windows/x64/Companion.Memory_2026.11.26_x64_en-US.msi?x=1#y"
            ),
            "Companion.Memory_2026.11.26_x64_en-US.msi"
        );
        assert_eq!(
            staged_installer_name(
                "https://dl.ci.computer/memory/v2026.11.26/linux/deb/x64/Companion.Memory_2026.11.26_amd64.deb"
            ),
            "Companion.Memory_2026.11.26_amd64.deb"
        );
        let traversal =
            staged_installer_name("https://dl.ci.computer/memory/v1/a%2F..%2F..%5Cb%25c.exe");
        assert!(!traversal.contains(['/', '\\', '%']), "{traversal}");
        assert_eq!(
            staged_installer_name("https://dl.ci.computer/memory/v1/"),
            "update.bin"
        );
        assert_eq!(
            staged_installer_name("https://dl.ci.computer/memory/v1/.."),
            "update.bin"
        );
    }

    #[test]
    fn windows_update_script_builds_msi_and_nsis_variants() {
        let msi = windows_update_script(
            Path::new(r"C:\staging\Companion.Memory_2026.11.26_x64_en-US.msi"),
            Path::new(r"C:\Program Files\Companion Memory\ci-server-desktop.exe"),
            4242,
            &[RELAUNCH_AFTER_UPDATE_FLAG],
        );
        assert!(msi.contains(
            r#"msiexec /i "C:\staging\Companion.Memory_2026.11.26_x64_en-US.msi" /passive /norestart"#
        ));
        assert!(msi.contains(
            r#"start "" "C:\Program Files\Companion Memory\ci-server-desktop.exe" --relaunch-after-update"#
        ));
        assert!(msi.contains(r#"del "%~f0""#));
        // The installer runs only once this app's process is gone, or after two minutes of waiting.
        let wait = msi.find(":wait_for_app").expect("wait loop");
        let install = msi.find("msiexec").expect("install line");
        assert!(wait < install, "{msi}");
        assert!(msi.contains(
            r#"tasklist /FI "PID eq 4242" /NH 2>nul | find " 4242 " >nul || goto install"#
        ));
        assert!(msi.contains("if %waited% geq 120 goto install"));

        let nsis = windows_update_script(
            Path::new(r"C:\staging\Companion.Memory_2026.11.26_x64-setup.exe"),
            Path::new(r"C:\Users\a\AppData\Local\Companion Memory\ci-server-desktop.exe"),
            4242,
            &[RELAUNCH_AFTER_UPDATE_FLAG],
        );
        assert!(nsis.contains(r#""C:\staging\Companion.Memory_2026.11.26_x64-setup.exe" /S"#));
    }

    #[test]
    fn windows_scripts_keep_a_percent_sign_literal_and_read_utf8() {
        let script = windows_update_script(
            Path::new(r"C:\Users\José 100%\AppData\Local\Temp\companion-memory-update-x\setup.exe"),
            Path::new(r"C:\Users\José 100%\AppData\Local\Companion Memory\ci-server-desktop.exe"),
            7,
            &[RELAUNCH_AFTER_UPDATE_FLAG],
        );
        assert!(script.starts_with("@echo off\r\nchcp 65001 >nul\r\n"));
        assert!(script.contains(
            r#""C:\Users\José 100%%\AppData\Local\Temp\companion-memory-update-x\setup.exe" /S"#
        ));
        assert!(script.contains(
            r#"(goto) 2>nul & del "%~f0" & rmdir "C:\Users\José 100%%\AppData\Local\Temp\companion-memory-update-x" >nul 2>&1"#
        ));

        let respawn = windows_respawn_script(
            Path::new(r"C:\Users\José 100%\AppData\Local\Companion Memory\ci-server-desktop.exe"),
            &[RELAUNCH_AFTER_UPDATE_FLAG],
            2,
        );
        assert!(respawn.starts_with("@echo off\r\nchcp 65001 >nul\r\nping -n 3 127.0.0.1 >nul\r\n"));
        assert!(respawn.contains(
            r#"start "" "C:\Users\José 100%%\AppData\Local\Companion Memory\ci-server-desktop.exe" --relaunch-after-update"#
        ));
    }

    /// The helper runs from the person's temp folder, so its path holds their Windows user name.
    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_helper_starts_whatever_its_folder_is_called() {
        let root = tempfile::tempdir().expect("tempdir");
        let folders = [
            "Ann",
            "John (Work)",
            "John(Work)",
            "Tom & Ann",
            "Tom&Ann",
            "a^b",
            "José 100%",
        ]
        .map(|name| root.path().join(name));
        for folder in &folders {
            std::fs::create_dir(folder).expect("mkdir");
            let script = folder.join("companion-memory-update.cmd");
            std::fs::write(&script, "@type nul >\"%~dp0started\"\r\n").expect("write script");
            spawn_detached_cmd(&script).expect("spawn");
        }

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let mut waiting = folders.to_vec();
        while !waiting.is_empty() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
            waiting.retain(|folder| !folder.join("started").exists());
        }
        assert!(waiting.is_empty(), "the helper did not start in {waiting:?}");
    }

    #[test]
    fn linux_packages_install_through_pkexec_and_never_wait_for_sudo() {
        let deb = linux_install_commands(Path::new("/tmp/x/Companion.Memory_2026.11.26_amd64.deb"))
            .expect("deb");
        assert_eq!(
            deb,
            [
                vec![
                    "pkexec",
                    "dpkg",
                    "-i",
                    "/tmp/x/Companion.Memory_2026.11.26_amd64.deb"
                ],
                vec![
                    "sudo",
                    "-n",
                    "dpkg",
                    "-i",
                    "/tmp/x/Companion.Memory_2026.11.26_amd64.deb"
                ],
            ]
        );
        let rpm =
            linux_install_commands(Path::new("/tmp/x/Companion.Memory-2026.11.26-1.x86_64.rpm"))
                .expect("rpm");
        assert_eq!(
            rpm[0],
            [
                "pkexec",
                "rpm",
                "-U",
                "--replacepkgs",
                "/tmp/x/Companion.Memory-2026.11.26-1.x86_64.rpm"
            ]
        );
        assert!(linux_install_commands(Path::new("/tmp/x/Companion.Memory.AppImage")).is_err());
    }

    #[test]
    fn the_new_version_starts_from_the_real_path_not_the_deleted_one() {
        assert_eq!(
            strip_deleted_suffix(Path::new("/usr/bin/ci-server-desktop (deleted)")),
            PathBuf::from("/usr/bin/ci-server-desktop")
        );
        assert_eq!(
            strip_deleted_suffix(Path::new("/usr/bin/ci-server-desktop")),
            PathBuf::from("/usr/bin/ci-server-desktop")
        );
    }

    #[test]
    fn reads_the_mount_point_hdiutil_prints() {
        let plist = "<dict>\n\t<key>mount-point</key>\n\t<string>/Volumes/Companion Memory</string>\n</dict>";
        assert_eq!(
            find_dmg_mount_point(plist).as_deref(),
            Some("/Volumes/Companion Memory")
        );
        assert_eq!(find_dmg_mount_point("<string>/dev/disk4</string>"), None);
    }

    #[cfg(unix)]
    #[test]
    fn only_this_apps_staging_folders_count_as_leftovers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let applications = dir.path().join("Applications");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&applications).expect("mkdir");
        std::fs::create_dir_all(&outside).expect("mkdir");
        let name = "Companion Memory.app";
        let make_dir = |file: &str| {
            std::fs::create_dir_all(applications.join(file)).expect("mkdir");
        };
        // Leftovers: an earlier update's staging folders.
        make_dir(".Companion Memory.app.update-123");
        make_dir(".Companion Memory.app.update-98765");
        // Not leftovers: the app itself, another app's, other suffixes, a file, a symlink.
        make_dir("Companion Memory.app");
        make_dir(".Companion Hub.app.update-123");
        make_dir(".Companion Memory.app.update-");
        make_dir(".Companion Memory.app.update-12a");
        make_dir(".Companion Memory.app.previous-123");
        make_dir("Companion Memory.app.update-123");
        std::fs::write(
            applications.join(".Companion Memory.app.update-456"),
            "a file",
        )
        .expect("write");
        std::os::unix::fs::symlink(
            &outside,
            applications.join(".Companion Memory.app.update-789"),
        )
        .expect("symlink");
        // Nested deeper: not in the app's own folder.
        make_dir("nested/.Companion Memory.app.update-321");

        let mut found: Vec<String> = leftover_staged_bundles(&applications, name)
            .iter()
            .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        found.sort();
        assert_eq!(
            found,
            [
                ".Companion Memory.app.update-123",
                ".Companion Memory.app.update-98765"
            ]
        );
        assert!(leftover_staged_bundles(&dir.path().join("missing"), name).is_empty());

        // The update clears them, and leaves the symlink's target alone.
        std::fs::write(outside.join("keep"), "keep").expect("write");
        let new_bundle = dir.path().join("mounted").join(name);
        std::fs::create_dir_all(&new_bundle).expect("mkdir");
        replace_app_bundle(&new_bundle, &applications.join(name), |_, dest| {
            std::fs::create_dir_all(dest).map_err(|e| e.to_string())
        })
        .expect("replace");
        assert!(!applications
            .join(".Companion Memory.app.update-123")
            .exists());
        assert!(!applications
            .join(".Companion Memory.app.update-98765")
            .exists());
        assert!(applications
            .join(".Companion Memory.app.update-12a")
            .exists());
        assert!(applications.join(".Companion Hub.app.update-123").exists());
        assert!(applications
            .join(".Companion Memory.app.update-456")
            .is_file());
        assert!(applications
            .join(".Companion Memory.app.update-789")
            .is_symlink());
        assert!(outside.join("keep").exists());
    }

    #[test]
    fn the_app_bundle_is_swapped_in_without_ever_leaving_no_app() {
        let dir = tempfile::tempdir().expect("tempdir");
        let new_bundle = dir.path().join("mounted").join("Companion Memory.app");
        std::fs::create_dir_all(&new_bundle).expect("mkdir");
        std::fs::write(new_bundle.join("version"), "new").expect("write");
        let target = dir.path().join("Applications").join("Companion Memory.app");
        std::fs::create_dir_all(&target).expect("mkdir");
        std::fs::write(target.join("version"), "old").expect("write");

        let copy = |src: &Path, dest: &Path| -> Result<(), String> {
            std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
            std::fs::copy(src.join("version"), dest.join("version")).map_err(|e| e.to_string())?;
            Ok(())
        };
        replace_app_bundle(&new_bundle, &target, copy).expect("replace");
        assert_eq!(
            std::fs::read_to_string(target.join("version")).unwrap(),
            "new"
        );
        // Nothing left beside it.
        assert_eq!(
            std::fs::read_dir(target.parent().unwrap()).unwrap().count(),
            1
        );

        // A copy that fails leaves the installed app as it was.
        std::fs::write(target.join("version"), "old").expect("write");
        let err = replace_app_bundle(&new_bundle, &target, |_, dest| {
            std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
            Err("disk full".to_string())
        })
        .unwrap_err();
        assert_eq!(err, "disk full");
        assert_eq!(
            std::fs::read_to_string(target.join("version")).unwrap(),
            "old"
        );
        assert_eq!(
            std::fs::read_dir(target.parent().unwrap()).unwrap().count(),
            1
        );
    }
}
