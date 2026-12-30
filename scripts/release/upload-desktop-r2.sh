#!/usr/bin/env bash
# Uploads a Memory Desktop release to the download bucket's memory/ folder: the installers, the
# signed manifest and, last, memory/latest.json, which is what installed apps follow.
#
# Copied from Companion Hub's .github/scripts/upload-desktop-r2.sh. Companion Hub's own files share
# the bucket, so this one writes under memory/ and nowhere else: every key goes through upload(),
# which refuses any other and it deletes nothing.
#
# Required env:
#   R2_BUCKET             dl-prod or dl-dev
#   DOWNLOAD_BASE_URL     the public folder, https://dl.ci.computer/memory or https://dl-dev.ci.computer/memory
#   RELEASE_VERSION       2026.11.26 or 2026.11.26.1
#   MANIFEST_DIR          manifest.json, manifest.json.sig and manifest.json.slh-dsa.sig from the
#                         update-manifest job
#   ARTIFACTS_DIR         the release-* artifact folders the manifest was built from
#   CLOUDFLARE_ACCOUNT_ID the account that owns R2_BUCKET
#   CLOUDFLARE_API_TOKEN  a Cloudflare API token with Workers R2 Storage Bucket Item Write on R2_BUCKET
#
# Optional env:
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY  S3 credentials to use as they are, instead of deriving
#                                           them from CLOUDFLARE_API_TOKEN (see r2_credentials)
#   ALLOW_FEED_ROLLBACK                     true to move latest.json back to an older version than
#                                           the live one (desktop-release.yml's allow_feed_rollback)
#
# Uploads go through R2's S3 endpoint, not `wrangler r2 object put`: the S3 endpoint honours
# bucket-scoped tokens, which keeps the dev token from writing to dl-prod.
#
# latest.json moves to this version only when
#   - every installer the manifest names is uploaded and the signed manifest after them;
#   - every server image the manifest lists is in its registry, so an app that updates can pull it;
#   - on production, the manifest has every platform in REQUIRED_PLATFORMS, so a partial run (a lane
#     skipped for missing signing secrets) leaves production on the previous version.
# Otherwise the per-version files stay up and latest.json is left alone.
#
# The live latest.json decides two things before anything is uploaded:
#   - when it already names this version, the run stops: installed apps may be downloading those very
#     files. A re-cut gets a new version (2026.11.26.1). A version that isn't live (a run that stopped
#     part way) can be uploaded again.
#   - when it names a newer version, latest.json stays where it is, so the feed never moves backward
#     by accident. ALLOW_FEED_ROLLBACK=true moves it back on purpose. Apps that took the newer version
#     keep it either way: they only ever update to a newer one.
# Versions compare as the app compares them (release-plan.mjs compareVersions, the rules of
# frontend/apps/desktop/src-tauri/src/updater/version.rs).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

R2_PREFIX="memory"
REQUIRED_PLATFORMS=(darwin-aarch64 darwin-x86_64 windows-x86_64 linux-x86_64)

: "${R2_BUCKET:?R2_BUCKET is required}"
: "${DOWNLOAD_BASE_URL:?DOWNLOAD_BASE_URL is required}"
: "${RELEASE_VERSION:?RELEASE_VERSION is required}"
: "${MANIFEST_DIR:?MANIFEST_DIR is required}"
: "${ARTIFACTS_DIR:?ARTIFACTS_DIR is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
DOWNLOAD_BASE_URL="${DOWNLOAD_BASE_URL%/}"
VERSION="${RELEASE_VERSION#desktop-}"
VERSION="${VERSION#v}"
MANIFEST="${MANIFEST_DIR}/manifest.json"
case "${DOWNLOAD_BASE_URL}" in
  https://*/"${R2_PREFIX}") ;;
  *) echo "::error::DOWNLOAD_BASE_URL must end in /${R2_PREFIX}, not ${DOWNLOAD_BASE_URL}"; exit 1 ;;
esac
[ -s "${MANIFEST}" ] || { echo "::error::${MANIFEST} is missing"; exit 1; }
[ -s "${MANIFEST}.sig" ] || { echo "::error::${MANIFEST}.sig is missing: desktop apps refuse an unsigned manifest"; exit 1; }
[ -s "${MANIFEST}.slh-dsa.sig" ] || { echo "::error::${MANIFEST}.slh-dsa.sig is missing: desktop apps need both signatures"; exit 1; }

# The plan: each installer the manifest names, by its local file (matched by SHA-256 and size) and
# the key its URL gives, one per line as "<file>\t<key>". The signed manifest must describe these
# very files, or every desktop would refuse the download.
PLAN="$(mktemp)"
node - "${MANIFEST}" "${ARTIFACTS_DIR}" "${DOWNLOAD_BASE_URL}" "${VERSION}" "${R2_PREFIX}" > "${PLAN}" <<'NODE'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const [manifestPath, artifactsDir, base, version, prefix] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const fail = (message) => { console.error(`::error::${message}`); process.exit(1); };
if (manifest.version !== version) fail(`manifest.json is for ${manifest.version}, not ${version}`);
const local = new Map();
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(dmg|msi|exe|deb|rpm)$/.test(entry.name)) {
      local.set(crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'), { full, size: fs.statSync(full).size });
    }
  }
};
walk(artifactsDir);
const planned = new Map();
for (const [platform, formats] of Object.entries(manifest.platforms || {})) {
  for (const [format, { url, sha256, size }] of Object.entries(formats)) {
    const file = local.get(sha256);
    if (!file || file.size !== size) fail(`manifest.json names a ${platform} ${format} (${sha256}) that is not among the artifacts being uploaded`);
    if (!url.startsWith(`${base}/v${version}/`)) fail(`${url} is not under ${base}/v${version}/`);
    const key = `${prefix}/${url.slice(base.length + 1)}`;
    if (key.split('/').some((part) => part === '..' || part === '' ) || /[%\\?#\s]/.test(key)) fail(`refusing the key ${key}`);
    planned.set(key, file.full);
  }
}
if (planned.size === 0) fail('manifest.json names no installer');
for (const [key, file] of planned) console.log(`${file}\t${key}`);
NODE

# -1, 0 or 1: $1 against $2, by the rules the app uses. The module's path goes in through the
# environment: as the first argument it would read as the script node runs, and release-plan.mjs runs
# its own command line when it is that script.
version_order() {
  RELEASE_PLAN="${SCRIPT_DIR}/release-plan.mjs" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [left, right] = process.argv.slice(1);
    const { compareVersions } = await import(pathToFileURL(process.env.RELEASE_PLAN).href);
    console.log(compareVersions(left, right));
  ' "$1" "$2"
}

# The version installed apps follow now: empty when the feed has no latest.json yet (404). Any other
# answer stops the run, since then nobody knows what is live. The query string, new on every run,
# gets past a copy the CDN may hold.
LIVE_JSON="$(mktemp)"
live_status="$(curl -sS -o "${LIVE_JSON}" -w '%{http_code}' "${DOWNLOAD_BASE_URL}/latest.json?upload=$(date +%s)-$$")" ||
  live_status="${live_status:-000}"
case "${live_status}" in
  200)
    LIVE_VERSION="$(node -e '
      const { version } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (typeof version !== "string" || !version.trim()) process.exit(1);
      console.log(version.trim().replace(/^(desktop-)?v/, ""));
    ' "${LIVE_JSON}")" || { echo "::error::${DOWNLOAD_BASE_URL}/latest.json names no version"; exit 1; }
    ;;
  404) LIVE_VERSION="" ;;
  *) echo "::error::${DOWNLOAD_BASE_URL}/latest.json answered HTTP ${live_status}, so the live version is unknown. Nothing was uploaded."; exit 1 ;;
esac
rm -f "${LIVE_JSON}"

MOVE_LATEST=true
if [ -n "${LIVE_VERSION}" ]; then
  order="$(version_order "${VERSION}" "${LIVE_VERSION}")"
  if [ "${order}" = "0" ]; then
    echo "::error::${VERSION} is live: ${DOWNLOAD_BASE_URL}/latest.json names it, and installed apps may be downloading its files now. Nothing was uploaded. Re-cut the release under a new version (a new .N) instead."
    exit 1
  elif [ "${order}" = "-1" ]; then
    if [ "${ALLOW_FEED_ROLLBACK:-false}" = "true" ]; then
      echo "::warning::ALLOW_FEED_ROLLBACK is set: moving ${R2_PREFIX}/latest.json back from ${LIVE_VERSION} to ${VERSION}. Apps already on ${LIVE_VERSION} keep it; only older ones are offered ${VERSION}."
    else
      echo "::warning::The feed is on ${LIVE_VERSION}, newer than ${VERSION}. Uploading ${VERSION}'s files but leaving ${R2_PREFIX}/latest.json on ${LIVE_VERSION}. Dispatch with allow_feed_rollback to move it back."
      MOVE_LATEST=false
    fi
  fi
fi

# An API token's S3 credentials are its id (the access key) and the SHA-256 of its value (the secret):
# https://developers.cloudflare.com/r2/api/tokens/ ("Get S3 API credentials from an API token")
r2_credentials() {
  if [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; then
    AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID}"
    AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY}"
  else
    : "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
    local verify id
    # An account-owned token verifies under its account, a user-owned one under /user.
    verify="$(curl -fsS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
      "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/tokens/verify" 2>/dev/null)" ||
      verify="$(curl -fsS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        "https://api.cloudflare.com/client/v4/user/tokens/verify" 2>/dev/null)" || {
        echo "::error::Cloudflare did not accept CLOUDFLARE_API_TOKEN (tokens/verify failed): check that the token exists, has not expired and belongs to CLOUDFLARE_ACCOUNT_ID"
        exit 1
      }
    id="$(printf '%s' "${verify}" | node -e '
      const r = JSON.parse(require("fs").readFileSync(0, "utf8")).result || {};
      if (r.status !== "active") { console.error(`token status is ${r.status || "unknown"}`); process.exit(1); }
      console.log(r.id);
    ')" || { echo "::error::CLOUDFLARE_API_TOKEN is not active"; exit 1; }
    AWS_ACCESS_KEY_ID="${id}"
    AWS_SECRET_ACCESS_KEY="$(printf '%s' "${CLOUDFLARE_API_TOKEN}" | sha256sum | cut -d' ' -f1)"
  fi
  echo "::add-mask::${AWS_SECRET_ACCESS_KEY}"
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
  export AWS_DEFAULT_REGION=auto
  # AWS CLI 2.23+ adds CRC checksums R2 may not accept; send them only where S3 requires one.
  export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
}

R2_ENDPOINT="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"

# The only way anything reaches the bucket. A key outside memory/ stops the run.
upload() {
  case "$1" in
    "${R2_PREFIX}"/*) ;;
    *) echo "::error::refusing to write ${1}: this script writes under ${R2_PREFIX}/ only"; exit 1 ;;
  esac
  echo "Uploading ${R2_BUCKET}/$1"
  aws s3 cp "$2" "s3://${R2_BUCKET}/$1" --endpoint-url "${R2_ENDPOINT}" --no-progress --only-show-errors
}

r2_credentials
echo "Uploading Memory Desktop ${VERSION} to ${R2_BUCKET}/${R2_PREFIX}/ (${DOWNLOAD_BASE_URL})"

while IFS=$'\t' read -r file key; do
  upload "${key}" "${file}"
done < "${PLAN}"
rm -f "${PLAN}"

# The signatures first: a client that finds the manifest must find its signatures too.
upload "${R2_PREFIX}/v${VERSION}/manifest.json.sig" "${MANIFEST}.sig"
upload "${R2_PREFIX}/v${VERSION}/manifest.json.slh-dsa.sig" "${MANIFEST}.slh-dsa.sig"
upload "${R2_PREFIX}/v${VERSION}/manifest.json" "${MANIFEST}"

# Every server image the manifest lists must be pullable before any app is told to update.
missing_images=""
while IFS= read -r image; do
  [ -n "${image}" ] || continue
  if ! docker manifest inspect "${image}" > /dev/null 2>&1; then
    missing_images="${missing_images} ${image}"
  fi
done < <(node -e '
  const { server } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const image of server?.images ?? []) console.log(image.ref);
' "${MANIFEST}")

missing_platforms=""
if [ "${R2_BUCKET}" = "dl-prod" ]; then
  missing_platforms="$(node -e '
    const { platforms = {} } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(process.argv.slice(2).filter((p) => !platforms[p]).join(" "));
  ' "${MANIFEST}" "${REQUIRED_PLATFORMS[@]}")"
fi

if [ -n "${missing_images}" ]; then
  echo "::error::Not moving ${R2_PREFIX}/latest.json to ${VERSION}: these server images are not in their registry:${missing_images}"
  exit 1
elif [ -n "${missing_platforms}" ]; then
  echo "::warning::Not moving production ${R2_PREFIX}/latest.json to ${VERSION}; the manifest is missing: ${missing_platforms}"
  echo "The per-version manifest is at ${DOWNLOAD_BASE_URL}/v${VERSION}/manifest.json; ${DOWNLOAD_BASE_URL}/latest.json is unchanged."
elif [ "${MOVE_LATEST}" != "true" ]; then
  echo "The per-version manifest is at ${DOWNLOAD_BASE_URL}/v${VERSION}/manifest.json; ${DOWNLOAD_BASE_URL}/latest.json stays on ${LIVE_VERSION}."
else
  LATEST="$(mktemp)"
  printf '{"version":"%s","date":"%s"}\n' "${VERSION}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${LATEST}"
  upload "${R2_PREFIX}/latest.json" "${LATEST}"
  rm -f "${LATEST}"
  echo "Done. Feed: ${DOWNLOAD_BASE_URL}/latest.json"
fi
