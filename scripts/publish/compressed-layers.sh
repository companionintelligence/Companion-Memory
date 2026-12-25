#!/usr/bin/env bash
set -euo pipefail

# Keeps the layers of the published images compressed, and checks that they arrived that way.
#
#   compressed-layers.sh keep
#       Has Docker keep image layers in the compressed form they are pushed in. Before the build:
#       images Docker already holds are out of its sight afterwards.
#
#   compressed-layers.sh check <digest file>
#       After the push: reads every image in the file (publish.sh's DIGEST_FILE) back from
#       REGISTRY, and fails if a layer was pushed uncompressed.
#
# Docker has two image stores. The older one keeps layers unpacked, and `docker save` writes them as
# plain tar files. A Docker with the newer one (containerd's) pushes a loaded layer exactly as it
# finds it. publish.yml builds the arm64 images on a machine with the older store and pushes them
# from one with the newer, so all arm64 layers of 2026.12.23 went out unpacked: about 10 GB to
# download on an Apple silicon Mac, after 3 GB for 2026.12.22. With the newer store on both machines
# a layer is compressed once, in the build, and stays that way.
#
# DOCKER_DAEMON_JSON replaces the path of Docker's settings file in tests. The registry reads take
# REGISTRY_ATTEMPTS and REGISTRY_RETRY_DELAY, see registry-retry.sh.

# shellcheck source=scripts/publish/registry-retry.sh
source "$(dirname "${BASH_SOURCE[0]}")/registry-retry.sh"

DAEMON_JSON="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"

# True when every layer is compressed. One under 1 MiB may stay as it is, and so may a foreign one,
# which is not ours to pack.
COMPRESSED='.layers != [] and all(.layers[];
  .size < 1048576 or (.mediaType | test("[+.](gzip|zstd)$|foreign|nondistributable")))'

fail() {
  echo "::error::$*" >&2
  exit 1
}

has_new_store() {
  [[ "$(docker info --format '{{json .DriverStatus}}')" == *io.containerd.snapshotter* ]]
}

keep() {
  local settings='{}'
  if has_new_store; then
    echo "Docker already keeps image layers compressed."
    return
  fi
  if [[ -s "${DAEMON_JSON}" ]]; then settings="$(cat "${DAEMON_JSON}")"; fi
  settings="$(jq '.features["containerd-snapshotter"] = true' <<< "${settings}")"
  sudo mkdir -p "$(dirname "${DAEMON_JSON}")"
  sudo tee "${DAEMON_JSON}" <<< "${settings}"
  sudo systemctl restart docker
  has_new_store || fail "Docker still keeps image layers unpacked, so they would be pushed uncompressed."
  echo "Docker now keeps image layers compressed."
}

# An answer that is no manifest counts as a failed read, so it is tried again too.
raw_manifest() {
  docker buildx imagetools inspect --raw "$1" | jq -ce 'select(.layers or .manifests)'
}

read_manifest() {
  registry_retry "read $1" raw_manifest "$1" || {
    registry_report
    fail "$1 could not be read back from the registry."
  }
}

check() {
  local file="$1" repo digest ref images image size unpacked=0
  local pushed=()
  : "${REGISTRY:?REGISTRY is required}"
  while read -r repo digest; do
    pushed+=("${repo}@${digest}")
  done < "${file}"
  [[ ${#pushed[@]} -gt 0 ]] || fail "${file} names no pushed image."

  for ref in "${pushed[@]}"; do
    repo="${ref%@*}"
    read_manifest "${REGISTRY}/${ref}"
    # An image is often pushed as a list of two: itself, and a record of its build, whose platform
    # is "unknown".
    images="$(jq -r --arg self "${ref#*@}" 'if .manifests
      then .manifests[] | select(.platform.os != "unknown").digest else $self end' <<< "${REGISTRY_OUTPUT}")"
    [[ -n "${images}" ]] || fail "${ref} holds no image."

    for image in ${images}; do
      read_manifest "${REGISTRY}/${repo}@${image}"
      size="$(jq -r '"\(.layers | length) layers, \([.layers[].size] | (add // 0) / 1e6 | round) MB"' <<< "${REGISTRY_OUTPUT}")"
      if jq -e "${COMPRESSED}" <<< "${REGISTRY_OUTPUT}" > /dev/null; then
        echo "  ✓ ${repo}: ${size}"
      else
        echo "  ✗ ${repo}: ${size}, not all of them compressed" >&2
        unpacked=$((unpacked + 1))
      fi
    done
  done
  [[ ${unpacked} -eq 0 ]] || fail "${unpacked} image(s) were pushed with uncompressed layers, which makes them far larger to download. See scripts/publish/compressed-layers.sh."
}

case "${1:-}" in
  keep) keep ;;
  check) check "${2:?usage: compressed-layers.sh check <digest file>}" ;;
  *) echo "usage: compressed-layers.sh keep | check <digest file>" >&2; exit 2 ;;
esac
