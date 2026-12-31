//! The new version's server images, pulled before anything is installed.
//!
//! This is the one step Companion Hub's updater doesn't have. Memory Desktop's installer is a few
//! MB, but the version it installs runs server images that come to a few GB and before this the
//! new app downloaded them on its first start while Memory was down. The release manifest now lists
//! every image the new version's compose files name, with each one's download size per platform
//! (`scripts/release/build-desktop-manifest.mjs`). The open app pulls them with the same `docker`
//! and the same daemon the stack runs on (`stack_manager::docker_command`) while the old version
//! keeps running, so the restart only has to recreate the containers. A pull that fails stops the
//! update before the installer is even downloaded: nothing changes and the old version keeps
//! running.
//!
//! Each release's images take about 10 GB and carry its own tag, so the ones of earlier versions go
//! again: [`remove_old_images`], once this version's server has stayed up. A pull by digest leaves an
//! image without a tag, which that could not find, so each gets its own back ([`tag_images`]).

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::process::Stdio;
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::version::compare_versions;

/// The server images of one release: what its compose files name, at its image tag.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerImages {
    /// The `CI_SERVER_IMAGE_TAG` the release bundles (its `image-tag.txt`).
    pub image_tag: String,
    pub images: Vec<ServerImage>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct ServerImage {
    /// The full reference compose pulls with the digest of what the release was tested with, such as
    /// `ghcr.io/companionintelligence/companion/api:2026.11.26@sha256:…`. The digest is the
    /// multi-platform index's, so it is the same on every computer.
    #[serde(rename = "ref")]
    pub reference: String,
    /// Download size per platform (`linux/amd64`, `linux/arm64`): the compressed layers.
    #[serde(default)]
    pub platforms: HashMap<String, ImagePlatform>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct ImagePlatform {
    pub size: u64,
    #[serde(default)]
    pub layers: Vec<ImageLayer>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct ImageLayer {
    pub digest: String,
    pub size: u64,
}

impl ServerImages {
    /// Refuses a list this app would not pull: empty, or with a reference that isn't a plain image
    /// reference with a digest. A tag alone can be moved to another image after the release, and the
    /// signature on the manifest would still hold. The plainness guards against a release script's
    /// mistake and keeps a reference from ever reading as a `docker pull` option.
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.images.is_empty() {
            return Err("The release manifest lists no Memory server images.".to_string());
        }
        if let Some(bad) = self
            .images
            .iter()
            .find(|image| !is_pinned_image_reference(&image.reference))
        {
            return Err(format!(
                "The release manifest names an image this app won't pull: {:?}",
                bad.reference
            ));
        }
        Ok(())
    }

    /// Each reference once, in the manifest's order.
    pub(crate) fn unique(&self) -> Vec<&ServerImage> {
        let mut seen = HashSet::new();
        self.images
            .iter()
            .filter(|image| seen.insert(image.reference.as_str()))
            .collect()
    }

    /// What the images come to for `platform`, or None when the manifest doesn't say for one of them.
    /// Only the tests want the whole sum: the check and the pulls count what is missing.
    #[cfg(test)]
    pub(crate) fn download_size(&self, platform: &str) -> Option<u64> {
        self.unique()
            .iter()
            .map(|image| image.platforms.get(platform).map(|p| p.size))
            .sum()
    }

    /// What is left to download for `platform`: the images `engine` doesn't have yet, which is
    /// what [`pull_images`] pulls. Zero when every one is here. None when the manifest doesn't say
    /// for one of the missing ones.
    pub(crate) fn missing_size(&self, platform: &str, engine: &mut dyn ImageEngine) -> Option<u64> {
        self.unique()
            .iter()
            .filter(|image| !engine.has_image(&image.reference))
            .map(|image| image.platforms.get(platform).map(|p| p.size))
            .sum()
    }
}

/// A valid image reference that ends in a full SHA-256 digest, so it can only ever be one image.
pub(crate) fn is_pinned_image_reference(reference: &str) -> bool {
    is_valid_image_reference(reference)
        && reference.split_once('@').is_some_and(|(name, digest)| {
            !name.is_empty()
                && digest.strip_prefix("sha256:").is_some_and(|hex| {
                    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                })
        })
}

/// A Docker image reference with an explicit tag or digest: `registry/name:tag` or `name@sha256:…`.
/// Letters, digits and `._/:@-` only, starting with a letter or digit, so it can never read as an
/// option or reach a shell. A bare name (an implied `:latest`) is refused.
pub(crate) fn is_valid_image_reference(reference: &str) -> bool {
    if reference.is_empty() || reference.len() > 255 {
        return false;
    }
    if !reference.starts_with(|c: char| c.is_ascii_alphanumeric()) {
        return false;
    }
    if !reference
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | ':' | '@' | '-'))
    {
        return false;
    }
    if reference.contains("//") || reference.ends_with([':', '@', '/']) {
        return false;
    }
    let last = reference.rsplit('/').next().unwrap_or(reference);
    last.contains(':') || last.contains('@')
}

/// `linux/amd64` or `linux/arm64`: the platform the daemon pulls for. Asked of the daemon itself
/// (`docker version`), since Docker Desktop on an Intel Mac and on Apple silicon differ and falls
/// back to this computer's own processor.
pub(crate) fn daemon_platform() -> String {
    let asked = crate::stack_manager::docker_command()
        .args(["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string());
    platform_or_default(asked.as_deref(), std::env::consts::ARCH)
}

fn platform_or_default(asked: Option<&str>, host_arch: &str) -> String {
    match asked {
        Some(platform)
            if platform.starts_with("linux/")
                && platform.len() > "linux/".len()
                && !platform.contains(char::is_whitespace) =>
        {
            platform.to_string()
        }
        _ if host_arch == "aarch64" => "linux/arm64".to_string(),
        _ => "linux/amd64".to_string(),
    }
}

/// How far the pulls have got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PullProgress {
    pub done_bytes: u64,
    /// None when the manifest has no size for this platform.
    pub total_bytes: Option<u64>,
    /// 1-based index of the image being pulled and how many there are.
    pub image: usize,
    pub images: usize,
}

/// What this module needs from Docker, so tests can stand in for it.
pub(crate) trait ImageEngine {
    /// Whether the image is here already (a retry after a failed update, or a release whose
    /// images an earlier one shares).
    fn has_image(&mut self, reference: &str) -> bool;
    /// Pulls `reference`, handing each line `docker pull` prints to `on_line`.
    fn pull(&mut self, reference: &str, on_line: &mut dyn FnMut(&str)) -> Result<(), String>;
    /// Gives the image `reference` names by digest the name `tagged`, `repository:tag`.
    fn tag(&mut self, reference: &str, tagged: &str) -> Result<(), String>;
    /// Every image here that has a tag, as `repository:tag`.
    fn tagged_images(&mut self) -> Vec<String>;
    /// Removes the tag, and the image with its last one. Docker refuses while a container uses it.
    fn remove(&mut self, reference: &str) -> Result<(), String>;
    /// Bytes free for new images, or None when that can't be told.
    fn free_space(&mut self) -> Option<u64>;
}

/// Pulls every image in `server` that isn't here yet, reporting progress as layers finish.
/// The total is what is left to download, as [`ServerImages::missing_size`] says at the check:
/// an image Docker already has counts for nothing. Stops at the first failure.
pub(crate) fn pull_images(
    server: &ServerImages,
    platform: &str,
    engine: &mut dyn ImageEngine,
    on_progress: &mut dyn FnMut(PullProgress),
) -> Result<(), String> {
    let images = server.unique();
    let here: Vec<bool> = images
        .iter()
        .map(|image| engine.has_image(&image.reference))
        .collect();
    let total: Option<u64> = images
        .iter()
        .zip(&here)
        .filter(|(_, here)| !**here)
        .map(|(image, _)| image.platforms.get(platform).map(|p| p.size))
        .sum();
    let mut done = 0u64;

    for (index, image) in images.iter().enumerate() {
        let sizes = image.platforms.get(platform);
        let image_size = sizes.map(|p| p.size).unwrap_or(0);
        let report = |done: u64| PullProgress {
            done_bytes: total.map_or(done, |total| done.min(total)),
            total_bytes: total,
            image: index + 1,
            images: images.len(),
        };
        on_progress(report(done));

        if here[index] {
            continue;
        }

        let layer_sizes = short_layer_sizes(sizes);
        let mut finished = HashSet::new();
        let mut image_done = 0u64;
        let before = done;
        let mut on_line = |line: &str| {
            let Some(id) = finished_layer(line) else {
                return;
            };
            if !finished.insert(id.to_string()) {
                return;
            }
            if let Some(size) = layer_sizes.get(id) {
                image_done = (image_done + size).min(image_size);
                on_progress(report(before + image_done));
            }
        };
        engine
            .pull(&image.reference, &mut on_line)
            .map_err(|error| format!("Could not download {}: {error}", image.reference))?;
        // Also when this update never gets installed: a later version still finds it to remove. A
        // failure costs only that, and the version that runs the image tries again.
        let _ = tag_image(&image.reference, engine);
        done = before + image_size;
        on_progress(report(done));
    }
    Ok(())
}

/// Where Memory's own server images are published. The other images its compose files name, such as
/// PowerSync's, are not Memory's to remove.
const SERVER_REPOSITORIES: &str = "ghcr.io/companionintelligence/companion/";

/// The release a server image belongs to, `2026.11.26` or `2026.11.26.1`. None for another
/// product's image and for a tag that isn't a release's (`latest`, a test build).
fn release_of(reference: &str) -> Option<&str> {
    let (name, tag) = reference
        .strip_prefix(SERVER_REPOSITORIES)?
        .split_once(':')?;
    (!name.contains('/') && is_release(tag)).then_some(tag)
}

fn is_release(tag: &str) -> bool {
    let parts: Vec<&str> = tag.split('.').collect();
    matches!(parts.len(), 3 | 4)
        && parts[0].len() == 4
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// Gives a server image its tag back. Docker keeps none for an image it pulled by digest, which is
/// how the updater and the pins file (image_pins.rs) name every one, and lists it without its release.
/// The tag is only for [`remove_old_images`]: the containers are still made from the digest.
fn tag_image(reference: &str, engine: &mut dyn ImageEngine) -> Result<(), String> {
    match reference.split_once('@') {
        Some((tagged, _)) if release_of(tagged).is_some() => engine.tag(reference, tagged),
        _ => Ok(()),
    }
}

/// [`tag_image`] for each of `references`, what the running server was started from.
fn tag_images(references: &[String], engine: &mut dyn ImageEngine, log: &dyn Fn(&str)) {
    for reference in references {
        if let Err(error) = tag_image(reference, engine) {
            log(&format!("Could not tag {reference}: {error}"));
        }
    }
}

/// Removes the server images of releases older than `current`, except the newest of those when
/// `keep_previous`: going back to it then needs no download. An image a container uses stays, also
/// one of Companion Hub's.
pub(crate) fn remove_old_images(
    current: &str,
    keep_previous: bool,
    engine: &mut dyn ImageEngine,
    log: &dyn Fn(&str),
) {
    if !is_release(current) {
        return;
    }
    let here = engine.tagged_images();
    let mut old: Vec<(&str, &str)> = here
        .iter()
        .filter_map(|reference| Some((release_of(reference)?, reference.as_str())))
        .filter(|(release, _)| compare_versions(release, current).is_lt())
        .collect();
    if keep_previous {
        let previous = old
            .iter()
            .map(|(release, _)| *release)
            .max_by(|a, b| compare_versions(a, b));
        old.retain(|(release, _)| Some(*release) != previous);
    }
    for (_, reference) in old {
        match engine.remove(reference) {
            Ok(()) => log(&format!("Removed {reference}, from an earlier version")),
            Err(error) => log(&format!("Kept {reference}: {error}")),
        }
    }
}

/// [`remove_old_images`] once this version's server has been up twice in a row, `wait` apart. A
/// version whose server doesn't stay up removes nothing. `running` names the images it was started
/// from, which get their tags first, for the version that removes them one day.
pub(crate) fn remove_old_images_once_settled(
    current: &str,
    is_up: &mut dyn FnMut() -> bool,
    wait: &mut dyn FnMut(),
    running: &dyn Fn() -> Vec<String>,
    engine: &mut dyn ImageEngine,
    log: &dyn Fn(&str),
) {
    let mut was_up = false;
    loop {
        wait();
        let up = is_up();
        if up && was_up {
            break;
        }
        was_up = up;
    }
    tag_images(&running(), engine, log);
    remove_old_images(current, true, engine, log);
}

/// What an image takes on disk for each byte downloaded: about 3.3 unpacked (10 GB for the 3 GB of
/// 2026.12.23) and the download itself, which newer Docker versions keep.
const DISK_PER_DOWNLOADED_BYTE: u64 = 4;

/// Left free for Memory itself, which keeps running and saving during the download.
const SPARE_BYTES: u64 = 2_000_000_000;

/// What the person can do when space is short. On a Mac only the size that Docker Desktop allows its
/// own disk is measured, so room made on the Mac changes nothing.
fn how_to_make_room(os: &str) -> &'static str {
    if os == "macos" {
        "Give Docker more disk space in Docker Desktop > Settings > Resources and try again."
    } else {
        "Free up some space and try again."
    }
}

/// Refuses an update that Docker has no room for. A disk that fills up during the pulls also keeps
/// the running Memory from saving anything. When space is short, the images of every version before
/// `current` go first. Nothing is refused when the sizes or the free space can't be told.
pub(crate) fn check_room(
    server: &ServerImages,
    platform: &str,
    current: &str,
    engine: &mut dyn ImageEngine,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    let needed = match server.missing_size(platform, engine) {
        None | Some(0) => return Ok(()),
        Some(download) => download * DISK_PER_DOWNLOADED_BYTE + SPARE_BYTES,
    };
    let short = |free: Option<u64>| free.filter(|free| *free < needed);
    if short(engine.free_space()).is_none() {
        return Ok(());
    }
    remove_old_images(current, false, engine, log);
    match short(engine.free_space()) {
        None => Ok(()),
        Some(free) => Err(format!(
            "The update needs about {} GB of free disk space, and Docker has {} GB. {}",
            needed.div_ceil(1_000_000_000),
            free / 1_000_000_000,
            how_to_make_room(std::env::consts::OS)
        )),
    }
}

/// What `df -Pk` says about one disk, in bytes.
#[derive(Debug, PartialEq, Eq)]
struct DiskSpace {
    used: u64,
    free: u64,
}

/// The last line of `df -Pk <path>`: file system, size, used, available, percent, mount point.
fn parse_df(output: &str) -> Option<DiskSpace> {
    let mut columns = output.lines().last()?.split_whitespace().skip(2);
    let mut kilobytes = || Some(columns.next()?.parse::<u64>().ok()? * 1024);
    Some(DiskSpace {
        used: kilobytes()?,
        free: kilobytes()?,
    })
}

/// What Docker Desktop can still take of this computer's drive: what the drive has free, plus the
/// room inside Docker's disk file, which doesn't shrink when images go. None when the file isn't
/// where Docker Desktop puts it: the person moved it, so it is on a drive this doesn't know.
#[cfg(target_os = "windows")]
fn room_on_drive(used_in_docker: u64) -> Option<u64> {
    let app_data = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    let disk = std::fs::metadata(app_data.join(r"Docker\wsl\disk\docker_data.vhdx")).ok()?;
    Some(free_on_drive_of(&app_data)? + disk.len().saturating_sub(used_in_docker))
}

#[cfg(target_os = "windows")]
fn free_on_drive_of(folder: &std::path::Path) -> Option<u64> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // The path goes in through the environment, never into the script text.
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[IO.DriveInfo]::new($env:CI_MEMORY_DRIVE_TO_MEASURE).AvailableFreeSpace",
        ])
        .env("CI_MEMORY_DRIVE_TO_MEASURE", folder)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout).trim().parse().ok()
}

/// Layer sizes by the short id `docker pull` prints: the first 12 hex digits of the layer digest.
fn short_layer_sizes(platform: Option<&ImagePlatform>) -> HashMap<String, u64> {
    platform
        .map(|p| {
            p.layers
                .iter()
                .filter_map(|layer| {
                    let hex = layer
                        .digest
                        .strip_prefix("sha256:")
                        .unwrap_or(&layer.digest);
                    hex.get(..12)
                        .map(|id| (id.to_ascii_lowercase(), layer.size))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The layer a `docker pull` line says is finished, by its short id. `Download complete` comes
/// before `Pull complete` for the same layer and `Already exists` stands for both.
fn finished_layer(line: &str) -> Option<&str> {
    let (id, status) = line.trim().split_once(": ")?;
    if id.len() != 12 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let status = status.trim();
    (status == "Download complete" || status == "Pull complete" || status == "Already exists")
        .then_some(id)
}

/// A pull that prints nothing for this long is taken as stuck. Long, because `docker pull` without
/// a terminal prints a line only when a layer changes state and one layer of the HBPE image takes
/// minutes on a slow connection.
const PULL_SILENCE_LIMIT: Duration = Duration::from_secs(30 * 60);

/// The real thing: the `docker` CLI on the daemon the stack runs on.
pub(crate) struct DockerCli;

impl ImageEngine for DockerCli {
    fn has_image(&mut self, reference: &str) -> bool {
        crate::stack_manager::docker_command()
            .args(["image", "inspect", "--format", "{{.Id}}", reference])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn pull(&mut self, reference: &str, on_line: &mut dyn FnMut(&str)) -> Result<(), String> {
        let mut child = crate::stack_manager::docker_command()
            .args(["pull", reference])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not run docker pull: {e}"))?;

        let stdout = child.stdout.take().ok_or("docker pull has no output")?;
        let mut stderr = child
            .stderr
            .take()
            .ok_or("docker pull has no error output")?;
        let errors = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            text
        });
        let (lines, received) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if lines.send(line).is_err() {
                    break;
                }
            }
        });

        loop {
            match received.recv_timeout(PULL_SILENCE_LIMIT) {
                Ok(line) => on_line(&line),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "docker pull printed nothing for {} minutes",
                        PULL_SILENCE_LIMIT.as_secs() / 60
                    ));
                }
            }
        }

        let status = child
            .wait()
            .map_err(|e| format!("could not wait for docker pull: {e}"))?;
        let errors = errors.join().unwrap_or_default();
        if status.success() {
            return Ok(());
        }
        Err(why_it_failed(&errors, "docker pull"))
    }

    fn tag(&mut self, reference: &str, tagged: &str) -> Result<(), String> {
        let output = crate::stack_manager::docker_command()
            .args(["image", "tag", reference, tagged])
            .output()
            .map_err(|e| format!("could not run docker image tag: {e}"))?;
        if output.status.success() {
            return Ok(());
        }
        Err(why_it_failed(
            &String::from_utf8_lossy(&output.stderr),
            "docker image tag",
        ))
    }

    fn tagged_images(&mut self) -> Vec<String> {
        crate::stack_manager::docker_command()
            .args(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .map(|line| line.trim().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Without `--force`: that would also remove the image of a stopped container.
    fn remove(&mut self, reference: &str) -> Result<(), String> {
        let output = crate::stack_manager::docker_command()
            .args(["image", "rm", reference])
            .output()
            .map_err(|e| format!("could not run docker image rm: {e}"))?;
        if output.status.success() {
            return Ok(());
        }
        Err(why_it_failed(
            &String::from_utf8_lossy(&output.stderr),
            "docker image rm",
        ))
    }

    /// Read inside the running gateway: its files are on the disk Docker keeps all images,
    /// containers and volumes on. On Windows the drive that disk grows on counts too. On a Mac only
    /// the size Docker Desktop limits its disk to does.
    fn free_space(&mut self) -> Option<u64> {
        let output = crate::stack_manager::docker_command()
            .args([
                "exec",
                &crate::stack_manager::gateway_container(),
                "df",
                "-Pk",
                "/",
            ])
            .output()
            .ok()
            .filter(|output| output.status.success())?;
        let docker = parse_df(&String::from_utf8_lossy(&output.stdout))?;
        #[cfg(target_os = "windows")]
        if let Some(room) = room_on_drive(docker.used) {
            return Some(docker.free.min(room));
        }
        Some(docker.free)
    }
}

/// The last line of a command's error output that says something.
fn why_it_failed(errors: &str, command: &str) -> String {
    errors
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map_or_else(|| format!("{command} failed"), str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    const API: &str = "ghcr.io/companionintelligence/companion/api:2026.11.26@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const GATEWAY: &str =
        "ghcr.io/companionintelligence/companion/gateway:2026.11.26@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const POWERSYNC: &str = "journeyapps/powersync-service:1.23.0@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

    fn layer(digest_start: &str, size: u64) -> ImageLayer {
        ImageLayer {
            digest: format!(
                "sha256:{digest_start}{}",
                "0".repeat(64 - digest_start.len())
            ),
            size,
        }
    }

    fn image(reference: &str, amd64: Option<Vec<ImageLayer>>) -> ServerImage {
        let mut platforms = HashMap::new();
        if let Some(layers) = amd64 {
            platforms.insert(
                "linux/amd64".to_string(),
                ImagePlatform {
                    size: layers.iter().map(|l| l.size).sum(),
                    layers,
                },
            );
        }
        ServerImage {
            reference: reference.to_string(),
            platforms,
        }
    }

    fn release() -> ServerImages {
        ServerImages {
            image_tag: "2026.11.26".to_string(),
            images: vec![
                image(
                    API,
                    Some(vec![layer("aaaaaaaaaaaa", 100), layer("bbbbbbbbbbbb", 300)]),
                ),
                image(GATEWAY, Some(vec![layer("cccccccccccc", 50)])),
                // Compose names the api image for three services: one pull.
                image(
                    API,
                    Some(vec![layer("aaaaaaaaaaaa", 100), layer("bbbbbbbbbbbb", 300)]),
                ),
                image(POWERSYNC, Some(vec![layer("dddddddddddd", 25)])),
            ],
        }
    }

    /// Stands in for Docker: which images are here, the lines each pull prints and which pull fails.
    #[derive(Default)]
    struct FakeDocker {
        present: Vec<&'static str>,
        lines: HashMap<&'static str, Vec<&'static str>>,
        failing: Option<&'static str>,
        pulled: Vec<String>,
        tagged: Vec<String>,
        tags_given: Vec<(String, String)>,
        /// The image a container uses.
        in_use: Option<&'static str>,
        removed: Vec<String>,
        free: Option<u64>,
        /// What each removed image adds to `free`.
        image_size: u64,
    }

    impl ImageEngine for FakeDocker {
        fn has_image(&mut self, reference: &str) -> bool {
            self.present.contains(&reference)
        }

        fn pull(&mut self, reference: &str, on_line: &mut dyn FnMut(&str)) -> Result<(), String> {
            self.pulled.push(reference.to_string());
            for line in self.lines.get(reference).cloned().unwrap_or_default() {
                on_line(line);
            }
            if self.failing == Some(reference) {
                return Err("manifest unknown".to_string());
            }
            Ok(())
        }

        fn tag(&mut self, reference: &str, tagged: &str) -> Result<(), String> {
            if self.failing == Some(reference) {
                return Err("No such image".to_string());
            }
            self.tagged.push(tagged.to_string());
            self.tags_given
                .push((reference.to_string(), tagged.to_string()));
            Ok(())
        }

        fn tagged_images(&mut self) -> Vec<String> {
            self.tagged.clone()
        }

        fn remove(&mut self, reference: &str) -> Result<(), String> {
            if self.in_use == Some(reference) {
                return Err("conflict: container 1a2b is using its referenced image".to_string());
            }
            self.removed.push(reference.to_string());
            self.free = self.free.map(|free| free + self.image_size);
            Ok(())
        }

        fn free_space(&mut self) -> Option<u64> {
            self.free
        }
    }

    #[test]
    fn plans_each_image_once_and_sums_its_size_for_the_platform() {
        let server = release();
        assert_eq!(server.unique().len(), 3);
        assert_eq!(server.download_size("linux/amd64"), Some(475));
        // No sizes for arm64 in this manifest: the total is unknown, not zero.
        assert_eq!(server.download_size("linux/arm64"), None);
        assert!(server.validate().is_ok());
    }

    #[test]
    fn counts_only_the_images_still_to_download() {
        let server = release();
        let mut docker = FakeDocker::default();
        assert_eq!(server.missing_size("linux/amd64", &mut docker), Some(475));

        docker.present = vec![API];
        assert_eq!(server.missing_size("linux/amd64", &mut docker), Some(75));

        docker.present = vec![API, GATEWAY, POWERSYNC];
        assert_eq!(server.missing_size("linux/amd64", &mut docker), Some(0));
        // Nothing missing, so no size is unknown either.
        assert_eq!(server.missing_size("linux/arm64", &mut docker), Some(0));

        docker.present.clear();
        assert_eq!(server.missing_size("linux/arm64", &mut docker), None);
        assert!(docker.pulled.is_empty());
    }

    #[test]
    fn pulls_only_the_missing_images_and_counts_finished_layers() {
        let server = release();
        let mut docker = FakeDocker {
            present: vec![GATEWAY],
            lines: HashMap::from([(
                API,
                vec![
                    "2026.11.26: Pulling from companionintelligence/companion/api",
                    "aaaaaaaaaaaa: Pulling fs layer",
                    "bbbbbbbbbbbb: Pulling fs layer",
                    "aaaaaaaaaaaa: Download complete",
                    // The same layer again must not count twice.
                    "aaaaaaaaaaaa: Pull complete",
                    "bbbbbbbbbbbb: Already exists",
                    "Digest: sha256:0123",
                ],
            )]),
            ..FakeDocker::default()
        };
        let mut seen = Vec::new();
        pull_images(&server, "linux/amd64", &mut docker, &mut |p| seen.push(p)).expect("pulls");

        assert_eq!(docker.pulled, [API, POWERSYNC]);
        let done: Vec<u64> = seen.iter().map(|p| p.done_bytes).collect();
        // 100 then 400 from the api layers and 425 at the end. The gateway is here already, so its
        // 50 are in neither the total nor the bytes done.
        assert!(done.windows(2).all(|pair| pair[0] <= pair[1]), "{done:?}");
        assert!(done.contains(&100) && done.contains(&400));
        assert!(seen.iter().all(|p| p.total_bytes == Some(425)), "{seen:?}");
        assert_eq!(
            seen.last().map(|p| (p.done_bytes, p.total_bytes)),
            Some((425, Some(425)))
        );
        assert_eq!(seen.last().map(|p| (p.image, p.images)), Some((3, 3)));
    }

    #[test]
    fn with_every_image_here_there_is_nothing_to_download() {
        let server = release();
        let mut docker = FakeDocker {
            present: vec![API, GATEWAY, POWERSYNC],
            ..FakeDocker::default()
        };
        let mut seen = Vec::new();
        pull_images(&server, "linux/amd64", &mut docker, &mut |p| seen.push(p)).expect("pulls");
        assert!(docker.pulled.is_empty());
        assert!(seen
            .iter()
            .all(|p| p.done_bytes == 0 && p.total_bytes == Some(0)));
        assert_eq!(seen.last().map(|p| (p.image, p.images)), Some((3, 3)));
    }

    #[test]
    fn a_failed_pull_stops_the_rest() {
        let server = release();
        let mut docker = FakeDocker {
            failing: Some(GATEWAY),
            ..FakeDocker::default()
        };
        let error = pull_images(&server, "linux/amd64", &mut docker, &mut |_| {}).unwrap_err();
        assert!(error.contains("gateway:2026.11.26"), "{error}");
        assert!(error.contains("manifest unknown"), "{error}");
        // powersync, after the failure, was never asked for.
        assert_eq!(docker.pulled.len(), 2);
    }

    #[test]
    fn without_sizes_it_still_pulls_and_counts_images() {
        let server = release();
        let mut docker = FakeDocker::default();
        let mut seen = Vec::new();
        pull_images(&server, "linux/arm64", &mut docker, &mut |p| seen.push(p)).expect("pulls");
        assert_eq!(docker.pulled.len(), 3);
        assert!(seen
            .iter()
            .all(|p| p.total_bytes.is_none() && p.done_bytes == 0));
        assert_eq!(seen.last().map(|p| p.image), Some(3));
    }

    /// Docker's images after two updates, beside ones that aren't this app's to remove.
    fn three_versions() -> Vec<String> {
        let mut here: Vec<String> = ["2026.12.29.1", "2026.12.18", "2026.12.29"]
            .iter()
            .flat_map(|release| {
                ["api", "database"].map(|name| format!("{SERVER_REPOSITORIES}{name}:{release}"))
            })
            .collect();
        here.extend(
            [
                // Companion Hub names Memory's images by digest, so Docker may list them without a tag.
                "ghcr.io/companionintelligence/companion/api:<none>",
                // Downloaded for an update that isn't installed yet.
                "ghcr.io/companionintelligence/companion/api:2026.12.30",
                "ghcr.io/companionintelligence/companion/api:latest",
                "ghcr.io/companionintelligence/companion/api:pr-onboarding-test",
                "ghcr.io/companionintelligence/companion/tools/api:2026.1.1",
                "ghcr.io/companionintelligence/companion-hub:2026.1.1",
                "journeyapps/powersync-service:1.23.0",
                "clickhouse:2025.1.1",
            ]
            .map(str::to_string),
        );
        here
    }

    #[test]
    fn removes_the_images_of_versions_before_the_previous_one() {
        let mut docker = FakeDocker {
            tagged: three_versions(),
            ..FakeDocker::default()
        };
        remove_old_images("2026.12.29.1", true, &mut docker, &|_| {});
        assert_eq!(
            docker.removed,
            [
                "ghcr.io/companionintelligence/companion/api:2026.12.18",
                "ghcr.io/companionintelligence/companion/database:2026.12.18"
            ]
        );

        // A local build runs on a tag that isn't a release's: nothing counts as older.
        docker.removed.clear();
        for current in ["dev-abc123", "latest", ""] {
            remove_old_images(current, false, &mut docker, &|_| {});
        }
        assert!(docker.removed.is_empty(), "{:?}", docker.removed);
    }

    #[test]
    fn an_old_image_a_container_uses_stays() {
        let mut docker = FakeDocker {
            tagged: three_versions(),
            in_use: Some("ghcr.io/companionintelligence/companion/api:2026.12.18"),
            ..FakeDocker::default()
        };
        let logged = std::cell::RefCell::new(Vec::new());
        remove_old_images("2026.12.29.1", true, &mut docker, &|line| {
            logged.borrow_mut().push(line.to_string())
        });
        assert_eq!(
            docker.removed,
            ["ghcr.io/companionintelligence/companion/database:2026.12.18"]
        );
        let logged = logged.into_inner();
        assert_eq!(logged.len(), 2);
        assert!(logged[0].contains("api:2026.12.18: conflict"), "{logged:?}");
    }

    #[test]
    fn old_images_stay_until_the_new_version_has_stayed_up() {
        let mut docker = FakeDocker {
            tagged: three_versions(),
            ..FakeDocker::default()
        };
        let mut waits = 0;
        // Starting, up, down again (a restart), up and still up at the next look.
        let mut up = [false, true, false, true, true].into_iter();
        remove_old_images_once_settled(
            "2026.12.29.1",
            &mut || up.next().expect("not asked again once settled"),
            &mut || waits += 1,
            &Vec::new,
            &mut docker,
            &|_| {},
        );
        assert_eq!((up.next(), waits), (None, 5));
        assert_eq!(docker.removed.len(), 2);
    }

    /// The server images of one release as the updater and the pins file name them.
    fn by_digest(release: &str) -> Vec<String> {
        ["api", "database"]
            .map(|name| {
                format!(
                    "{SERVER_REPOSITORIES}{name}:{release}@sha256:{}",
                    "a".repeat(64)
                )
            })
            .to_vec()
    }

    #[test]
    fn images_pulled_by_digest_are_removed_two_versions_later() {
        // Docker lists only what gets a tag, so without one nothing would ever be removed.
        let mut docker = FakeDocker::default();
        for release in ["2026.12.30", "2027.1.5", "2027.1.12"] {
            remove_old_images_once_settled(
                release,
                &mut || true,
                &mut || {},
                &|| by_digest(release),
                &mut docker,
                &|_| {},
            );
        }
        assert_eq!(
            docker.removed,
            [
                "ghcr.io/companionintelligence/companion/api:2026.12.30",
                "ghcr.io/companionintelligence/companion/database:2026.12.30"
            ]
        );
    }

    #[test]
    fn a_pulled_server_image_gets_its_own_tag() {
        let mut docker = FakeDocker::default();
        pull_images(&release(), "linux/amd64", &mut docker, &mut |_| {}).expect("pulls");
        // PowerSync's image is not Memory's to remove, so it gets none.
        assert_eq!(
            docker.tags_given,
            [API, GATEWAY].map(|reference| {
                let (tagged, _) = reference.split_once('@').expect("a digest");
                (reference.to_string(), tagged.to_string())
            })
        );
    }

    #[test]
    fn an_image_that_cannot_be_tagged_stops_nothing() {
        let mut docker = FakeDocker {
            tagged: three_versions(),
            failing: Some(API),
            ..FakeDocker::default()
        };
        let logged = std::cell::RefCell::new(Vec::new());
        remove_old_images_once_settled(
            "2026.12.29.1",
            &mut || true,
            &mut || {},
            &|| vec![API.to_string(), POWERSYNC.to_string()],
            &mut docker,
            &|line| logged.borrow_mut().push(line.to_string()),
        );
        assert!(docker.tags_given.is_empty());
        assert_eq!(docker.removed.len(), 2);
        assert!(
            logged.into_inner()[0].contains("No such image"),
            "the failure is logged"
        );
    }

    /// An update that downloads 3 GB.
    fn large_release() -> ServerImages {
        ServerImages {
            image_tag: "2026.12.30".to_string(),
            images: vec![image(
                "ghcr.io/companionintelligence/companion/hbpe-service:2026.12.30",
                Some(vec![layer("aaaaaaaaaaaa", 3_000_000_000)]),
            )],
        }
    }

    #[test]
    fn an_update_docker_has_no_room_for_is_refused_with_what_it_needs() {
        let mut docker = FakeDocker {
            free: Some(9_900_000_000),
            ..FakeDocker::default()
        };
        let check = |docker: &mut FakeDocker, platform| {
            check_room(&large_release(), platform, "2026.12.29.1", docker, &|_| {})
        };
        assert_eq!(
            check(&mut docker, "linux/amd64").unwrap_err(),
            format!(
                "The update needs about 14 GB of free disk space, and Docker has 9 GB. {}",
                how_to_make_room(std::env::consts::OS)
            )
        );

        // The manifest has no sizes for this computer, or Docker can't say what is free.
        assert_eq!(check(&mut docker, "linux/arm64"), Ok(()));
        docker.free = None;
        assert_eq!(check(&mut docker, "linux/amd64"), Ok(()));

        // Already downloaded.
        docker.free = Some(0);
        docker.present = vec!["ghcr.io/companionintelligence/companion/hbpe-service:2026.12.30"];
        assert_eq!(check(&mut docker, "linux/amd64"), Ok(()));
    }

    #[test]
    fn only_a_mac_is_told_to_give_docker_a_larger_disk() {
        assert_eq!(
            how_to_make_room("macos"),
            "Give Docker more disk space in Docker Desktop > Settings > Resources and try again."
        );
        for os in ["windows", "linux"] {
            assert_eq!(how_to_make_room(os), "Free up some space and try again.");
        }
    }

    #[test]
    fn older_versions_make_room_for_an_update_only_when_it_is_short() {
        let mut docker = FakeDocker {
            tagged: three_versions(),
            free: Some(14_000_000_000),
            image_size: 3_000_000_000,
            ..FakeDocker::default()
        };
        let check = |docker: &mut FakeDocker| {
            check_room(
                &large_release(),
                "linux/amd64",
                "2026.12.29.1",
                docker,
                &|_| {},
            )
        };
        assert_eq!(check(&mut docker), Ok(()));
        assert!(docker.removed.is_empty(), "{:?}", docker.removed);

        // The previous version goes too. The one that is running stays.
        docker.free = Some(5_000_000_000);
        assert_eq!(check(&mut docker), Ok(()));
        assert_eq!(docker.removed.len(), 4, "{:?}", docker.removed);
        assert!(docker
            .removed
            .iter()
            .all(|image| image.ends_with(":2026.12.18") || image.ends_with(":2026.12.29")));
    }

    #[test]
    fn reads_what_df_says_about_dockers_disk() {
        let output = "Filesystem           1024-blocks    Used Available Capacity Mounted on\n\
                      overlay              1055762868 23437500 978666488   2% /\n";
        assert_eq!(
            parse_df(output),
            Some(DiskSpace {
                used: 24_000_000_000,
                free: 1_002_154_483_712
            })
        );
        for other in ["", "df: /: can't find mount point", "overlay 1 x 2 3% /"] {
            assert_eq!(parse_df(other), None, "{other}");
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn reads_the_free_space_of_the_computers_drive() {
        let folder = tempfile::tempdir().expect("tempdir");
        assert!(free_on_drive_of(folder.path()).is_some_and(|free| free > 0));
    }

    #[test]
    fn reads_finished_layers_from_docker_pull_output() {
        assert_eq!(
            finished_layer("a1b2c3d4e5f6: Pull complete"),
            Some("a1b2c3d4e5f6")
        );
        assert_eq!(
            finished_layer("a1b2c3d4e5f6: Already exists"),
            Some("a1b2c3d4e5f6")
        );
        assert_eq!(
            finished_layer("a1b2c3d4e5f6: Download complete\r"),
            Some("a1b2c3d4e5f6")
        );
        for other in [
            "a1b2c3d4e5f6: Pulling fs layer",
            "a1b2c3d4e5f6: Waiting",
            "2026.11.26: Pulling from companionintelligence/companion/api",
            "Digest: sha256:a1b2",
            "Status: Downloaded newer image for x",
            "",
        ] {
            assert_eq!(finished_layer(other), None, "{other}");
        }
    }

    #[test]
    fn only_plain_tagged_references_are_pulled() {
        for good in [
            "ghcr.io/companionintelligence/companion/api:2026.11.26",
            "journeyapps/powersync-service:1.23.0",
            "localhost:5000/ci/api:dev-abc123",
            "ghcr.io/companionintelligence/companion/api@sha256:0123abcd",
        ] {
            assert!(is_valid_image_reference(good), "{good}");
        }
        for bad in [
            "",
            "--help",
            "-q",
            "ghcr.io/companionintelligence/companion/api",
            "localhost:5000/ci/api",
            "api:2026.11.26; rm -rf /",
            "api:$(id)",
            "api:2026.11.26\n",
            "ghcr.io//api:1",
            "api:",
            "/api:1",
        ] {
            assert!(!is_valid_image_reference(bad), "{bad:?}");
        }
        let mut server = release();
        server.images.push(image("--help", None));
        assert!(server.validate().is_err());
        assert!(ServerImages {
            image_tag: "x".to_string(),
            images: vec![]
        }
        .validate()
        .is_err());
    }

    /// A tag can be moved to another image after the release was signed.
    #[test]
    fn a_reference_without_its_whole_digest_is_refused() {
        for good in [
            API.to_string(),
            format!("localhost:5000/ci/api@sha256:{}", "0".repeat(64)),
        ] {
            assert!(is_pinned_image_reference(&good), "{good}");
        }
        for bad in [
            "ghcr.io/companionintelligence/companion/api:2026.11.26".to_string(),
            "ghcr.io/companionintelligence/companion/api:2026.11.26@sha256:0123abcd".to_string(),
            format!("api:1@sha512:{}", "a".repeat(64)),
            format!("api:1@sha256:{}", "A".repeat(64)),
            format!("api:1@sha256:{}@sha256:{}", "a".repeat(64), "b".repeat(64)),
            format!("@sha256:{}", "a".repeat(64)),
        ] {
            assert!(!is_pinned_image_reference(&bad), "{bad}");
            let server = ServerImages {
                image_tag: "2026.11.26".to_string(),
                images: vec![image(API, None), image(&bad, None)],
            };
            assert!(server.validate().is_err(), "{bad}");
        }
    }

    #[test]
    fn the_platform_comes_from_the_daemon_or_this_processor() {
        assert_eq!(
            platform_or_default(Some("linux/arm64"), "x86_64"),
            "linux/arm64"
        );
        assert_eq!(
            platform_or_default(Some("linux/amd64"), "aarch64"),
            "linux/amd64"
        );
        assert_eq!(platform_or_default(None, "aarch64"), "linux/arm64");
        assert_eq!(platform_or_default(None, "x86_64"), "linux/amd64");
        // Windows containers, or garbage, fall back too.
        assert_eq!(
            platform_or_default(Some("windows/amd64"), "x86_64"),
            "linux/amd64"
        );
        assert_eq!(
            platform_or_default(Some("linux/"), "aarch64"),
            "linux/arm64"
        );
    }

    #[test]
    fn reads_the_manifest_shape_the_release_script_writes() {
        let json = r#"{
            "imageTag": "2026.11.26",
            "images": [
                { "ref": "ghcr.io/companionintelligence/companion/api:2026.11.26",
                  "platforms": { "linux/amd64": { "size": 10, "layers": [ { "digest": "sha256:ab", "size": 10 } ] } } },
                { "ref": "journeyapps/powersync-service:1.23.0" }
            ]
        }"#;
        let server: ServerImages = serde_json::from_str(json).expect("parses");
        assert_eq!(server.image_tag, "2026.11.26");
        assert_eq!(server.images.len(), 2);
        assert!(server.images[1].platforms.is_empty());
        assert_eq!(server.download_size("linux/amd64"), None);
    }
}
