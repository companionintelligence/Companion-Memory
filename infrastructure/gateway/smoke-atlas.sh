#!/usr/bin/env bash
# Test a built gateway on an isolated Docker network. The store is a deliberately
# permissive CORS stub, never a real bucket or a real signed URL.
set -euo pipefail
image=${1:?usage: smoke-atlas.sh GATEWAY_IMAGE}
tmp=$(mktemp -d)
network="gateway-test-$$"
remove() {
  docker rm -f "$network-web" "$network-store" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap remove EXIT

docker run --rm --entrypoint nginx "$image" -t
docker network create "$network" >/dev/null
cat > "$tmp/store.conf" <<'CONF'
events {}
http {
  server {
    listen 9000;
    default_type image/jpeg;
    add_header Access-Control-Allow-Origin '*' always;
    add_header Access-Control-Allow-Credentials true always;
    location / {
      if ($args = "X-Amz-Signature=fixture") { return 200 "fixture"; }
      if ($args = "X-Amz-Signature=range") { return 206 "part"; }
      return 403;
    }
    location = /bucket/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa {
      default_type image/svg+xml;
      return 200 "other";
    }
  }
}
CONF
docker run -d --name "$network-store" --network "$network" --network-alias object-store \
  -v "$tmp/store.conf:/tmp/store.conf:ro" --entrypoint nginx "$image" \
  -c /tmp/store.conf -g 'daemon off;' >/dev/null

atlas=https://atlas.ci.computer
photo=/static/bucket/00000000-0000-0000-0000-000000000000
signed="$photo?X-Amz-Signature=fixture"
start_gateway() {
  docker run -d --name "$network-web" --network "$network" -p 127.0.0.1::8642 \
    -e APP_ATLAS_ORIGIN="$1" "$image" >/dev/null
  base="http://$(docker port "$network-web" 8642/tcp)"
  curl -fsS --retry 8 --retry-connrefused --retry-delay 1 "$base/" > "$tmp/index"
  grep -q '/assets/' "$tmp/index"
  curl -fsS --retry 8 --retry-connrefused --retry-delay 1 "$base$signed" > "$tmp/photo"
  grep -qx fixture "$tmp/photo"
}
check() {
  local status=$1 path=$2 origin=$3 expected=$4
  shift 4
  local actual
  actual=$(curl -sS -o /dev/null -D "$tmp/h" -w '%{http_code}' \
    -H "Origin: $origin" "$@" "$base$path")
  [[ $actual == "$status" ]]
  tr -d '\r' < "$tmp/h" > "$tmp/headers"
  grep -iqx 'Vary: Origin' "$tmp/headers"
  if grep -iq '^Access-Control-Allow-Credentials:' "$tmp/headers"; then exit 1; fi
  # Exact-match the whole list to catch a wildcard or duplicate.
  [[ $(awk 'tolower($1)=="access-control-allow-origin:" {print $2}' "$tmp/headers") == "$expected" ]]
  echo "PASS $status $path origin=$origin allowed=$expected"
}

start_gateway "$atlas"
check 200 "$signed" "$atlas" "$atlas"
check 206 "$photo?X-Amz-Signature=range" "$atlas" "$atlas"
check 200 "$signed" "$atlas.example" ''
check 200 "$signed" '' ''
check 200 "$signed" "$atlas" '' --head
check 403 "$photo?X-Amz-Signature=expired" "$atlas" ''
check 403 "$photo" "$atlas" ''
check 200 '/static/bucket/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa?X-Amz-Signature=fixture' "$atlas" ''
docker rm -f "$network-web" >/dev/null
start_gateway ''
check 200 "$signed" "$atlas" ''
