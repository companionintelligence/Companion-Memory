#!/bin/sh
# Download the newest Photon database and switch the server to it.
#
#   ./update-data.sh                             the whole planet
#   ./update-data.sh north-america/usa           one region (see README.md first)
#
# The old database keeps serving until the new one is unpacked, and is kept as
# `previous` until the next update, so this needs room for two databases plus the
# download. If the new one does not come up healthy, the old one is put back.
# Run it again to apply a changed .env or Dockerfile.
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
point() { ln -sfn "$2" "$data/$1"; }

# Docker restarts Photon if its first start is too slow, so one exit is no verdict:
# wait for the health check rather than for `up --wait`, which gives up at once.
start() {
  docker compose up -d --build "$@" || return 1
  id=$(docker compose ps -aq photon)
  tries=${PHOTON_START_TRIES:-60}
  while [ "$tries" -gt 0 ]; do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" != healthy ] || return 0
    tries=$((tries - 1))
    sleep 5
  done
  return 1
}

old=$(readlink "$data/current" 2>/dev/null || true)
if [ "$old" = "releases/$want" ]; then
  start || { echo "Photon has the newest database but is not healthy. See: docker compose logs" >&2; exit 1; }
  echo "Already on the newest database."
  exit 0
fi

# The running database is the way back, so the one before it can go first, along
# with whatever an interrupted update left.
rm -f "$data/previous"
for file in "$data"/*.tar.bz2; do
  [ "$file" = "$data/$want.tar.bz2" ] || rm -f "$file"
done
for dir in "$data"/releases/*; do
  case $dir in "$release" | "$data/$old") ;; *) rm -rf "$dir" ;; esac
done

if [ ! -d "$release" ]; then
  # Named by checksum, so a resumed download never continues a different file.
  archive=$data/$want.tar.bz2
  curl -fL --retry 5 -C - -o "$archive" "$url" || [ "$(md5_of "$archive")" = "$want" ]
  if [ "$(md5_of "$archive")" != "$want" ]; then
    rm -f "$archive"
    echo "Checksum mismatch, download removed. Run this again." >&2
    exit 1
  fi

  mkdir "$release.partial"
  "$unpack" -dc "$archive" | tar -x -C "$release.partial" -f -
  [ -d "$release.partial/photon_data" ] || { echo "The archive holds no photon_data." >&2; exit 1; }
  mv "$release.partial" "$release"
  rm -f "$archive"
fi

# Until the new database has proved itself, any way out of here puts the old one back.
back_out() {
  if [ -n "$old" ]; then point current "$old"; else rm -f "$data/current"; fi
  rm -rf "$lock"
}
trap back_out EXIT
point current "releases/$want"
if ! start --force-recreate; then
  echo "The new database did not start." >&2
  if [ -n "$old" ]; then
    point current "$old"
    start --force-recreate && echo "Back on the old one." >&2
  fi
  exit 1
fi
trap 'rm -rf "$lock"' EXIT

[ -z "$old" ] || point previous "$old"
echo "Photon is serving $region ($want)."
