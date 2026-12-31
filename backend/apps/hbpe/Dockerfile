# Built from the repository root, not this directory: ci-hbpe installs
# ci-telemetry and ci-sidecar-core from backend/packages/, which a context rooted here
# could not reach. See the `build` target in the Makefile for the context.

# The uv version comes from required-version in the root pyproject.toml;
# `make build` extracts it and passes it as UV_VERSION. There is no default
# on purpose: a bare `docker build` fails at the FROM below rather than
# building with a uv the rest of the toolchain is not pinned to.
ARG UV_VERSION
# The prebuilt llama-cpp-python wheel, or nothing. Empty means compile it below.
ARG LLAMA_CPP_WHEEL_IMAGE=""
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM ${LLAMA_CPP_WHEEL_IMAGE:-scratch} AS llama-cpp-wheel

FROM python:3.15-slim-bookworm

# System dependencies — cmake required for the llama-cpp-python build
RUN apt-get update && apt-get install -y --no-install-recommends \
    postgresql-client \
    build-essential \
    cmake \
    git \
    curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /usr/local/bin/uv

WORKDIR /app

# Putting the venv on PATH is what lets the entrypoint invoke `uvicorn` and
# `python` directly. PYTHONPATH is deliberately not set: the service is an
# installed distribution now, not a directory on the import path.
ENV VIRTUAL_ENV=/app/.venv \
    PATH=/app/.venv/bin:$PATH \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    MODELS_DIR=/app/models \
    HF_HOME=/app/models/hf_cache

# Everything below /app is created BY hbpe rather than handed over afterwards.
#
# The `RUN chown -R hbpe:hbpe /app` this replaces cost 1.7 GB — about a third of
# the published image. Layers are copy-on-write per FILE, so recursively
# changing ownership rewrites every file into a new layer: a byte-identical
# second copy of the whole venv, differing only in its owner. Switching user
# before anything is written means the ownership is right the first time and
# there is nothing to fix up.
RUN useradd -m -u 1000 hbpe && chown hbpe:hbpe /app

USER hbpe

# ── Locked dependencies ───────────────────────────────────────────────────────
# Only the manifests and the lock, so this layer stays cached until a
# dependency actually changes rather than on every source edit.
#
# Only the manifests this image resolves are copied: the root pair, this
# service, and the workspace members it depends on. Unrelated members stay
# out, so their manifest edits do not invalidate this layer.
COPY --chown=hbpe:hbpe pyproject.toml uv.lock .python-version ./
COPY --chown=hbpe:hbpe backend/apps/hbpe/pyproject.toml ./backend/apps/hbpe/pyproject.toml
COPY --chown=hbpe:hbpe backend/packages/telemetry/pyproject.toml ./backend/packages/telemetry/pyproject.toml
COPY --chown=hbpe:hbpe backend/packages/sidecar-core/pyproject.toml ./backend/packages/sidecar-core/pyproject.toml

# --frozen installs exactly what uv.lock records without validating the
# lock against the manifests, which is what allows the partial copy above:
# validation would demand every member's pyproject.toml. Lock freshness is
# still enforced, one level up, where the whole workspace exists: `make
# build` runs `uv lock --check` before building any image, and CI runs
# `uv sync --all-packages --locked`.
#
# torch comes straight from the lock: on Linux it resolves from the PyTorch
# CPU index (see [tool.uv.sources] in ci-hbpe's pyproject.toml), so this
# image gets the CPU wheel with none of the NVIDIA/Triton dependency stack
# that PyPI's torch drags in. Only the CUDA/ROCm Dockerfiles exclude torch
# and overwrite it from their hardware indexes.
#
# onnxruntime needs no special handling any more: the marker in ci-hbpe's
# pyproject.toml selects the GPU build on linux-x86_64 and the portable one
# everywhere else, replacing the `sed -i 's/onnxruntime-gpu/onnxruntime/'`
# that used to rewrite the manifest mid-build.
#
# --no-install-workspace, not --no-install-project: this service depends on
# the ci-telemetry and ci-sidecar-core workspace members, whose sources have
# not been copied yet.
# Skipping only the project would make uv try to build it from an empty
# directory.
RUN uv sync --frozen --package ci-hbpe --no-install-workspace --no-dev

# ── Packages built outside the lock ───────────────────────────────────────────
# These must come after `uv sync`, not before it. Sync makes the environment
# match the lock exactly, which means it removes anything the lock does not
# mention — including everything installed here.

# llama-cpp-python (JamePeng fork — required for Qwen3.5 support).
#
# The official abetlen/llama-cpp-python on PyPI is frozen at llama.cpp Aug 2025
# and cannot load Qwen3.5 GGUFs (architecture added in llama.cpp b7990, Feb 2026).
# JamePeng's fork tracks llama.cpp HEAD and has confirmed Qwen3.5 support.
#
# This cannot move into pyproject.toml and the lock: it needs a per-package
# build environment variable, which uv has no way to express. All three HBPE
# images build the same fork commit — pinned by LLAMA_CPP_PYTHON_REF in the
# Makefile, passed as a build arg — with hardware-specific CMake flags, so
# every hardware variant runs the same inference stack. The ${VAR:?} guard
# fails the build if the arg is missing rather than tracking the fork's HEAD.
#
# The compile takes about four minutes on a release runner and the pin moves a few
# times a year, so `make build` passes our own prebuilt wheel of this commit when
# one is published for this machine's architecture
# (build-llama-cpp-cpu-wheel.sh). Without one it compiles here, with the flags
# that script uses. Keep the two the same.
#
# GGML_NATIVE=OFF disables -mcpu=native which probes for CPU features (DOTPROD,
# FP16, SVE) that the Docker aarch64 VM doesn't expose — without it the build
# enables those extensions but the assembler rejects them at compile time.
# For native macOS dev (outside Docker) install with Metal instead, at the
# same commit the Makefile pins:
#   CMAKE_ARGS="-DGGML_METAL=ON" FORCE_CMAKE=1 uv pip install \
#     "llama-cpp-python @ git+https://github.com/JamePeng/llama-cpp-python.git@<ref>"
#
# The import at the end catches a wheel that doesn't fit this image.
ARG LLAMA_CPP_PYTHON_REF
RUN --mount=type=bind,from=llama-cpp-wheel,target=/tmp/llama-cpp-wheel \
    set -eu; \
    wheel=""; \
    for w in /tmp/llama-cpp-wheel/*.whl; do [ -e "$w" ] || continue; wheel="$w"; break; done; \
    if [ -n "$wheel" ]; then \
      echo "llama-cpp-python from prebuilt wheel: $wheel"; \
      uv pip install --no-cache "$wheel"; \
    else \
      echo "llama-cpp-python building from source"; \
      CMAKE_ARGS="-DGGML_NATIVE=OFF" FORCE_CMAKE=1 \
      uv pip install --no-cache \
        "llama-cpp-python @ git+https://github.com/JamePeng/llama-cpp-python.git@${LLAMA_CPP_PYTHON_REF:?set by make build}"; \
    fi; \
    python -c "import llama_cpp; print('llama_cpp', llama_cpp.__version__)"

COPY LICENSE.md /LICENSE.md

# ── Application code ──────────────────────────────────────────────────────────
COPY --chown=hbpe:hbpe backend/apps/hbpe/src ./backend/apps/hbpe/src
COPY --chown=hbpe:hbpe backend/packages/telemetry/src ./backend/packages/telemetry/src
COPY --chown=hbpe:hbpe backend/packages/sidecar-core/src ./backend/packages/sidecar-core/src
COPY --chown=hbpe:hbpe backend/apps/hbpe/scripts ./scripts
COPY --chown=hbpe:hbpe --chmod=755 backend/apps/hbpe/entrypoint.sh ./entrypoint.sh

# `uv pip install`, not a second `uv sync`, because sync would prune the
# hardware-specific packages installed above. --no-deps because the
# dependencies are already installed from the lock.
RUN uv pip install --no-cache --no-deps ./backend/packages/telemetry ./backend/packages/sidecar-core ./backend/apps/hbpe

# Persistent volumes for model artifacts and token corpus
RUN mkdir -p /app/models/qwen \
             /app/data/token_corpus \
             /app/data/artifacts

USER hbpe

# HBPE histogram API
EXPOSE 8002

CMD ["./entrypoint.sh"]
