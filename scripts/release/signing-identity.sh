#!/usr/bin/env bash
# Finds the signing identity of one type in a keychain and keeps the names it carries out of the
# log: this repository is public, and a certificate names its holder.
#
#   signing-identity.sh <keychain> "Developer ID Application" [ENV_NAME]
#   signing-identity.sh <keychain> "Apple Distribution" [ENV_NAME]
#
# With ENV_NAME, writes ENV_NAME=<identity> to $GITHUB_ENV for later steps. For a Developer ID
# certificate it also prints the issuer, and warns when it is not Apple's G2 authority: the
# previous one expires on 2027-02-01 and stops signing then
# (developer.apple.com/help/account/certificates/replace-developer-id-certificates/).
# scripts/signing-identity.test.ts runs it against a stubbed `security` under /bin/bash.
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "usage: signing-identity.sh <keychain> <certificate type> [env name]" >&2
  exit 2
fi

keychain="$1"
type="$2"
env_name="${3:-}"

case "$type" in
  'Developer ID Application' | 'Apple Distribution') ;;
  *)
    echo "::error::Unknown certificate type: $type"
    exit 2
    ;;
esac

line="$(security find-identity -v -p codesigning "$keychain" | grep -F "\"$type:" | head -1 || true)"
if [[ -z "$line" ]]; then
  echo "::error::The keychain holds no valid $type identity."
  exit 1
fi

fingerprint="$(printf '%s\n' "$line" | awk '{ print toupper($2) }')"
identity="${line#*\"}"
identity="${identity%\"*}"
holder="${identity#"$type": }"
name="${holder% (*}"

# Mask before anything else can print them: the identity, its holder, and the holder without the
# team ID.
echo "::add-mask::$identity"
echo "::add-mask::$holder"
if [[ "$name" != "$holder" ]]; then
  echo "::add-mask::$name"
fi

if [[ -n "$env_name" ]]; then
  echo "$env_name=$identity" >> "$GITHUB_ENV"
fi

if [[ "$type" != 'Developer ID Application' ]]; then
  exit 0
fi

# The certificate behind the identity: the one whose SHA-1 is the identity's.
certificate="$(security find-certificate -a -c "$identity" -Z -p "$keychain" | awk -v want="$fingerprint" '
  /^SHA-1 hash:/ { found = (toupper($3) == want) }
  found && /BEGIN CERTIFICATE/ { printing = 1 }
  printing { print }
  printing && /END CERTIFICATE/ { printing = 0; found = 0 }
' || true)"
if [[ -z "$certificate" ]]; then
  echo "::warning::Couldn't read the Developer ID certificate, so its issuer is unchecked."
  exit 0
fi

issuer="$(printf '%s\n' "$certificate" | openssl x509 -noout -issuer -nameopt RFC2253)"
issuer="${issuer#issuer=}"
issuer="${issuer# }"
echo "Developer ID certificate issuer: $issuer"
if [[ ",$issuer," == *",OU=G2,"* ]]; then
  echo "It was issued by Apple's G2 Developer ID authority."
else
  echo "::warning::The Developer ID certificate was not issued by the G2 authority. Apple's previous Developer ID authority expires on 2027-02-01 and stops signing then: create a new Developer ID Application certificate in the Apple Developer portal and update APPLE_CERTIFICATE."
fi
