#!/usr/bin/env bash
set -euo pipefail

# Makes room on a GitHub-hosted runner, which starts with about 14 GB free. That is too little to
# build or load every server image, so the toolchains we don't use go.
#
#   free-disk.sh start          rename them, which is instant, and delete them in the background
#   free-disk.sh wait <GB>      return once that much is free, or the deleting is over
#
# Deleting took up to 5 minutes while the job did nothing else. They are renamed first because
# setup-node installs into $AGENT_TOOLSDIRECTORY next, and must not have it deleted from under it.
#
# FREE_DISK_PATHS (one path per line) and FREE_DISK_DIR replace the list and the state folder in tests.

STATE_DIR="${FREE_DISK_DIR:-${RUNNER_TEMP:-/tmp}/free-disk}"
PATHS="${FREE_DISK_PATHS-/usr/share/dotnet
/usr/local/lib/android
/opt/ghc
/opt/hostedtoolcache/CodeQL
/usr/local/share/boost
/usr/local/share/powershell
/usr/local/share/chromium
/usr/local/lib/node_modules
${AGENT_TOOLSDIRECTORY:-}}"

free_gb() {
  df -Pk / | awk 'NR == 2 { print int($4 / 1024 / 1024) }'
}

start() {
  local path doomed=()
  mkdir -p "${STATE_DIR}"
  echo "$(free_gb) GB free before cleanup"
  while IFS= read -r path; do
    # Not every image has every path.
    [[ -n "${path}" && -e "${path}" ]] || continue
    if sudo mv -T "${path}" "${path}.deleting"; then
      doomed+=("${path}.deleting")
    else
      # It can't be renamed, for one when it is a mount. Delete it now, as this always did.
      sudo rm -rf "${path}" || true
    fi
  done <<< "${PATHS}"
  [[ ${#doomed[@]} -gt 0 ]] || return 0
  # Its output goes to a file: the step would otherwise stay open until the deleting ends.
  nohup sudo rm -rf "${doomed[@]}" > "${STATE_DIR}/log" 2>&1 < /dev/null &
  echo "$!" > "${STATE_DIR}/pid"
}

wait_for() {
  local want="$1" pid=''
  [[ "${want}" =~ ^[0-9]+$ ]] || { echo "usage: free-disk.sh wait <GB>" >&2; exit 2; }
  if [[ -f "${STATE_DIR}/pid" ]]; then pid="$(cat "${STATE_DIR}/pid")"; fi
  # /proc, not kill -0: the process belongs to root.
  while [[ -n "${pid}" && -d "/proc/${pid}" ]] && (( $(free_gb) < want )); do
    sleep 2
  done
  echo "$(free_gb) GB free"
}

case "${1:-}" in
  start) start ;;
  wait) wait_for "${2:-}" ;;
  *) echo "usage: free-disk.sh start | wait <GB>" >&2; exit 2 ;;
esac
