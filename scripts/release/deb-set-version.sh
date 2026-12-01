#!/usr/bin/env bash
# Rewrites the Version field of a .deb in place. Its files keep their owners and modes. The package keeps its
# compression.
#
#   scripts/release/deb-set-version.sh <file.deb> <version>
#
# For a re-cut such as 2026.11.17.1. Tauri builds with at most three numbers, so its .deb says 2026.11.17, the same as
# the release it replaces. dpkg, apt and software centres can't tell the two apart. A Debian version takes any number
# of parts and 2026.11.17.1 sorts after 2026.11.17. The file keeps Tauri's name, as the re-cut's other installers do.
# See linuxPackage in release-plan.mjs.
set -euo pipefail

deb="${1:?usage: deb-set-version.sh <file.deb> <version>}"
version="${2:?usage: deb-set-version.sh <file.deb> <version>}"

if [[ ! "${version}" =~ ^[0-9]+(\.[0-9]+)+$ ]]; then
  echo "deb-set-version.sh: ${version} is not a dotted-number version" >&2
  exit 2
fi

work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT

dpkg-deb --raw-extract "${deb}" "${work}/pkg"
sed -i "s/^Version: .*/Version: ${version}/" "${work}/pkg/DEBIAN/control"
# Tauri's .deb is gzip throughout, with every file owned by root. Built here, the files would belong to whoever ran
# this and dpkg-deb would pick its own compressor.
dpkg-deb --root-owner-group -Zgzip --uniform-compression --build "${work}/pkg" "${work}/out.deb" > /dev/null
mv "${work}/out.deb" "${deb}"

actual=$(dpkg-deb --field "${deb}" Version)
if [[ "${actual}" != "${version}" ]]; then
  echo "deb-set-version.sh: ${deb} says ${actual} after the rewrite, not ${version}" >&2
  exit 1
fi
echo "${deb}: Version ${version}"
