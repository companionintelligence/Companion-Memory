//! The exact server images this version of the app runs.
//!
//! The compose files name each image by tag, `…/companion/api:2026.11.26`, and whoever can push to
//! the registry can point a tag at something else later. A released app therefore starts the stack
//! with one more compose file, written here, that adds to every service's image the digest its
//! release signed: `…/api:2026.11.26@sha256:…`. Docker then runs that image or none.
//!
//! The digests come from the release's own signed manifest (`updater::server_images_of`), the one
//! the updater already trusts for installers and for the images it pulls ahead of an update. So a
//! first install, a start and an update all run the same images. A build that is no release has no
//! manifest and keeps the plain tags (`updater::released_version`).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::Deserialize;

use crate::updater::images::ServerImages;

/// The compose file with the digests, beside the others and passed after them. JSON is YAML, which
/// is all compose needs.
pub(crate) const PINS_FILE: &str = "docker-compose.image-pins.json";

#[derive(Deserialize)]
struct ComposeConfig {
    services: BTreeMap<String, ComposeService>,
}

#[derive(Deserialize)]
struct ComposeService {
    image: Option<String>,
}

/// The pins file's contents for the services in `compose_config`, what `docker compose config
/// --format json` prints for the other compose files. Every service gets its digest or this fails:
/// one image left on its tag would be one that could be swapped.
pub(crate) fn overlay(compose_config: &[u8], server: &ServerImages) -> Result<String, String> {
    let config: ComposeConfig = serde_json::from_slice(compose_config)
        .map_err(|e| format!("could not read the compose files' services: {e}"))?;
    if config.services.is_empty() {
        return Err("the compose files name no service".to_string());
    }

    let mut services = serde_json::Map::new();
    for (name, service) in config.services {
        let image = service
            .image
            .ok_or_else(|| format!("the service {name} names no image"))?;
        let pinned = server
            .images
            .iter()
            .map(|signed| signed.reference.as_str())
            .find(|reference| reference.split_once('@').map(|(tagged, _)| tagged) == Some(&image))
            .ok_or_else(|| format!("the release signed no image {image} (service {name})"))?;
        services.insert(name, serde_json::json!({ "image": pinned }));
    }

    Ok(serde_json::json!({ "services": services }).to_string())
}

/// The images the pins file holds the stack to, each once. None in a build that is no release, which
/// has no such file.
pub(crate) fn images(compose_dir: &Path) -> Vec<String> {
    let images: BTreeSet<String> = fs::read(compose_dir.join(PINS_FILE))
        .ok()
        .and_then(|pins| serde_json::from_slice::<ComposeConfig>(&pins).ok())
        .map(|pins| {
            pins.services
                .into_values()
                .filter_map(|service| service.image)
                .collect()
        })
        .unwrap_or_default();
    images.into_iter().collect()
}

/// Puts `overlay` in place of any earlier pins file, by a rename, so a compose run reading it at
/// that moment gets a whole file.
pub(crate) fn write(compose_dir: &Path, overlay: &str) -> Result<(), String> {
    let staged = compose_dir.join(format!("{PINS_FILE}.next"));
    let path = compose_dir.join(PINS_FILE);
    fs::write(&staged, overlay)
        .and_then(|()| fs::rename(&staged, &path))
        .map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

/// Takes the pins file away: another version's names services and images this one may not have.
pub(crate) fn remove(compose_dir: &Path) -> Result<(), String> {
    let path = compose_dir.join(PINS_FILE);
    match fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("Failed to remove {}: {e}", path.display()))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::images::ServerImage;

    const API: &str = "ghcr.io/companionintelligence/companion/api:2026.11.26";
    const POWERSYNC: &str = "journeyapps/powersync-service:1.23.0";

    fn pinned(reference: &str, digit: &str) -> String {
        format!("{reference}@sha256:{}", digit.repeat(64))
    }

    fn signed(references: &[String]) -> ServerImages {
        ServerImages {
            image_tag: "2026.11.26".to_string(),
            images: references
                .iter()
                .map(|reference| ServerImage {
                    reference: reference.clone(),
                    platforms: Default::default(),
                })
                .collect(),
        }
    }

    #[test]
    fn every_service_gets_the_digest_its_release_signed() {
        let config = serde_json::json!({
            "name": "ci-server-desktop",
            "services": {
                "api": { "image": API, "environment": { "A": "b" } },
                "worker": { "image": API },
                "powersync": { "image": POWERSYNC },
            },
        })
        .to_string();

        let overlay = overlay(
            config.as_bytes(),
            &signed(&[pinned(API, "a"), pinned(POWERSYNC, "c")]),
        )
        .expect("overlay");

        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&overlay).expect("json"),
            serde_json::json!({
                "services": {
                    "api": { "image": pinned(API, "a") },
                    "worker": { "image": pinned(API, "a") },
                    "powersync": { "image": pinned(POWERSYNC, "c") },
                },
            })
        );
    }

    #[test]
    fn a_service_whose_image_the_release_did_not_sign_stops_the_start() {
        let config = |image: serde_json::Value| {
            serde_json::json!({ "services": { "api": { "image": API }, "extra": image } })
                .to_string()
        };
        let server = signed(&[pinned(API, "a"), pinned(POWERSYNC, "c")]);

        for extra in [
            serde_json::json!({ "image": "ghcr.io/someone/else:1" }),
            // The right name at another tag.
            serde_json::json!({ "image": "ghcr.io/companionintelligence/companion/api:2026.11.25" }),
            serde_json::json!({ "build": "." }),
        ] {
            let error = overlay(config(extra.clone()).as_bytes(), &server).unwrap_err();
            assert!(error.contains("extra"), "{extra}: {error}");
        }
        // A manifest that lists only the tag signs no particular image.
        assert!(overlay(
            br#"{"services":{"api":{"image":"api:1"}}}"#,
            &signed(&["api:1".to_string()])
        )
        .is_err());
        assert!(overlay(br#"{"services":{}}"#, &server).is_err());
        assert!(overlay(b"not json", &server).is_err());
    }

    #[test]
    fn the_pins_file_says_which_images_run() {
        let dir = tempfile::tempdir().expect("dir");
        assert!(images(dir.path()).is_empty());

        let config = serde_json::json!({
            "services": { "api": { "image": API }, "worker": { "image": API }, "powersync": { "image": POWERSYNC } },
        })
        .to_string();
        let server = signed(&[pinned(API, "a"), pinned(POWERSYNC, "c")]);
        write(
            dir.path(),
            &overlay(config.as_bytes(), &server).expect("overlay"),
        )
        .expect("write");
        assert_eq!(
            images(dir.path()),
            [pinned(API, "a"), pinned(POWERSYNC, "c")]
        );

        write(dir.path(), "not json").expect("write");
        assert!(images(dir.path()).is_empty());
    }

    #[test]
    fn the_pins_file_is_replaced_and_removed() {
        let dir = tempfile::tempdir().expect("dir");
        remove(dir.path()).expect("nothing to remove");
        write(dir.path(), "{}").expect("write");
        write(dir.path(), r#"{"services":{}}"#).expect("replace");
        assert_eq!(
            fs::read_to_string(dir.path().join(PINS_FILE)).expect("read"),
            r#"{"services":{}}"#
        );
        assert_eq!(fs::read_dir(dir.path()).expect("dir").count(), 1);
        remove(dir.path()).expect("remove");
        assert_eq!(fs::read_dir(dir.path()).expect("dir").count(), 0);
    }
}
