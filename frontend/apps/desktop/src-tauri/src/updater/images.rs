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

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::process::Stdio;
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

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

/// The two things the pulls need from Docker, so tests can stand in for it.
pub(crate) trait ImageEngine {
    /// Whether the image is here already (a retry after a failed update, or a release whose
    /// images an earlier one shares).
    fn has_image(&mut self, reference: &str) -> bool;
    /// Pulls `reference`, handing each line `docker pull` prints to `on_line`.
    fn pull(&mut self, reference: &str, on_line: &mut dyn FnMut(&str)) -> Result<(), String>;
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
        done = before + image_size;
        on_progress(report(done));
    }
    Ok(())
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
        let reason = errors
            .lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("docker pull failed");
        Err(reason.to_string())
    }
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
