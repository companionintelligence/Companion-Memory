#!/usr/bin/env bash
# Installs Quint, the model checker some `.agent-configs/specs.toml` entries run, at the
# version CI pins, outside the checkout: package.json and the lockfiles stay as they are.
#
# The pins are read out of .github/workflows/spec-check.yml, never copied here, so a template
# upgrade that moves them moves this too, and a pin that goes missing stops this script
# instead of installing something else. Like CI, it:
#   - checks the registry reports the pinned integrity for the npm package, then installs it;
#   - seeds Quint's evaluator from its release archive, checked against the pinned sha256,
#     so `quint` never fetches an unchecked binary on first use.
# Apalache, which only `quint verify` needs, is not installed: no check here runs it.
#
#   scripts/spec/install-quint.sh               install (again, if anything is missing)
#   scripts/spec/install-quint.sh --print-pins  print the pins it read, install nothing
#
# Installs to ${CI_SPEC_TOOLS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ci-spec-tools}/quint-<version>,
# and the evaluator to ${QUINT_HOME:-$HOME/.quint}, where Quint looks for it.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
workflow="$repo/.github/workflows/spec-check.yml"

die() {
  printf 'install-quint: %s\n' "$*" >&2
  exit 1
}

[ -f "$workflow" ] || die "$workflow is missing; the pins live there."

# `  NAME: "value"` in the workflow's env block.
env_pin() {
  local value
  value="$(sed -nE "s/^[[:space:]]+$1:[[:space:]]*\"([^\"]+)\"[[:space:]]*$/\1/p" "$workflow" | head -n 1)"
  [ -n "$value" ] || die "$1 is not set in $workflow. Has the workflow's install step changed?"
  printf '%s' "$value"
}

quint_version="$(env_pin QUINT_VERSION)"
evaluator_version="$(env_pin QUINT_EVALUATOR_VERSION)"

# `pinned "@informalsystems/quint@${QUINT_VERSION}" "sha512-…"`
integrity="$(sed -nE 's/^[[:space:]]*pinned "@informalsystems\/quint@\$\{QUINT_VERSION\}" "(sha512-[A-Za-z0-9+\/=]+)".*$/\1/p' "$workflow" | head -n 1)"
[ -n "$integrity" ] || die "no pinned integrity for @informalsystems/quint in $workflow."

# The sha256 echoed on the line after the evaluator's download URL. Not awk: Debian 12's mawk has no {64}.
evaluator_sha256="$(sed -n '/quint_evaluator-x86_64-unknown-linux-gnu\.tar\.gz/,$p' "$workflow" |
  sed -nE 's/^(.*[^0-9a-f])?([0-9a-f]{64})([^0-9a-f].*)?$/\2/p' | sed -n 1p)"
[ -n "$evaluator_sha256" ] || die "no pinned sha256 for the Quint evaluator in $workflow."

if [ "${1:-}" = "--print-pins" ]; then
  printf 'QUINT_VERSION=%s\nQUINT_EVALUATOR_VERSION=%s\nQUINT_INTEGRITY=%s\nQUINT_EVALUATOR_SHA256=%s\n' \
    "$quint_version" "$evaluator_version" "$integrity" "$evaluator_sha256"
  exit 0
elif [ $# -gt 0 ]; then
  die "unknown argument $1. Usage: scripts/spec/install-quint.sh [--print-pins]"
fi

command -v npm >/dev/null || die "npm is needed (it comes with Node; see .nvmrc)."
command -v curl >/dev/null || die "curl is needed."

tools="${CI_SPEC_TOOLS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ci-spec-tools}"
prefix="$tools/quint-$quint_version"
bin="$prefix/node_modules/.bin"

# 1. The npm package, at the pinned version and integrity.
if [ -x "$bin/quint" ] && "$bin/quint" --version 2>/dev/null | grep -qxF "$quint_version"; then
  printf 'Quint %s is already installed in %s.\n' "$quint_version" "$prefix"
else
  actual="$(npm view "@informalsystems/quint@$quint_version" dist.integrity)"
  [ "$actual" = "$integrity" ] ||
    die "the registry reports integrity $actual for @informalsystems/quint@$quint_version, not the pinned $integrity."
  mkdir -p "$prefix"
  npm install --prefix "$prefix" --no-save --no-package-lock --ignore-scripts --no-audit --no-fund \
    "@informalsystems/quint@$quint_version" >/dev/null
  "$bin/quint" --version | grep -qxF "$quint_version" || die "the installed quint does not report version $quint_version."
  printf 'Installed Quint %s in %s.\n' "$quint_version" "$prefix"
fi

# 2. The evaluator. CI pins a checksum for the Linux x86_64 build only.
quint_home="${QUINT_HOME:-$HOME/.quint}"
evaluator_dir="$quint_home/rust-evaluator-$evaluator_version"

if [ -x "$evaluator_dir/quint_evaluator" ]; then
  printf 'The Quint evaluator %s is already in %s.\n' "$evaluator_version" "$evaluator_dir"
elif [ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ]; then
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  archive="$scratch/quint-evaluator.tar.gz"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --output "$archive" \
    "https://github.com/quint-co/quint/releases/download/evaluator/$evaluator_version/quint_evaluator-x86_64-unknown-linux-gnu.tar.gz"
  printf '%s  %s\n' "$evaluator_sha256" "$archive" | sha256sum --check --quiet - ||
    die "the evaluator archive does not match the pinned sha256 $evaluator_sha256."
  mkdir -p "$evaluator_dir"
  tar -xzf "$archive" -C "$evaluator_dir"
  [ -x "$evaluator_dir/quint_evaluator" ] || die "the evaluator archive held no quint_evaluator."
  printf 'Seeded the Quint evaluator %s in %s.\n' "$evaluator_version" "$evaluator_dir"
else
  printf 'Warning: CI pins a checksum for the Linux x86_64 evaluator only, so on %s Quint will\n' "$(uname -s)-$(uname -m)" >&2
  printf 'download its evaluator unchecked the first time it runs.\n' >&2
fi

# 3. Somewhere on PATH. ~/.local/bin when it is on PATH, and only over a link, never a file.
link="$HOME/.local/bin/quint"

case ":$PATH:" in
  *":$HOME/.local/bin:"*)
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      printf '\n%s is a file, not a link, so it was left alone. Put this first on PATH instead:\n  export PATH="%s:$PATH"\n' "$link" "$bin"
    else
      ln -sfn "$bin/quint" "$link"
      printf 'Linked %s to it.\n' "$link"
    fi
    ;;
  *)
    printf '\nAdd Quint to PATH, for example in ~/.bashrc:\n  export PATH="%s:$PATH"\n' "$bin"
    ;;
esac
