//! Memory Desktop's self-updater.
//!
//! Copied from Companion Hub's desktop updater (`packages/desktop/src-tauri/src/updater.rs` in
//! Companion-Hub) and changed where Memory differs. The design notes are in
//! `frontend/apps/desktop/SELF-UPDATE.md`. In short:
//!
//! ```text
//! dl.ci.computer/memory/latest.json                    {"version":"2026.11.26", ...}
//! dl.ci.computer/memory/v<version>/manifest.json       installers (url, size, sha256) and server images
//! dl.ci.computer/memory/v<version>/manifest.json.sig   Ed25519 over the manifest (update_signature.rs)
//! dl.ci.computer/memory/v<version>/<os>/...            the installers
//! ```
//!
//! Dev builds read `dl-dev.ci.computer/memory/` instead. The updater trusts nothing outside that
//! host and that folder: the Hub's own files share the bucket.
//!
//! An update never starts without a click. Once it does: pull the new version's server images
//! (`images`), download the installer and check it, install it, start the new version (`install`).
//! Any failure before the install leaves the old version running as it was.
//!
//! Every start of a released build reads its own version's manifest too ([`server_images_of`]), for
//! the exact server images to run (`image_pins.rs`).

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub(crate) mod images;
pub(crate) mod install;
pub(crate) mod version;

pub(crate) use install::{prepare_self_restart_for_update, RELAUNCH_AFTER_UPDATE_FLAG};

/// The feed production builds read. `CI_MEMORY_ENVIRONMENT=production` at build time picks it.
pub(crate) const PRODUCTION_UPDATE_BASE: &str = "https://dl.ci.computer/memory";
/// The feed every other build reads.
pub(crate) const DEV_UPDATE_BASE: &str = "https://dl-dev.ci.computer/memory";

/// Debug builds only: another feed to read, such as `http://127.0.0.1:8765/memory`.
#[cfg(debug_assertions)]
const UPDATE_BASE_URL_ENV: &str = "CI_MEMORY_UPDATE_BASE_URL";

/// The GitHub releases of the desktop app, where every installer can be downloaded by hand.
pub(crate) const RELEASES_PAGE: &str =
    "https://github.com/companionintelligence/Companion-Memory/releases";

/// The most of `latest.json` or `manifest.json` this reads. A manifest with every image's layers
/// is tens of KB.
const MAX_METADATA_BYTES: usize = 4 * 1024 * 1024;

/// Whether desktop-release.yml built this binary for production (`CI_MEMORY_ENVIRONMENT`).
pub(crate) fn is_production_build() -> bool {
    matches!(
        option_env!("CI_MEMORY_ENVIRONMENT").map(str::trim),
        Some("production")
    )
}

/// The version this binary is. desktop-release.yml stamps the release's full version into
/// `CI_MEMORY_BUILD_VERSION`, because the version Tauri and Cargo carry has three numbers at most:
/// the re-cut 2026.11.26.1 builds as 2026.11.26 (scripts/release/release-plan.mjs) and only the
/// stamp tells the two apart. A local build has no stamp and is its Cargo version.
pub(crate) fn running_version() -> String {
    let stamped = option_env!("CI_MEMORY_BUILD_VERSION")
        .map(str::trim)
        .filter(|version| !version.is_empty());
    let version = stamped.unwrap_or(env!("CARGO_PKG_VERSION"));
    let version = version.strip_prefix("desktop-").unwrap_or(version);
    version.strip_prefix('v').unwrap_or(version).to_string()
}

/// The release page of `version` on GitHub, for downloading it by hand. Desktop tags are
/// `desktop-v<version>`. Without a usable version, the list of releases.
pub(crate) fn release_page(version: &str) -> String {
    let version = version.trim().trim_start_matches('v');
    if version::is_plain_version(version) {
        format!("{RELEASES_PAGE}/tag/desktop-v{version}")
    } else {
        RELEASES_PAGE.to_string()
    }
}

/// Where update metadata and installers come from and what counts as coming from there.
#[derive(Debug, Clone)]
pub(crate) struct UpdateSource {
    /// `https://dl.ci.computer/memory`, without a trailing slash.
    base: String,
    scheme: String,
    /// Host and port as a URL parser normalizes them: `dl.ci.computer`, `127.0.0.1:8765`.
    authority: String,
    /// Every trusted URL's path starts with this: `/memory/`.
    path_prefix: String,
    /// What comes before the version in the folder a manifest is in.
    manifest_folder: &'static str,
    /// GitHub hands a release file over from another host. That is safe for a manifest, whose
    /// signatures are checked wherever it came from.
    redirects_anywhere: bool,
}

impl UpdateSource {
    fn compiled_in() -> Self {
        let base = if is_production_build() {
            PRODUCTION_UPDATE_BASE
        } else {
            DEV_UPDATE_BASE
        };
        Self::from_base(base).expect("the compiled-in update feed is a valid URL")
    }

    /// The feed for this binary. Release builds can't be pointed elsewhere: the override is
    /// compiled out of them.
    pub(crate) fn resolve() -> Self {
        #[cfg(debug_assertions)]
        if let Some(source) = std::env::var(UPDATE_BASE_URL_ENV)
            .ok()
            .and_then(|base| Self::from_base(&base))
        {
            return source;
        }
        Self::compiled_in()
    }

    /// Reads a feed base like `https://dl.ci.computer/memory`. Plain http only in debug and test
    /// builds, for a local feed.
    fn from_base(base: &str) -> Option<Self> {
        let trimmed = base.trim().trim_end_matches('/');
        let url = reqwest::Url::parse(trimmed).ok()?;
        let allowed = url.scheme() == "https"
            || (url.scheme() == "http" && cfg!(any(debug_assertions, test)));
        if !allowed || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        Some(Self {
            base: trimmed.to_string(),
            scheme: url.scheme().to_string(),
            authority: authority_of(&url)?,
            path_prefix: format!("{}/", url.path().trim_end_matches('/')),
            manifest_folder: "v",
            redirects_anywhere: false,
        })
    }

    /// The GitHub Releases, which hold each production release's signed manifest beside its
    /// installers. Only [`server_images_of`] reads it: updates come from the feed.
    fn github_releases() -> Option<Self> {
        let mut source = Self::from_base(&format!("{RELEASES_PAGE}/download"))?;
        source.manifest_folder = "desktop-v";
        source.redirects_anywhere = true;
        Some(source)
    }

    fn latest_url(&self) -> String {
        format!("{}/latest.json", self.base)
    }

    fn manifest_url(&self, version: &str) -> Option<String> {
        let version = version.trim_start_matches('v');
        version::is_plain_version(version).then(|| {
            format!(
                "{}/{}{version}/manifest.json",
                self.base, self.manifest_folder
            )
        })
    }

    /// Whether `url` is on this feed's host, under its folder, over its scheme. Checked on the URL
    /// as a client would resolve it (dot segments and backslashes normalized, so
    /// `/memory/../latest.json` is `/latest.json`) and refused outright when any raw segment
    /// decodes to `..`, the check Companion Hub makes.
    pub(crate) fn is_trusted(&self, url: &str) -> bool {
        if path_has_parent_traversal(url) {
            return false;
        }
        let Ok(parsed) = reqwest::Url::parse(url) else {
            return false;
        };
        parsed.scheme() == self.scheme
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && authority_of(&parsed).as_deref() == Some(self.authority.as_str())
            && parsed.path().starts_with(&self.path_prefix)
    }

    /// An HTTP client for this place's manifests.
    fn manifest_client(&self, timeout: Duration) -> Result<reqwest::blocking::Client, String> {
        if !self.redirects_anywhere {
            return self.http_client(timeout);
        }
        reqwest::blocking::Client::builder()
            .timeout(timeout)
            .https_only(true)
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))
    }

    /// An HTTP client that follows a redirect only to a URL this feed trusts.
    pub(crate) fn http_client(
        &self,
        timeout: Duration,
    ) -> Result<reqwest::blocking::Client, String> {
        let source = self.clone();
        reqwest::blocking::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() <= 5 && source.is_trusted(attempt.url().as_str()) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))
    }
}

/// `host` or `host:port`, the port left out when it is the scheme's own.
fn authority_of(url: &reqwest::Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

fn path_has_parent_traversal(url: &str) -> bool {
    let Some(rest) = strip_ascii_case_prefix(url, "https://")
        .or_else(|| strip_ascii_case_prefix(url, "http://"))
    else {
        return true;
    };
    let Some(path_start) = rest.find('/') else {
        return false;
    };
    let path = rest[path_start..]
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    path.split('/')
        .filter(|segment| !segment.is_empty())
        .any(|segment| match decode_path_segment(segment) {
            Ok(decoded) => decoded.split(['/', '\\']).any(|part| part == ".."),
            Err(()) => true,
        })
}

fn strip_ascii_case_prefix<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let (candidate, rest) = input.split_at_checked(prefix.len())?;
    candidate.eq_ignore_ascii_case(prefix).then_some(rest)
}

/// Percent-decodes a path segment up to three times, so `%252e%252e` is caught as `..` too.
pub(crate) fn decode_path_segment(segment: &str) -> Result<String, ()> {
    let mut decoded = segment.to_string();
    for _ in 0..3 {
        let next = percent_decode_once(&decoded)?;
        if next == decoded {
            break;
        }
        decoded = next;
    }
    Ok(decoded)
}

fn percent_decode_once(input: &str) -> Result<String, ()> {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err(());
                }
                let hi = hex_digit(bytes[i + 1])?;
                let lo = hex_digit(bytes[i + 2])?;
                out.push(char::from((hi << 4) | lo));
                i += 3;
            }
            b'+' => {
                out.push(' ');
                i += 1;
            }
            b => {
                out.push(char::from(b));
                i += 1;
            }
        }
    }
    Ok(out)
}

fn hex_digit(byte: u8) -> Result<u8, ()> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(()),
    }
}

// ── This computer ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HostOs {
    Macos,
    Windows,
    Linux,
}

/// This computer as the release manifest sees it: its platform key and the installer format it
/// takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Host {
    pub os: HostOs,
    pub arch: &'static str,
    /// `dmg`, `exe` or `msi`, `deb` or `rpm`, or `appimage` (which releases don't build).
    pub format: &'static str,
}

impl Host {
    /// `darwin-aarch64`, `windows-x86_64`, `linux-x86_64`: the keys build-desktop-manifest.mjs
    /// writes. The universal macOS DMG is listed under both macOS keys.
    pub(crate) fn platform_key(&self) -> String {
        let os = match self.os {
            HostOs::Macos => "darwin",
            HostOs::Windows => "windows",
            HostOs::Linux => "linux",
        };
        format!("{os}-{}", self.arch)
    }

    /// Whether installing asks for the computer's password: `pkexec` for a Linux package, the
    /// Windows elevation prompt for the MSI, which installs for every user.
    pub(crate) fn asks_for_password(&self) -> bool {
        matches!(self.format, "deb" | "rpm" | "msi")
    }
}

fn host_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else {
        "x86_64"
    }
}

/// This computer, worked out once: how the running app was installed doesn't change while it runs.
pub(crate) fn current_host() -> Option<Host> {
    static HOST: OnceLock<Option<Host>> = OnceLock::new();
    *HOST.get_or_init(|| {
        let exe = install::launch_path();
        let (os, format) = if cfg!(target_os = "macos") {
            (HostOs::Macos, "dmg")
        } else if cfg!(target_os = "windows") {
            let program_dirs: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
                .iter()
                .filter_map(std::env::var_os)
                .map(PathBuf::from)
                .collect();
            (
                HostOs::Windows,
                exe.as_deref()
                    .map_or("exe", |exe| windows_package_format(exe, &program_dirs)),
            )
        } else if cfg!(target_os = "linux") {
            let appimage = std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
                && std::env::var_os("APPDIR")
                    .filter(|v| !v.is_empty())
                    .zip(exe.as_deref())
                    .is_some_and(|(appdir, exe)| exe.starts_with(appdir));
            (
                HostOs::Linux,
                linux_package_format(
                    exe.as_deref(),
                    appimage,
                    &std::fs::read_to_string("/etc/os-release").unwrap_or_default(),
                    tool_on_path,
                    package_owns,
                ),
            )
        } else {
            return None;
        };
        Some(Host {
            os,
            arch: host_arch(),
            format,
        })
    })
}

/// The MSI installs under Program Files for every user; the NSIS installer goes in this user's own
/// folder. Updating with the other one would put a second copy beside this one.
pub(crate) fn windows_package_format(exe: &Path, program_dirs: &[PathBuf]) -> &'static str {
    let exe = exe
        .to_string_lossy()
        .to_ascii_lowercase()
        .replace('/', "\\");
    let under = |dir: &PathBuf| {
        let dir = dir
            .to_string_lossy()
            .to_ascii_lowercase()
            .replace('/', "\\");
        let dir = dir.trim_end_matches('\\');
        !dir.is_empty() && exe.starts_with(&format!("{dir}\\"))
    };
    if program_dirs.iter().any(under) {
        "msi"
    } else {
        "exe"
    }
}

/// The format the running app was installed from: the package that owns its program file, and
/// failing that, what `/etc/os-release` and the installed package tools point to (Companion Hub's
/// rule). An AppImage, which releases don't build, gets no update in place.
pub(crate) fn linux_package_format(
    exe: Option<&Path>,
    appimage: bool,
    os_release: &str,
    has_tool: impl Fn(&str) -> bool,
    owns: impl Fn(&str, &Path) -> bool,
) -> &'static str {
    if appimage {
        return "appimage";
    }
    if let Some(exe) = exe {
        if has_tool("dpkg-query") && owns("deb", exe) {
            return "deb";
        }
        if has_tool("rpm") && owns("rpm", exe) {
            return "rpm";
        }
    }
    linux_package_preference_from(os_release, has_tool)
}

/// Whether the system's package database says `exe` came from a package of `format`.
fn package_owns(format: &str, exe: &Path) -> bool {
    let mut command = match format {
        "deb" => std::process::Command::new("dpkg-query"),
        "rpm" => std::process::Command::new("rpm"),
        _ => return false,
    };
    if format == "deb" {
        command.arg("-S");
    } else {
        command.arg("-qf");
    }
    command
        .arg(exe)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// `deb` for Debian, Ubuntu and the distros built on them, `rpm` for Fedora, RHEL and theirs,
/// `appimage` for the rest. Reads `ID` and then each word of `ID_LIKE`, quoted or not.
fn linux_package_preference_from_os_release(content: &str) -> &'static str {
    const DEB_FAMILY: [&str; 4] = ["debian", "ubuntu", "linuxmint", "pop"];
    const RPM_FAMILY: [&str; 5] = ["fedora", "rhel", "centos", "rocky", "almalinux"];
    let field = |key: &str| {
        content
            .lines()
            .filter_map(|line| line.trim().split_once('='))
            .find(|(name, _)| name.trim() == key)
            .map(|(_, value)| value.trim().trim_matches(['"', '\'']).to_ascii_lowercase())
            .unwrap_or_default()
    };
    let id = field("ID");
    let id_like = field("ID_LIKE");
    for name in std::iter::once(id.as_str()).chain(id_like.split_whitespace()) {
        if DEB_FAMILY.contains(&name) {
            return "deb";
        }
        if RPM_FAMILY.contains(&name) {
            return "rpm";
        }
    }
    "appimage"
}

/// The `/etc/os-release` answer and when that doesn't place the distro, the package manager that
/// is installed: `dpkg` with `apt`, then `rpm` with `dnf` or `yum`.
fn linux_package_preference_from(
    os_release: &str,
    has_tool: impl Fn(&str) -> bool,
) -> &'static str {
    match linux_package_preference_from_os_release(os_release) {
        "appimage" if has_tool("dpkg") && (has_tool("apt-get") || has_tool("apt")) => "deb",
        "appimage" if has_tool("rpm") && (has_tool("dnf") || has_tool("yum")) => "rpm",
        preference => preference,
    }
}

/// Whether an executable named `name` is on `PATH` or in the usual system folders. An app started
/// from a desktop launcher can have a short `PATH`.
fn tool_on_path(name: &str) -> bool {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(PathBuf::from))
        .any(|dir| dir.join(name).is_file())
}

// ── The feed and the manifest ────────────────────────────────────────────────

#[derive(Deserialize)]
struct LatestJson {
    version: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ManifestJson {
    version: String,
    /// When the release was published (RFC 3339). Signed with the rest; see [`check_manifest_date`].
    #[serde(default)]
    date: Option<String>,
    platforms: HashMap<String, serde_json::Value>,
    /// The server images the version runs.
    #[serde(default)]
    server: Option<images::ServerImages>,
}

/// One installer, as the signed manifest gives it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Installer {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub format: &'static str,
}

/// What a check found.
#[derive(Debug, Clone)]
pub(crate) struct UpdateCheck {
    pub latest_version: String,
    pub update_available: bool,
    /// This computer's installer, in the format it was installed from. None when the release has
    /// none for it, or when nothing is newer.
    pub installer: Option<Installer>,
    /// The new version's server images. Set whenever an update is available.
    pub server: Option<images::ServerImages>,
}

fn fetch_bytes(
    client: &reqwest::blocking::Client,
    url: &str,
    what: &str,
) -> Result<Vec<u8>, String> {
    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("Could not fetch the {what}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("The {what} returned HTTP {}", response.status()));
    }
    // Read no more than the cap: the download server is not trusted (update_signature.rs), and
    // reading the whole body first would let it fill memory before the size is checked.
    if response
        .content_length()
        .is_some_and(|length| length > MAX_METADATA_BYTES as u64)
    {
        return Err(format!("The {what} is too large"));
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_METADATA_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read the {what}: {e}"))?;
    if bytes.len() > MAX_METADATA_BYTES {
        return Err(format!("The {what} is too large"));
    }
    Ok(bytes)
}

fn fetch_latest_version(
    client: &reqwest::blocking::Client,
    source: &UpdateSource,
) -> Result<String, String> {
    let bytes = fetch_bytes(client, &source.latest_url(), "update feed")?;
    let latest: LatestJson = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Could not read the update feed: {e}"))?;
    let version = latest.version.trim().trim_start_matches('v').to_string();
    if !version::is_plain_version(&version) {
        return Err(format!(
            "The update feed names an unusable version: {version:?}"
        ));
    }
    Ok(version)
}

/// The manifest of `version`, once its signature, version and date check out.
fn fetch_manifest(
    client: &reqwest::blocking::Client,
    version: &str,
    source: &UpdateSource,
) -> Result<ManifestJson, String> {
    let url = source
        .manifest_url(version)
        .filter(|url| source.is_trusted(url))
        .ok_or_else(|| "Untrusted manifest URL".to_string())?;
    SignedManifest::fetch(client, &url)?.open(version)
}

/// A release manifest and its two signatures, as they came. Nothing in it counts until [`open`]
/// has checked it.
///
/// [`open`]: SignedManifest::open
struct SignedManifest {
    manifest: Vec<u8>,
    ed25519: Vec<u8>,
    slh_dsa: Vec<u8>,
}

/// The names of a release manifest and its signatures, on the feed, on the GitHub Release and in
/// [`server_images_of`]'s copy.
const MANIFEST_FILES: [&str; 3] = [
    "manifest.json",
    "manifest.json.sig",
    "manifest.json.slh-dsa.sig",
];

impl SignedManifest {
    fn fetch(client: &reqwest::blocking::Client, url: &str) -> Result<Self, String> {
        Ok(Self {
            manifest: fetch_bytes(client, url, "release manifest")?,
            ed25519: fetch_bytes(client, &format!("{url}.sig"), "release manifest signature")?,
            slh_dsa: fetch_bytes(
                client,
                &format!("{url}.slh-dsa.sig"),
                "release manifest post-quantum signature",
            )?,
        })
    }

    fn read(dir: &Path) -> Option<Self> {
        let [manifest, ed25519, slh_dsa] = MANIFEST_FILES.map(|name| dir.join(name));
        Some(Self {
            manifest: std::fs::read(manifest).ok()?,
            ed25519: std::fs::read(ed25519).ok()?,
            slh_dsa: std::fs::read(slh_dsa).ok()?,
        })
    }

    fn write(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let contents = [&self.manifest, &self.ed25519, &self.slh_dsa];
        for (name, contents) in MANIFEST_FILES.iter().zip(contents) {
            std::fs::write(dir.join(name), contents)?;
        }
        Ok(())
    }

    /// The manifest of `version`, once its signatures, version and date check out.
    fn open(&self, version: &str) -> Result<ManifestJson, String> {
        // Checked before anything in it is read: the hashes and images it gives come from the same
        // server as the installers (see update_signature).
        crate::update_signature::verify_manifest_signatures(
            &self.manifest,
            &String::from_utf8_lossy(&self.ed25519),
            &String::from_utf8_lossy(&self.slh_dsa),
            &crate::update_signature::trusted_update_keys(),
        )?;
        let manifest: ManifestJson = serde_json::from_slice(&self.manifest)
            .map_err(|e| format!("Could not read the release manifest: {e}"))?;
        let actual = manifest.version.trim_start_matches('v');
        if actual != version {
            return Err(format!(
                "The release manifest is for {actual}, not {version}, so it was refused"
            ));
        }
        check_manifest_date(
            manifest.date.as_deref(),
            option_env!("CI_MEMORY_BUILD_DATE"),
        )?;
        Ok(manifest)
    }
}

/// The version whose server images this build must run exactly as its release signed them, or None
/// for a build that is no release: a local one, which has no stamped version, or a dry run of
/// desktop-release.yml, which stamps `CI_MEMORY_UNRELEASED_BUILD`. Neither has a signed manifest.
pub(crate) fn released_version() -> Option<String> {
    is_release(
        option_env!("CI_MEMORY_BUILD_VERSION"),
        option_env!("CI_MEMORY_UNRELEASED_BUILD"),
    )
    .then(running_version)
}

fn is_release(version_stamp: Option<&str>, unreleased_stamp: Option<&str>) -> bool {
    version_stamp.is_some_and(|version| !version.trim().is_empty())
        && unreleased_stamp.map(str::trim) != Some("true")
}

/// How long one try to get this version's manifest may take. The splash waits for it.
const OWN_MANIFEST_TIMEOUT: Duration = Duration::from_secs(20);

/// The server images `version` runs, each with the digest its release signed.
///
/// The build can't carry them: the images are still building when the apps are built
/// (desktop-release.yml), so they come from the version's signed manifest. `dir` keeps a copy, so a
/// version asks once and later starts need no network. The copy is checked like a download.
pub(crate) fn server_images_of(version: &str, dir: &Path) -> Result<images::ServerImages, String> {
    let mut places = vec![UpdateSource::resolve()];
    // The production release has the same three files on GitHub, for when the feed doesn't answer.
    if is_production_build() {
        places.extend(UpdateSource::github_releases());
    }
    server_images_from(version, dir, &places)
}

fn server_images_from(
    version: &str,
    dir: &Path,
    places: &[UpdateSource],
) -> Result<images::ServerImages, String> {
    let images = |signed: &SignedManifest| {
        let server = signed
            .open(version)?
            .server
            .ok_or_else(|| "The release manifest lists no Memory server images.".to_string())?;
        server.validate()?;
        Ok::<_, String>(server)
    };
    if let Some(server) = SignedManifest::read(dir).and_then(|kept| images(&kept).ok()) {
        return Ok(server);
    }

    let mut failure = "There is nowhere to get the release manifest from".to_string();
    for place in places {
        let fetched = place
            .manifest_url(version)
            .ok_or_else(|| format!("{version:?} is not a release version"))
            .and_then(|url| {
                SignedManifest::fetch(&place.manifest_client(OWN_MANIFEST_TIMEOUT)?, &url)
            })
            .and_then(|signed| images(&signed).map(|server| (signed, server)));
        match fetched {
            Ok((signed, server)) => {
                if let Err(e) = signed.write(dir) {
                    log::warn!(
                        "Could not keep the release manifest in {}: {e}",
                        dir.display()
                    );
                }
                return Ok(server);
            }
            Err(e) => {
                log::warn!("No usable release manifest at {}: {e}", place.base);
                failure = e;
            }
        }
    }
    Err(failure)
}

/// Refuses a signed manifest dated before this build was made. desktop-release.yml stamps
/// `CI_MEMORY_BUILD_DATE` into each build and builds the manifest after every build finished, so
/// a release this build could update to is never dated earlier. An older one is a replayed release.
/// A build without the stamp (a local one) skips the check; one with it refuses an undated manifest.
pub(crate) fn check_manifest_date(
    manifest_date: Option<&str>,
    build_date: Option<&str>,
) -> Result<(), String> {
    let Some(build_date) = build_date.map(str::trim).filter(|date| !date.is_empty()) else {
        return Ok(());
    };
    let Ok(build_date) = chrono::DateTime::parse_from_rfc3339(build_date) else {
        return Ok(());
    };
    let manifest_date = manifest_date
        .and_then(|date| chrono::DateTime::parse_from_rfc3339(date.trim()).ok())
        .ok_or_else(|| {
            "The release manifest has no valid date, so the update was refused".to_string()
        })?;
    if manifest_date < build_date {
        return Err(format!(
            "The release manifest is dated {manifest_date}, before this build ({build_date}), so the update was refused"
        ));
    }
    Ok(())
}

/// One installer entry, when it is complete and on the feed.
fn parse_installer(
    value: &serde_json::Value,
    format: &'static str,
    source: &UpdateSource,
) -> Option<Installer> {
    let url = value.get("url")?.as_str()?.to_string();
    if !source.is_trusted(&url) {
        return None;
    }
    let size = value.get("size")?.as_u64()?;
    let sha256 = install::normalize_sha256(value.get("sha256")?.as_str()?);
    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(Installer {
        url,
        size,
        sha256,
        format,
    })
}

/// This computer's installer in `manifest`: only the format it was installed from. Another format
/// installs a second copy beside this one, or not at all.
fn installer_for_host(
    manifest: &ManifestJson,
    source: &UpdateSource,
    host: Option<Host>,
) -> Option<Installer> {
    let host = host?;
    let entry = manifest
        .platforms
        .get(&host.platform_key())?
        .get(host.format)?;
    parse_installer(entry, host.format, source)
}

/// Asks the feed whether a version newer than `current` exists and if so reads its signed manifest.
pub(crate) fn check_for_update(current: &str) -> Result<UpdateCheck, String> {
    check_for_update_with(current, &UpdateSource::resolve(), current_host())
}

fn check_for_update_with(
    current: &str,
    source: &UpdateSource,
    host: Option<Host>,
) -> Result<UpdateCheck, String> {
    let client = source.http_client(Duration::from_secs(30))?;
    let latest_version = fetch_latest_version(&client, source)?;
    if !version::is_newer(&latest_version, current) {
        return Ok(UpdateCheck {
            latest_version,
            update_available: false,
            installer: None,
            server: None,
        });
    }
    let manifest = fetch_manifest(&client, &latest_version, source)?;
    let server = manifest
        .server
        .clone()
        .ok_or_else(|| "The release manifest lists no Memory server images.".to_string())?;
    server.validate()?;
    Ok(UpdateCheck {
        installer: installer_for_host(&manifest, source, host),
        latest_version,
        update_available: true,
        server: Some(server),
    })
}

// ── Running an update ────────────────────────────────────────────────────────

/// What an update is doing, for the page and the tray.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdatePhase {
    /// Checking the release again before anything is downloaded.
    Preparing,
    /// Pulling the new version's server images.
    Images,
    /// Downloading the installer.
    Download,
    /// Checking the installer against the signed manifest.
    Verify,
    /// Installing (Linux asks for the password here).
    Install,
    /// Installed: the app is about to close and open the new version.
    Restart,
}

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// One update at a time (a double click, the tray and the page together).
pub(crate) struct UpdateGuard;

impl UpdateGuard {
    pub(crate) fn acquire() -> Result<Self, String> {
        UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| Self)
            .map_err(|_| "An update is already running.".to_string())
    }
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn update_in_progress() -> bool {
    UPDATE_IN_PROGRESS.load(Ordering::SeqCst)
}

/// Where an update reports its progress: the phase and bytes done of the total when it is known
/// (server images and installer together).
pub(crate) type Report<'a> = &'a (dyn Fn(UpdatePhase, u64, Option<u64>) + Sync);

/// The update as it runs for real.
struct LiveUpdate<'a> {
    source: &'a UpdateSource,
    installer: &'a Installer,
    server: &'a images::ServerImages,
    platform: String,
    /// The image tag this version runs on: `images::check_room` may remove older ones.
    image_tag: &'a str,
    staged: PathBuf,
    report: Report<'a>,
    log: &'a dyn Fn(&str),
    /// What the images had left to download when the pulls started: the images Docker didn't
    /// have yet, as Settings showed it. None until then, or when the manifest doesn't say.
    images_total: Option<u64>,
}

impl LiveUpdate<'_> {
    fn total(&self) -> Option<u64> {
        self.images_total.map(|images| images + self.installer.size)
    }
}

impl install::UpdateSteps for LiveUpdate<'_> {
    fn pull_images(&mut self) -> Result<(), String> {
        if !crate::stack_manager::is_docker_available() {
            return Err("Docker isn't running, so the new Memory parts can't be downloaded. Start Docker and try again.".to_string());
        }
        images::check_room(
            self.server,
            &self.platform,
            self.image_tag,
            &mut images::DockerCli,
            self.log,
        )?;
        let report = self.report;
        let installer_size = self.installer.size;
        // No total until the pulls know which images are here already.
        report(UpdatePhase::Images, 0, None);
        let mut images_total = None;
        let pulled = images::pull_images(
            self.server,
            &self.platform,
            &mut images::DockerCli,
            &mut |progress| {
                images_total = progress.total_bytes;
                report(
                    UpdatePhase::Images,
                    progress.done_bytes,
                    progress.total_bytes.map(|images| images + installer_size),
                );
            },
        );
        self.images_total = images_total;
        pulled
    }

    fn download_and_verify(&mut self) -> Result<(), String> {
        let images_done = self.images_total.unwrap_or(0);
        let total = self.total();
        let report = self.report;
        report(UpdatePhase::Download, images_done, total);
        install::download_file(
            &self.installer.url,
            &self.staged,
            self.source,
            self.installer.size,
            &mut |written| report(UpdatePhase::Download, images_done + written, total),
        )?;
        report(UpdatePhase::Verify, total.unwrap_or(0), total);
        install::verify_downloaded_artifact(
            &self.staged,
            self.installer.size,
            &self.installer.sha256,
        )
    }

    fn install(&mut self) -> Result<(), String> {
        let total = self.total();
        (self.report)(UpdatePhase::Install, total.unwrap_or(0), total);
        install::install_artifact(&self.staged)
    }

    fn relaunch(&mut self) -> Result<(), String> {
        let total = self.total();
        (self.report)(UpdatePhase::Restart, total.unwrap_or(0), total);
        install::relaunch_new_version()
    }

    fn log(&mut self, message: &str) {
        (self.log)(message);
    }
}

/// Pulls the images, downloads, checks and installs `update`'s installer and starts the new
/// version (on Windows the helper starts it). On Ok the caller exits this app. On Err nothing is
/// installed, unless the error says so and this version keeps running. `image_tag` is the server
/// this version runs.
pub(crate) fn perform_update(
    update: &UpdateCheck,
    image_tag: &str,
    report: Report<'_>,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    let installer = update.installer.as_ref().ok_or_else(|| {
        format!(
            "This release has no installer this app can use on this computer. Download {} by hand.",
            update.latest_version
        )
    })?;
    let server = update
        .server
        .as_ref()
        .ok_or_else(|| "The release manifest lists no Memory server images.".to_string())?;
    let source = UpdateSource::resolve();
    if !source.is_trusted(&installer.url) {
        return Err("Untrusted download URL".to_string());
    }

    // Private and unpredictable (0700): a fixed path in the shared temp folder would let another
    // local user put their own file there between the checksum and the (password-elevated) install.
    let staging = tempfile::Builder::new()
        .prefix("companion-memory-update-")
        .tempdir()
        .map_err(|e| format!("Could not make a folder for the download: {e}"))?;
    let outcome = install::InstallOutcome::on_this_platform();
    let mut steps = LiveUpdate {
        source: &source,
        installer,
        server,
        platform: images::daemon_platform(),
        image_tag,
        staged: staging
            .path()
            .join(install::staged_installer_name(&installer.url)),
        report,
        log,
        images_total: None,
    };
    install::run_update(&mut steps, outcome)?;
    if outcome == install::InstallOutcome::DetachedInstallerWillRelaunch {
        // The helper needs the installer after this process exits and deletes it itself.
        let _ = staging.keep();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn cdn_url(path: &str) -> String {
        format!("{PRODUCTION_UPDATE_BASE}/{}", path.trim_start_matches('/'))
    }

    fn production() -> UpdateSource {
        UpdateSource::from_base(PRODUCTION_UPDATE_BASE).expect("production feed")
    }

    #[test]
    fn the_feed_is_the_memory_folder_on_the_download_hosts() {
        assert_eq!(PRODUCTION_UPDATE_BASE, "https://dl.ci.computer/memory");
        assert_eq!(DEV_UPDATE_BASE, "https://dl-dev.ci.computer/memory");
        let source = production();
        assert_eq!(
            source.latest_url(),
            "https://dl.ci.computer/memory/latest.json"
        );
        assert_eq!(
            source.manifest_url("2026.11.26.1").as_deref(),
            Some("https://dl.ci.computer/memory/v2026.11.26.1/manifest.json")
        );
        assert_eq!(source.manifest_url("../../latest"), None);
        // A local build (no CI_MEMORY_ENVIRONMENT) reads the dev feed.
        if option_env!("CI_MEMORY_ENVIRONMENT").is_none() {
            assert!(!is_production_build());
            assert_eq!(UpdateSource::compiled_in().base, DEV_UPDATE_BASE);
        }
    }

    #[test]
    fn trusts_only_the_memory_folder_on_its_host_over_https() {
        let source = production();
        assert!(source.is_trusted(&cdn_url(
            "v2026.11.26/linux/deb/x64/Companion.Memory_2026.11.26_amd64.deb"
        )));
        assert!(source.is_trusted(
            &cdn_url("v2026.11.26/linux/deb/x64/x.deb").replace("https://", "HTTPS://")
        ));
        assert!(source.is_trusted("https://dl.ci.computer:443/memory/v1/x.deb"));
        for untrusted in [
            // The Hub's files share the bucket.
            "https://dl.ci.computer/v0.3.16/linux/deb/x64/hub.deb",
            "https://dl.ci.computer/latest.json",
            "https://dl.ci.computer/memoryx/v1/x.deb",
            "https://dl.ci.computer/Memory/v1/x.deb",
            "https://dl.ci.computer/memory",
            "http://dl.ci.computer/memory/v1/x.deb",
            "https://dl.ci.computer:8443/memory/v1/x.deb",
            "https://dl-dev.ci.computer/memory/v1/x.deb",
            "https://example.com/memory/v1/x.deb",
            "https://dl.ci.computer.evil.com/memory/v1/x.deb",
            "https://evil.com/?https://dl.ci.computer/memory/v1/x.deb",
            "https://user@dl.ci.computer/memory/v1/x.deb",
            "https://evil.com@dl.ci.computer/memory/v1/x.deb",
            "ftp://dl.ci.computer/memory/v1/x.deb",
            "not a url",
        ] {
            assert!(!source.is_trusted(untrusted), "{untrusted}");
        }
    }

    #[test]
    fn refuses_a_path_that_climbs_out_of_the_memory_folder() {
        let source = production();
        for climbing in [
            "https://dl.ci.computer/memory/../latest.json",
            "https://dl.ci.computer/memory/v1/../../v0.3.16/hub.deb",
            "https://dl.ci.computer/memory/%2e%2e/latest.json",
            "https://dl.ci.computer/memory/%2E%2E/latest.json",
            "https://dl.ci.computer/memory/%252e%252e/latest.json",
            "https://dl.ci.computer/memory/v1/..%2f..%2flatest.json",
            "https://dl.ci.computer/memory/..\\latest.json",
            "https://dl.ci.computer/memory/v1/..%5c..%5clatest.json",
            "https://dl.ci.computer/memory/v1/%zz.deb",
        ] {
            assert!(!source.is_trusted(climbing), "{climbing}");
        }
    }

    #[test]
    fn a_local_feed_is_trusted_only_at_its_own_origin_and_folder() {
        let source =
            UpdateSource::from_base("http://127.0.0.1:8765/memory/").expect("http override");
        assert_eq!(
            source.latest_url(),
            "http://127.0.0.1:8765/memory/latest.json"
        );
        assert!(source.is_trusted("http://127.0.0.1:8765/memory/v1/file.bin"));
        assert!(!source.is_trusted("http://127.0.0.1:8765/v1/file.bin"));
        assert!(!source.is_trusted("http://127.0.0.1:9999/memory/v1/file.bin"));
        assert!(!source.is_trusted("http://127.0.0.10:8765/memory/v1/file.bin"));
        assert!(!source.is_trusted("https://127.0.0.1:8765/memory/v1/file.bin"));
        assert!(UpdateSource::from_base("ftp://example.com/memory").is_none());
        assert!(UpdateSource::from_base("not a url").is_none());
        assert!(UpdateSource::from_base("https://user:pw@dl.ci.computer/memory").is_none());
    }

    #[test]
    fn the_version_is_the_stamped_release_version() {
        // Unstamped, as a local build is: the Cargo version.
        if option_env!("CI_MEMORY_BUILD_VERSION").is_none() {
            assert_eq!(running_version(), env!("CARGO_PKG_VERSION"));
        }
        assert!(!running_version().starts_with('v'));
    }

    #[test]
    fn the_release_page_names_the_desktop_tag() {
        assert_eq!(
            release_page("2026.11.26"),
            "https://github.com/companionintelligence/Companion-Memory/releases/tag/desktop-v2026.11.26"
        );
        assert_eq!(
            release_page("v2026.11.26.1"),
            "https://github.com/companionintelligence/Companion-Memory/releases/tag/desktop-v2026.11.26.1"
        );
        assert_eq!(release_page(""), RELEASES_PAGE);
        assert_eq!(release_page("2026.11.26/../x"), RELEASES_PAGE);
    }

    #[test]
    fn a_manifest_dated_before_this_build_is_refused() {
        let built = Some("2026-11-26T10:00:00Z");
        assert!(check_manifest_date(Some("2026-11-26T10:30:00Z"), built).is_ok());
        assert!(check_manifest_date(Some("2026-11-26T10:00:00Z"), built).is_ok());
        assert!(check_manifest_date(Some("2026-11-25T23:59:59Z"), built).is_err());
        assert!(check_manifest_date(None, built).is_err());
        assert!(check_manifest_date(Some("yesterday"), built).is_err());
        // A local build carries no date, so it has nothing to compare with.
        assert!(check_manifest_date(None, None).is_ok());
        assert!(check_manifest_date(Some("2001-01-01T00:00:00Z"), Some("")).is_ok());
    }

    #[test]
    fn platform_keys_match_the_release_manifest() {
        let key = |os, arch| {
            Host {
                os,
                arch,
                format: "dmg",
            }
            .platform_key()
        };
        assert_eq!(key(HostOs::Macos, "aarch64"), "darwin-aarch64");
        assert_eq!(key(HostOs::Macos, "x86_64"), "darwin-x86_64");
        assert_eq!(key(HostOs::Windows, "x86_64"), "windows-x86_64");
        assert_eq!(key(HostOs::Linux, "x86_64"), "linux-x86_64");
    }

    #[test]
    fn windows_updates_with_the_installer_it_was_installed_with() {
        let program_dirs = [
            PathBuf::from(r"C:\Program Files"),
            PathBuf::from(r"C:\Program Files (x86)"),
        ];
        assert_eq!(
            windows_package_format(
                Path::new(r"C:\Program Files\Companion Memory\ci-server-desktop.exe"),
                &program_dirs
            ),
            "msi"
        );
        assert_eq!(
            windows_package_format(
                Path::new(r"c:\program files\Companion Memory\ci-server-desktop.exe"),
                &program_dirs
            ),
            "msi"
        );
        assert_eq!(
            windows_package_format(
                Path::new(r"C:\Users\a\AppData\Local\Companion Memory\ci-server-desktop.exe"),
                &program_dirs
            ),
            "exe"
        );
        // A folder whose name only starts the same way.
        assert_eq!(
            windows_package_format(
                Path::new(r"C:\Program Files Extra\Companion Memory\ci-server-desktop.exe"),
                &program_dirs[..1]
            ),
            "exe"
        );
        assert_eq!(
            windows_package_format(Path::new(r"C:\x.exe"), &[PathBuf::new()]),
            "exe"
        );
    }

    #[test]
    fn linux_updates_with_the_package_that_installed_it() {
        let exe = Path::new("/usr/bin/ci-server-desktop");
        let tools =
            |installed: &'static [&'static str]| move |name: &str| installed.contains(&name);
        let owned_by = |format: &'static str| move |asked: &str, _: &Path| asked == format;

        // An .rpm installed on Ubuntu by hand (with alien) still updates as an .rpm.
        assert_eq!(
            linux_package_format(
                Some(exe),
                false,
                "ID=ubuntu\n",
                tools(&["dpkg-query", "rpm"]),
                owned_by("rpm")
            ),
            "rpm"
        );
        assert_eq!(
            linux_package_format(
                Some(exe),
                false,
                "ID=fedora\n",
                tools(&["dpkg-query", "rpm"]),
                owned_by("deb")
            ),
            "deb"
        );
        // No package owns it: os-release decides.
        assert_eq!(
            linux_package_format(
                Some(exe),
                false,
                "ID=fedora\n",
                tools(&["rpm"]),
                |_: &str, _: &Path| false
            ),
            "rpm"
        );
        // Running from an AppImage: no update in place.
        assert_eq!(
            linux_package_format(
                Some(exe),
                true,
                "ID=ubuntu\n",
                tools(&["dpkg-query"]),
                owned_by("deb")
            ),
            "appimage"
        );
    }

    #[test]
    fn linux_package_preference_reads_os_release_and_the_package_tools() {
        let tools =
            |installed: &'static [&'static str]| move |name: &str| installed.contains(&name);
        for (os_release, expected) in [
            ("ID=ubuntu\nID_LIKE=debian\n", "deb"),
            (
                "NAME=\"Linux Mint\"\nID=linuxmint\nID_LIKE=\"ubuntu debian\"\n",
                "deb",
            ),
            ("ID=\"rhel\"\nID_LIKE=\"fedora\"\n", "rpm"),
            ("ID=\"rocky\"\nID_LIKE=\"rhel centos fedora\"\n", "rpm"),
            ("ID=manjaro\nID_LIKE=arch\n", "appimage"),
            ("", "appimage"),
        ] {
            assert_eq!(
                linux_package_preference_from_os_release(os_release),
                expected,
                "{os_release}"
            );
        }
        assert_eq!(
            linux_package_preference_from("ID=deepin\n", tools(&["dpkg", "apt-get"])),
            "deb"
        );
        assert_eq!(
            linux_package_preference_from("", tools(&["rpm", "dnf"])),
            "rpm"
        );
        assert_eq!(
            linux_package_preference_from("ID=arch\n", tools(&["dpkg", "rpm"])),
            "appimage"
        );
    }

    #[test]
    fn only_complete_installers_on_the_feed_are_offered() {
        let source = production();
        let sha = "a".repeat(64);
        let entry = |url: &str| serde_json::json!({ "url": url, "size": 4, "sha256": sha });
        let manifest: ManifestJson = serde_json::from_value(serde_json::json!({
            "version": "2026.11.26",
            "platforms": {
                "linux-x86_64": {
                    "deb": entry(&cdn_url("v2026.11.26/linux/deb/x64/m.deb")),
                    "rpm": { "url": cdn_url("v2026.11.26/linux/rpm/x64/m.rpm"), "size": 4 },
                },
                "windows-x86_64": {
                    "exe": entry("https://dl.ci.computer/v2026.11.26/windows/x64/m.exe"),
                    "msi": entry(&cdn_url("v2026.11.26/windows/x64/m.msi")),
                },
                "darwin-aarch64": { "dmg": entry(&cdn_url("v2026.11.26/macos/universal/m.dmg")) },
            }
        }))
        .expect("manifest");
        let host = |os, format| {
            Some(Host {
                os,
                arch: if os == HostOs::Macos {
                    "aarch64"
                } else {
                    "x86_64"
                },
                format,
            })
        };

        let deb = installer_for_host(&manifest, &source, host(HostOs::Linux, "deb")).expect("deb");
        assert_eq!(
            (deb.size, deb.sha256.as_str(), deb.format),
            (4, sha.as_str(), "deb")
        );
        // No SHA-256: not offered.
        assert!(installer_for_host(&manifest, &source, host(HostOs::Linux, "rpm")).is_none());
        // Off the Memory folder: not offered and the MSI is not offered in its place.
        assert!(installer_for_host(&manifest, &source, host(HostOs::Windows, "exe")).is_none());
        assert!(installer_for_host(&manifest, &source, host(HostOs::Windows, "msi")).is_some());
        assert!(installer_for_host(&manifest, &source, host(HostOs::Macos, "dmg")).is_some());
        assert!(installer_for_host(&manifest, &source, host(HostOs::Linux, "appimage")).is_none());
        assert!(installer_for_host(&manifest, &source, None).is_none());
    }

    /// A manifest as scripts/release/build-desktop-manifest.mjs writes it (trimmed to one image and
    /// two layers), so the two sides can't drift apart on a field name.
    #[test]
    fn reads_the_manifest_the_release_script_writes() {
        let json = r#"{
  "version": "2026.11.26",
  "date": "2026-11-30T10:58:44Z",
  "platforms": {
    "linux-x86_64": {
      "deb": {
        "url": "https://dl-dev.ci.computer/memory/v2026.11.26/linux/deb/x64/Companion.Memory_2026.11.26_amd64.deb",
        "size": 10,
        "sha256": "4974d24f0f5ee81bcee0a1389bf0a030da58e79d8bdef6ce24ab1d1d0f556cb7"
      }
    }
  },
  "server": {
    "imageTag": "2026.11.26",
    "images": [
      {
        "ref": "ghcr.io/companionintelligence/companion/database:2026.11.26@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662",
        "platforms": {
          "linux/amd64": {
            "size": 28249148,
            "layers": [
              { "digest": "sha256:dd051e1b8c92ff101fa3071ab97ea4924885942f15644e01c3dc095764e863e3", "size": 28247982 },
              { "digest": "sha256:02c52c643efd7596d8075ad10ba6917dcf9299b4f661c5c3652da2dce13565ed", "size": 1166 }
            ]
          }
        }
      }
    ]
  }
}"#;
        let manifest: ManifestJson = serde_json::from_str(json).expect("manifest");
        assert_eq!(manifest.version, "2026.11.26");
        let source = UpdateSource::from_base(DEV_UPDATE_BASE).expect("dev feed");
        let deb = installer_for_host(
            &manifest,
            &source,
            Some(Host {
                os: HostOs::Linux,
                arch: "x86_64",
                format: "deb",
            }),
        )
        .expect("deb");
        assert_eq!(deb.size, 10);
        let server = manifest.server.expect("server images");
        server.validate().expect("valid images");
        assert_eq!(server.image_tag, "2026.11.26");
        assert_eq!(server.download_size("linux/amd64"), Some(28_249_148));
        assert!(
            check_manifest_date(manifest.date.as_deref(), Some("2026-11-30T10:00:00Z")).is_ok()
        );
    }

    #[test]
    fn only_one_update_runs_at_a_time() {
        let first = UpdateGuard::acquire().expect("first");
        assert!(update_in_progress());
        assert!(UpdateGuard::acquire().is_err());
        drop(first);
        assert!(UpdateGuard::acquire().is_ok());
    }

    // ── A local feed, end to end ─────────────────────────────────────────────

    fn sha256(bytes: &[u8]) -> String {
        crate::update_signature::hex(&Sha256::digest(bytes))
    }

    /// Serves the files `files` makes from the feed base (path to body) over HTTP on a local port,
    /// and returns that base.
    fn serve(files: impl FnOnce(&str) -> HashMap<String, Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let base = format!(
            "http://127.0.0.1:{}/memory",
            listener.local_addr().expect("addr").port()
        );
        let files = files(&base);
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                let (status, body) = match files.get(&path) {
                    Some(body) => ("200 OK", body.clone()),
                    None => ("404 Not Found", b"not found".to_vec()),
                };
                let header = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        base
    }

    /// Makes a signature file from the manifest's bytes.
    type Signer = Box<dyn Fn(&[u8]) -> String>;

    struct Release {
        version: &'static str,
        installer: Vec<u8>,
        server: bool,
        /// Makes `manifest.json.sig`; `None` serves none.
        sign: Option<Signer>,
        /// Makes `manifest.json.slh-dsa.sig`; `None` serves none.
        sign_slh_dsa: Option<Signer>,
        date: Option<&'static str>,
    }

    impl Release {
        fn new(version: &'static str) -> Self {
            Self {
                version,
                installer: b"fake-installer-bytes".to_vec(),
                server: true,
                sign: Some(Box::new(crate::update_signature::test_key::sign)),
                sign_slh_dsa: Some(Box::new(crate::update_signature::test_key::sign_slh_dsa)),
                date: Some("2026-11-26T12:00:00Z"),
            }
        }

        fn image_ref(&self) -> String {
            format!(
                "ghcr.io/companionintelligence/companion/api:{}@sha256:{}",
                self.version,
                "a".repeat(64)
            )
        }

        /// Serves the release with every installer format pointing at the same bytes.
        fn serve(&self) -> String {
            serve(|base| {
                let url = format!("{base}/v{}/installer.bin", self.version);
                let entry = serde_json::json!({
                    "url": url,
                    "size": self.installer.len(),
                    "sha256": sha256(&self.installer),
                });
                let formats: serde_json::Map<String, serde_json::Value> =
                    ["dmg", "exe", "msi", "deb", "rpm"]
                        .iter()
                        .map(|f| (f.to_string(), entry.clone()))
                        .collect();
                let mut manifest = serde_json::json!({
                    "version": self.version,
                    "platforms": { linux_deb().expect("host").platform_key(): formats },
                });
                if let Some(date) = self.date {
                    manifest["date"] = serde_json::json!(date);
                }
                if self.server {
                    manifest["server"] = serde_json::json!({
                        "imageTag": self.version,
                        "images": [{
                            "ref": self.image_ref(),
                            "platforms": { "linux/amd64": { "size": 100 } },
                        }],
                    });
                }
                let manifest = manifest.to_string().into_bytes();
                let mut files = HashMap::from([
                    (
                        "/memory/latest.json".to_string(),
                        format!("{{\"version\":\"{}\"}}", self.version).into_bytes(),
                    ),
                    (
                        format!("/memory/v{}/manifest.json", self.version),
                        manifest.clone(),
                    ),
                    (
                        format!("/memory/v{}/installer.bin", self.version),
                        self.installer.clone(),
                    ),
                ]);
                if let Some(sign) = &self.sign {
                    files.insert(
                        format!("/memory/v{}/manifest.json.sig", self.version),
                        sign(&manifest).into_bytes(),
                    );
                }
                if let Some(sign) = &self.sign_slh_dsa {
                    files.insert(
                        format!("/memory/v{}/manifest.json.slh-dsa.sig", self.version),
                        sign(&manifest).into_bytes(),
                    );
                }
                files
            })
        }
    }

    fn linux_deb() -> Option<Host> {
        Some(Host {
            os: HostOs::Linux,
            arch: host_arch(),
            format: "deb",
        })
    }

    #[test]
    fn end_to_end_check_download_and_verify_against_a_local_feed() {
        let release = Release::new("2026.11.26.1");
        let source = UpdateSource::from_base(&release.serve()).expect("source");

        let check = check_for_update_with("2026.11.26", &source, linux_deb()).expect("check");
        assert!(check.update_available);
        assert_eq!(check.latest_version, "2026.11.26.1");
        let installer = check.installer.clone().expect("installer");
        assert_eq!(installer.size, release.installer.len() as u64);
        assert_eq!(check.server.as_ref().map(|s| s.images.len()), Some(1));

        let staging = tempfile::tempdir().expect("staging");
        let dest = staging
            .path()
            .join(install::staged_installer_name(&installer.url));
        let mut seen = Vec::new();
        install::download_file(&installer.url, &dest, &source, installer.size, &mut |n| {
            seen.push(n)
        })
        .expect("download");
        assert_eq!(seen.last(), Some(&(release.installer.len() as u64)));
        install::verify_downloaded_artifact(&dest, installer.size, &installer.sha256)
            .expect("verify");

        // A body longer than the signed manifest says stops the download instead of filling the disk.
        let error = install::download_file(
            &installer.url,
            &dest,
            &source,
            installer.size - 1,
            &mut |_| {},
        )
        .unwrap_err();
        assert!(error.contains("larger than the release says"), "{error}");

        std::fs::write(&dest, b"tampered-bytes-here!").expect("tamper");
        assert!(
            install::verify_downloaded_artifact(&dest, installer.size, &installer.sha256).is_err()
        );

        // Nothing newer: no manifest read, no installer.
        let current = check_for_update_with("2026.11.26.1", &source, linux_deb()).expect("current");
        assert!(!current.update_available);
        assert!(current.installer.is_none() && current.server.is_none());
        // Ahead of the feed: never a downgrade.
        let ahead = check_for_update_with("2026.12.3", &source, linux_deb()).expect("ahead");
        assert!(!ahead.update_available);
    }

    /// Whoever can write to the download server can change the manifest, but not sign it.
    #[test]
    fn an_update_is_refused_when_the_manifest_is_unsigned_or_signed_by_another_key() {
        use crate::update_signature::test_key;
        // A real SLH-DSA signature by the test key, over another manifest. Signing one takes seconds
        // in a test build, so the cases that are not about it carry this one.
        let slh_dsa_elsewhere = || -> Option<Signer> {
            Some(Box::new(|_: &[u8]| {
                include_str!("../../testdata/update-manifest-vector.slh-dsa.sig").to_string()
            }))
        };
        let other_key = |manifest: &[u8]| {
            use ring::signature::Ed25519KeyPair;
            let pair = Ed25519KeyPair::from_seed_unchecked(&[9u8; 32]).expect("seed");
            let mut message = crate::update_signature::SIGNED_MESSAGE_PREFIX.to_vec();
            message.extend_from_slice(manifest);
            crate::update_signature::hex(pair.sign(&message).as_ref())
        };
        let other_manifest =
            |_: &[u8]| test_key::sign(br#"{"version":"2026.11.27","platforms":{}}"#);
        let valid = || -> Option<Signer> { Some(Box::new(test_key::sign)) };
        let cases: Vec<(&str, Option<Signer>, Option<Signer>)> = vec![
            ("no signature", None, None),
            (
                "another key",
                Some(Box::new(other_key)),
                slh_dsa_elsewhere(),
            ),
            (
                "another manifest",
                Some(Box::new(other_manifest)),
                slh_dsa_elsewhere(),
            ),
            // Stripping the post-quantum signature, or replacing it, must not leave Ed25519 enough.
            ("Ed25519 alone", valid(), None),
            (
                "post-quantum signature over another manifest",
                valid(),
                slh_dsa_elsewhere(),
            ),
            (
                "post-quantum alone",
                None,
                Some(Box::new(test_key::sign_slh_dsa)),
            ),
        ];
        for (case, sign, sign_slh_dsa) in cases {
            let mut release = Release::new("2026.11.27");
            release.sign = sign;
            release.sign_slh_dsa = sign_slh_dsa;
            let source = UpdateSource::from_base(&release.serve()).expect("source");
            let result = check_for_update_with("2026.11.26", &source, linux_deb());
            assert!(result.is_err(), "{case}: {result:?}");
        }
    }

    #[test]
    fn an_update_whose_manifest_names_no_server_images_is_refused() {
        let mut release = Release::new("2026.11.27");
        release.server = false;
        let source = UpdateSource::from_base(&release.serve()).expect("source");
        let error = check_for_update_with("2026.11.26", &source, linux_deb()).unwrap_err();
        assert!(error.contains("no Memory server images"), "{error}");
    }

    /// A start of an installed version: the images it runs come from its own signed manifest, once.
    #[test]
    fn a_versions_server_images_come_from_its_signed_manifest_and_are_kept() {
        let release = Release::new("2026.11.26.1");
        let feed = UpdateSource::from_base(&release.serve()).expect("source");
        let nowhere = UpdateSource::from_base("http://127.0.0.1:9/memory").expect("source");
        let home = tempfile::tempdir().expect("dir");
        let dir = home.path().join("release-manifest");

        let error =
            server_images_from("2026.11.26.1", &dir, std::slice::from_ref(&nowhere)).unwrap_err();
        assert!(error.contains("Could not fetch"), "{error}");
        assert!(!dir.exists());

        // The first place doesn't answer, the second does.
        let server = server_images_from("2026.11.26.1", &dir, &[nowhere.clone(), feed.clone()])
            .expect("images");
        assert_eq!(server.images[0].reference, release.image_ref());

        // From the copy, with nothing to ask.
        let kept = server_images_from("2026.11.26.1", &dir, std::slice::from_ref(&nowhere))
            .expect("kept images");
        assert_eq!(kept, server);

        // A copy for another version is no use to this one, and neither is another version's feed.
        assert!(server_images_from("2026.11.27", &dir, &[nowhere.clone(), feed.clone()]).is_err());

        // A changed copy no longer matches its signatures, so it is fetched again.
        let manifest = dir.join("manifest.json");
        let changed = std::fs::read_to_string(&manifest)
            .expect("read")
            .replace(&"a".repeat(64), &"b".repeat(64));
        std::fs::write(&manifest, changed).expect("write");
        assert!(server_images_from("2026.11.26.1", &dir, std::slice::from_ref(&nowhere)).is_err());
        let again = server_images_from("2026.11.26.1", &dir, &[feed]).expect("fetched again");
        assert_eq!(again, server);
    }

    #[test]
    fn a_production_manifest_is_on_the_github_release_too() {
        let github = UpdateSource::github_releases().expect("source");
        assert_eq!(
            github.manifest_url("2026.11.26.1").as_deref(),
            Some("https://github.com/companionintelligence/Companion-Memory/releases/download/desktop-v2026.11.26.1/manifest.json")
        );
        assert_eq!(github.manifest_url("../2026.11.26"), None);
    }

    #[test]
    fn only_a_stamped_build_that_was_no_dry_run_is_a_release() {
        assert!(is_release(Some("2026.11.26.1"), None));
        // What desktop-release.yml stamps into a release and into a dry run.
        assert!(is_release(Some("2026.11.26.1"), Some("")));
        assert!(!is_release(Some("2026.11.26.1"), Some("true")));
        // A local build.
        assert!(!is_release(None, None));
        assert!(!is_release(Some(""), None));
    }

    /// Serves `/memory/v1/inside.bin` as a redirect within the Memory folder, `/memory/v1/outside.bin`
    /// as one out of it, and the two targets.
    fn serve_redirects() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let origin = format!(
            "http://127.0.0.1:{}",
            listener.local_addr().expect("addr").port()
        );
        let to = origin.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                let response = match path.as_str() {
                    "/memory/v1/inside.bin" => format!(
                        "HTTP/1.1 302 Found\r\nLocation: {to}/memory/v1/target.bin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    "/memory/v1/outside.bin" => format!(
                        "HTTP/1.1 302 Found\r\nLocation: {to}/v0.3.16/hub.deb\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    "/memory/v1/target.bin" | "/v0.3.16/hub.deb" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody".to_string()
                    }
                    _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string(),
                };
                let _ = stream.write_all(response.as_bytes());
            }
        });
        format!("{origin}/memory")
    }

    #[test]
    fn a_redirect_is_followed_only_within_the_memory_folder() {
        let base = serve_redirects();
        let source = UpdateSource::from_base(&base).expect("source");
        let staging = tempfile::tempdir().expect("staging");
        let dest = staging.path().join("download.bin");

        install::download_file(
            &format!("{base}/v1/inside.bin"),
            &dest,
            &source,
            4,
            &mut |_| {},
        )
        .expect("a redirect inside the folder is followed");
        assert_eq!(std::fs::read(&dest).expect("read"), b"body");

        let error = install::download_file(
            &format!("{base}/v1/outside.bin"),
            &dest,
            &source,
            4,
            &mut |_| {},
        )
        .unwrap_err();
        assert!(error.contains("302"), "{error}");
    }

    #[test]
    fn a_feed_naming_a_version_it_has_no_manifest_for_fails_the_check() {
        let base = serve(|_| {
            HashMap::from([(
                "/memory/latest.json".to_string(),
                br#"{"version":"2026.11.27"}"#.to_vec(),
            )])
        });
        let source = UpdateSource::from_base(&base).expect("source");
        assert!(check_for_update_with("2026.11.26", &source, linux_deb()).is_err());

        let traversal = serve(|_| {
            HashMap::from([(
                "/memory/latest.json".to_string(),
                br#"{"version":"../../v0.3.16"}"#.to_vec(),
            )])
        });
        let source = UpdateSource::from_base(&traversal).expect("source");
        let error = check_for_update_with("2026.11.26", &source, linux_deb()).unwrap_err();
        assert!(error.contains("unusable version"), "{error}");
    }
}
