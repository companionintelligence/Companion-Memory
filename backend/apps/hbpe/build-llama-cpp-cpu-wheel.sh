#!/usr/bin/env bash
# Build the llama-cpp-python wheel for the CPU image (Dockerfile), and optionally publish it.
#
# The CPU image is the one every release builds. Compiling this package was four of the
# seventeen minutes its Intel build step took (v2026.12.29.1), for a pin that moves a few
# times a year. build-llama-cpp-wheel.sh does the same for CUDA and explains the approach:
# it takes the real Dockerfile up to the llama-cpp step and appends a wheel build, so the two
# can't drift apart.
#
# Usage:
#   backend/apps/hbpe/build-llama-cpp-cpu-wheel.sh          # build, check, export
#   PUSH=1 backend/apps/hbpe/build-llama-cpp-cpu-wheel.sh   # ...and publish to GHCR
#
# Run it after changing LLAMA_CPP_PYTHON_REF or .python-version. Until then
# builds compile the package themselves: `make build` uses the wheel only when it finds it.
#
# It builds for this machine's architecture. On an ARM machine it publishes the ARM wheel,
# which ARM builds then use too.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$repo_root"

dockerfile="backend/apps/hbpe/Dockerfile"
marker="# ── Packages built outside the lock ─"
work="$(mktemp -d -t llama-cpp-cpu-wheel.XXXXXX)"
trap 'rm -rf "$work"' EXIT
gen="$work/Dockerfile"

# Read from the files that own them, never restated here.
uv_version="$(sed -n 's/^required-version = ">=\(.*\)"$/\1/p' pyproject.toml)"
llama_ref="$(sed -n 's/^LLAMA_CPP_PYTHON_REF := *//p' Makefile)"
llama_version="$(sed -n 's/^LLAMA_CPP_PYTHON_VERSION := *//p' Makefile)"
# uv makes the image's venv with this version, whatever Python the base image has.
py_version="$(sed -n 's/^\([0-9]*\.[0-9]*\).*/\1/p' .python-version)"
: "${uv_version:?could not read required-version from pyproject.toml}"
: "${llama_ref:?could not read LLAMA_CPP_PYTHON_REF from Makefile}"
: "${llama_version:?could not read LLAMA_CPP_PYTHON_VERSION from Makefile}"
: "${py_version:?could not read .python-version}"

grep -qF "$marker" "$dockerfile" || {
  echo "ERROR: marker not found in $dockerfile: $marker" >&2
  echo "       The file was restructured; update \$marker in this script." >&2
  exit 1
}
awk -v m="$marker" 'index($0, m) {exit} {print}' "$dockerfile" \
  | sed 's|^FROM python:\(.*\)$|FROM python:\1 AS builder|' > "$gen"
grep -q "AS builder" "$gen" || { echo "ERROR: failed to name the builder stage" >&2; exit 1; }

cat >> "$gen" <<'DOCKERFILE'

# Real pip, because uv has no `pip wheel`. The CMake flags are the Dockerfile's own.
ARG LLAMA_CPP_PYTHON_REF
COPY --chmod=755 backend/apps/hbpe/derive-build-jobs.sh /usr/local/bin/derive-build-jobs
RUN set -eu; \
    CMAKE_BUILD_PARALLEL_LEVEL="$(derive-build-jobs llama-cpp-python 2)"; \
    export CMAKE_BUILD_PARALLEL_LEVEL; \
    uv pip install --no-cache pip; \
    mkdir -p /tmp/wheels; \
    CMAKE_ARGS="-DGGML_NATIVE=OFF" FORCE_CMAKE=1 \
    python -m pip wheel --no-cache-dir --no-deps \
      "llama-cpp-python @ git+https://github.com/JamePeng/llama-cpp-python.git@${LLAMA_CPP_PYTHON_REF:?set by build-llama-cpp-cpu-wheel.sh}" \
      -w /tmp/wheels

# A wheel built for this machine's own CPU would crash on an older one with an illegal
# instruction, and nothing before that would show it. AVX-512 is what GGML_NATIVE adds on a
# recent x86 machine and what the plain build never has, so its registers must not appear.
FROM builder AS verify
RUN set -eu; \
    uv pip install --no-cache /tmp/wheels/*.whl; \
    python -c "import llama_cpp; print('llama_cpp', llama_cpp.__version__)"; \
    libs="$(dirname "$(python -c 'import importlib.util; print(importlib.util.find_spec("llama_cpp").origin)')")/lib"; \
    test -e "$libs/libggml-cpu.so"; \
    if [ "$(uname -m)" = x86_64 ]; then \
      objdump -d "$libs/libggml-cpu.so" > /tmp/cpu.asm; \
      grep -q '%ymm' /tmp/cpu.asm || { echo "ERROR: could not read the instructions of libggml-cpu.so"; exit 1; }; \
      ! grep -q '%zmm' /tmp/cpu.asm || { echo "ERROR: libggml-cpu.so uses AVX-512: built for this machine only"; exit 1; }; \
      echo "libggml-cpu.so has no AVX-512"; \
    fi

FROM scratch AS wheelout
COPY --from=builder /tmp/wheels/ /
DOCKERFILE

common=(
  -f "$gen"
  --build-arg "UV_VERSION=$uv_version"
  --build-arg "LLAMA_CPP_PYTHON_REF=$llama_ref"
  --progress=plain
)

echo "==> llama-cpp-python $llama_version @ $llama_ref, uv $uv_version, Python $py_version"
docker buildx build "${common[@]}" --target verify .
docker buildx build "${common[@]}" --target wheelout --output "type=local,dest=$work/wheel" .

wheel="$(ls "$work"/wheel/*.whl)"
base="$(basename "$wheel" .whl)"

# llama_cpp_python-0.3.46-cp315-cp315-linux_x86_64
IFS=- read -r name wheel_version python_tag _ platform <<< "$base"
arch="${platform#linux_}"
expected="llama_cpp_python $llama_version cp${py_version/./}"
if [ "$name $wheel_version $python_tag" != "$expected" ]; then
  echo "ERROR: built '$base', but the Makefile and .python-version say '$expected'." >&2
  echo "       Builds look for the wheel by those values, so correct LLAMA_CPP_PYTHON_VERSION first." >&2
  exit 1
fi

# scripts/xtask/lib/gpu.ts composes the same tag (llamaCppCpuWheelImageDefault).
image="${WHEEL_REGISTRY:-ghcr.io/companionintelligence}/companion/llama-cpp-wheel:${wheel_version}-${llama_ref:0:12}-cpu-${arch}-${python_tag}"

# The package is public and a pushed image can't be taken back, so nothing of ours may be in it.
python3 - "$wheel" <<'PY'
import re, sys, zipfile

ours = re.compile(rb"lifescope|companionintelligence|ci[-_]server|ci[-_]hbpe|ci[-_]telemetry", re.I)
with zipfile.ZipFile(sys.argv[1]) as z:
    hits = [n for n in z.namelist() if ours.search(n.encode()) or ours.search(z.read(n))]
if hits:
    sys.exit("ERROR: the wheel names this repository or its packages in: " + ", ".join(hits))
PY

if [ -n "${OUT_DIR:-}" ]; then
  mkdir -p "$OUT_DIR"
  cp "$wheel" "$OUT_DIR/"
fi

if [ "${PUSH:-0}" = 1 ]; then
  echo "==> pushing $image"
  docker buildx build "${common[@]}" --target wheelout --provenance=false --tag "$image" --push .
else
  echo "==> built and checked $base.whl ($(du -h "$wheel" | cut -f1))"
  echo "==> not pushing (set PUSH=1 to publish). Would publish:"
  echo "    $image"
fi
