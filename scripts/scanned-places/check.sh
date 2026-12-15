#!/usr/bin/env bash
# Node 22.15+ and npm. Run outside PnP so the disposable test database never ships with Memory.
set -euo pipefail
export MEMORY_CHECKOUT="$(cd "$(dirname "$0")/../.." && pwd)"
source_dir="$MEMORY_CHECKOUT/backend/apps/api/src/domains/memory/spaces"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cp "$source_dir/SpaceStore.ts" "$MEMORY_CHECKOUT/scripts/scanned-places/"{check,scratch}.mjs "$scratch/"
sed "s@'./SpaceStore'@'./SpaceStore.ts'@" "$source_dir/SpaceMcp.ts" >"$scratch/SpaceMcp.ts"
cd "$scratch"
printf '%s\n' '{"private":true,"type":"module"}' >package.json
npm install --ignore-scripts --no-audit --no-fund --no-save pg@8.16.3 @electric-sql/pglite@0.6.3 zod@4.6.7 @modelcontextprotocol/sdk@1.32.2
if [[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]]; then
  node --experimental-strip-types check.mjs
else
  node check.mjs
fi
