//! Which of two Memory Desktop versions is newer.
//!
//! Memory Desktop carries the server's calendar version: `2026.11.26` and `2026.11.26.1` for a
//! re-cut of that release. Older releases were `0.1.x`. The rules are the ones
//! `scripts/release/release-plan.mjs` (`compareVersions`) applies to the same strings, so the app
//! and the release workflow never disagree about which release is newer:
//!
//! - an optional `desktop-v`, `mobile-v` or `v` in front is ignored and so is build metadata (`+...`);
//! - dotted parts compare as numbers when both are numbers, as text otherwise and a missing part
//!   counts as `0`, so `2026.11.26.1` is newer than `2026.11.26`, which equals `2026.11.26.0`;
//! - a pre-release (`-rc1`) is older than the release it leads up to.
//!
//! Semver's own order would get the re-cut right too, but not every string here is semver:
//! `2026.11.26.1` has four parts.

use std::cmp::Ordering;

fn strip_prefix(version: &str) -> &str {
    let version = version.trim();
    let version = version
        .strip_prefix("desktop-")
        .or_else(|| version.strip_prefix("mobile-"))
        .unwrap_or(version);
    version.strip_prefix('v').unwrap_or(version)
}

/// Compares two digit strings as the numbers they spell, however long.
fn compare_digits(left: &str, right: &str) -> Ordering {
    let left = left.trim_start_matches('0');
    let right = right.trim_start_matches('0');
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn is_number(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
}

/// `left` against `right`, by the rules in the module comment.
pub(crate) fn compare_versions(left: &str, right: &str) -> Ordering {
    let split = |version: &str| -> (String, String) {
        let without_build = strip_prefix(version).split('+').next().unwrap_or_default();
        match without_build.split_once('-') {
            Some((core, pre)) => (core.to_string(), pre.to_string()),
            None => (without_build.to_string(), String::new()),
        }
    };
    let (core_left, pre_left) = split(left);
    let (core_right, pre_right) = split(right);
    let parts_left: Vec<&str> = core_left.split('.').collect();
    let parts_right: Vec<&str> = core_right.split('.').collect();

    for index in 0..parts_left.len().max(parts_right.len()) {
        let a = parts_left.get(index).copied().unwrap_or("0");
        let b = parts_right.get(index).copied().unwrap_or("0");
        let order = if is_number(a) && is_number(b) {
            compare_digits(a, b)
        } else {
            a.cmp(b)
        };
        if order != Ordering::Equal {
            return order;
        }
    }

    match (pre_left.is_empty(), pre_right.is_empty()) {
        (true, true) => Ordering::Equal,
        // A pre-release comes before its release.
        (false, true) => Ordering::Less,
        (true, false) => Ordering::Greater,
        (false, false) => pre_left.cmp(&pre_right),
    }
}

/// Whether `latest` is newer than `current`.
pub(crate) fn is_newer(latest: &str, current: &str) -> bool {
    compare_versions(latest, current) == Ordering::Greater
}

/// A version that can go into a download path as it is: letters, digits, dots and dashes, no `..`.
/// `latest.json` names the version and its folder is `v<version>/`.
pub(crate) fn is_plain_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        && !version.contains("..")
        && !version.starts_with(['.', '-'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_versions_compare_by_date() {
        assert!(is_newer("2026.11.26", "2026.11.19"));
        assert!(!is_newer("2026.11.19", "2026.11.26"));
        // Numbers, not text: a later day with fewer digits.
        assert!(is_newer("2026.12.1", "2026.11.30"));
        assert!(is_newer("2026.11.10", "2026.11.9"));
        assert!(is_newer("2027.1.1", "2026.12.31"));
        assert!(!is_newer("2026.11.26", "2026.11.26"));
    }

    #[test]
    fn a_recut_is_newer_than_the_release_it_recuts() {
        assert!(is_newer("2026.11.26.1", "2026.11.26"));
        assert!(is_newer("2026.11.26.2", "2026.11.26.1"));
        assert!(!is_newer("2026.11.26", "2026.11.26.1"));
        // The next release is newer than any re-cut of the last one.
        assert!(is_newer("2026.11.27", "2026.11.26.9"));
        // A missing part is a zero.
        assert_eq!(
            compare_versions("2026.11.26.0", "2026.11.26"),
            Ordering::Equal
        );
    }

    #[test]
    fn calendar_releases_are_newer_than_the_old_numbering() {
        assert!(is_newer("2026.11.26", "0.1.10"));
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(!is_newer("0.1.10", "2026.11.19"));
    }

    #[test]
    fn prefixes_and_build_metadata_are_ignored() {
        assert_eq!(
            compare_versions("v2026.11.26", "2026.11.26"),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("desktop-v2026.11.26", "2026.11.26"),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("2026.11.26+ci.7", "2026.11.26+ci.2"),
            Ordering::Equal
        );
        assert!(is_newer("v2026.11.27", "desktop-v2026.11.26"));
    }

    #[test]
    fn a_prerelease_is_older_than_its_release() {
        assert!(!is_newer("2026.11.26-rc1", "2026.11.26"));
        assert!(is_newer("2026.11.26", "2026.11.26-rc1"));
        assert!(is_newer("2026.11.26-rc2", "2026.11.26-rc1"));
        assert!(is_newer("2026.11.27-rc1", "2026.11.26"));
    }

    /// The same pairs scripts/release-plan.test.ts gives `compareVersions`.
    #[test]
    fn agrees_with_the_release_plan_script() {
        for (left, right, expected) in [
            ("2026.11.11.1", "2026.11.11", Ordering::Greater),
            ("0.1.10", "0.1.9", Ordering::Greater),
            ("0.3.14-rc1", "0.3.14", Ordering::Less),
            ("mobile-v2026.11.17", "2026.11.17", Ordering::Equal),
            ("v2026.11.17", "2026.11.17", Ordering::Equal),
        ] {
            assert_eq!(compare_versions(left, right), expected, "{left} vs {right}");
        }
    }

    #[test]
    fn huge_numbers_still_compare_as_numbers() {
        assert!(is_newer(
            "2026.11.100000000000000000000",
            "2026.11.99999999999999999999"
        ));
        assert_eq!(
            compare_versions("2026.011.026", "2026.11.26"),
            Ordering::Equal
        );
    }

    #[test]
    fn only_plain_versions_go_into_a_download_path() {
        for good in ["2026.11.26", "2026.11.26.1", "0.1.10", "2026.11.26-rc1"] {
            assert!(is_plain_version(good), "{good}");
        }
        for bad in [
            "",
            "../2026.11.26",
            "2026..11",
            "2026.11.26/../x",
            "2026.11.26?x",
            "2026 11 26",
            ".2026",
            "-2026",
            "2026%2e11",
            &"1".repeat(65),
        ] {
            assert!(!is_plain_version(bad), "{bad}");
        }
    }
}
