#!/bin/sh
# Download the newest Photon database and switch the server to it.
#
#   ./update-data.sh                             the whole planet
#   ./update-data.sh north-america/usa           one region (see README.md first)
#
# The old database keeps serving until the new one is unpacked, and is kept as
# `previous`, so this needs room for two databases plus the download. If the new
# one does not come up healthy, the old one is put back.
set -eu
cd "$(dirname "$0")"

[ ! -f .env ] || { set -a; . ./.env; set +a; }
data=${PHOTON_DATA_DIR:?set PHOTON_DATA_DIR in .env}
region=${1:-planet}
base=${PHOTON_DOWNLOAD_URL:-https://download1.graphhopper.com/public}
db_version=1.0 # the database format Photon 1.x reads

case $region in
  planet) url="$base/photon-db-planet-$db_version-latest.tar.bz2" ;;
  *) url="$base/$region/photon-db-$(basename "$region")-$db_version-latest.tar.bz2" ;;
esac

# Checked before a download that can take hours. The first two use every core.
unpack=
for tool in lbzip2 pbzip2 bzip2; do
  if command -v "$tool" >/dev/null; then unpack=$tool; break; fi
done
[ -n "$unpack" ] || { echo "Install lbzip2 (or bzip2) first." >&2; exit 1; }

mkdir -p "$data/releases"
data=$(cd "$data" && pwd)

lock=$data/.updating
mkdir "$lock" 2>/dev/null || { echo "Another update is running (remove $lock if not)." >&2; exit 1; }
trap 'rm -rf "$lock"' EXIT
trap 'exit 1' HUP INT TERM

md5_of() { if command -v md5sum >/dev/null; then md5sum "$1"; else md5 -r "$1"; fi | cut -d' ' -f1; }

want=$(curl -fsSL "$url.md5" | cut -d' ' -f1)
[ -n "$want" ] || { echo "No checksum at $url.md5" >&2; exit 1; }

release=$data/releases/$want
if [ "$(readlink "$data/current" 2>/dev/null || true)" = "releases/$want" ]; then
  echo "Already on the newest database."
  exit 0
fi

if [ ! -d "$release" ]; then
  # Named by checksum, so a resumed download never continues a different file.
  archive=$data/$want.tar.bz2
  curl -fL --retry 5 -C - -o "$archive" "$url" || [ "$(md5_of "$archive")" = "$want" ]
  if [ "$(md5_of "$archive")" != "$want" ]; then
    rm -f "$archive"
    echo "Checksum mismatch, download removed. Run this again." >&2
    exit 1
  fi

  rm -rf "$release.partial"
  mkdir "$release.partial"
  "$unpack" -dc "$archive" | tar -x -C "$release.partial" -f -
  [ -d "$release.partial/photon_data" ] || { echo "The archive holds no photon_data." >&2; exit 1; }
  mv "$release.partial" "$release"
  rm -f "$archive"
fi

point() { ln -sfn "$2" "$data/$1"; }
start() { docker compose up -d --build --force-recreate --wait --wait-timeout 300; }

old=$(readlink "$data/current" 2>/dev/null || true)
point current "releases/$want"
if ! start; then
  echo "The new database did not start." >&2
  if [ -n "$old" ]; then
    point current "$old"
    start && echo "Back on the old one." >&2
  fi
  exit 1
fi

[ -z "$old" ] || point previous "$old"
for dir in "$data"/releases/*; do
  case "releases/$(basename "$dir")" in
    "$(readlink "$data/current")" | "$(readlink "$data/previous" 2>/dev/null || true)") ;;
    *) rm -rf "$dir" ;;
  esac
done
echo "Photon is serving $region ($want)."
