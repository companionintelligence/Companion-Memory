"""
Per-user HMT checkpoint paths + vocab fingerprinting.

Every HMT artifact (l0_mae, hmt_checkpoint, hmt_calibrated, ONNX FP32/INT8,
LoRA adapter, reports) lives in an isolated per-user directory:

    {models_dir}/hmt/users/{user_id}/

Automatic builds publish a generation under this root. A single atomic CURRENT
file selects it. Older flat directories stay readable until the first cutover.

A single shared checkpoint cannot work: the L1 token embedding / head are sized
by the user's L1 vocabulary, which is per-user and grows as the labeler mints
clusters. Loading a checkpoint trained with one vocab into a model built for a
different vocab fails with a state_dict size mismatch. Per-user directories keep
each user's model matched to their own vocab, and the fingerprint below lets the
nightly job detect when a user's vocab has drifted away from their checkpoint and
trigger a re-bootstrap (see CI-Server-ad4).
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import shutil
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from tempfile import TemporaryDirectory

from ci.hbpe.config import settings
from ci.hbpe.model.train_io import adapter_meta, atomic_write_text, file_digest
from ci.hbpe.model.training_inputs import TrainingInputs

log = logging.getLogger(__name__)
CURRENT = "CURRENT"
L1_VOCAB = "l1_vocab.json"
_BUNDLE = ".bundle-"

ARCH_STAMP = "architecture.json"
ONNX_EXPORT_REPORT = "onnx_export_report.json"
_pinned: ContextVar[tuple[Path, Path] | None] = ContextVar(
    "hbpe_checkpoint", default=None
)


def _root(user_id: str) -> Path:
    return Path(settings.models_dir) / "hmt" / "users" / str(uuid.UUID(str(user_id)))


def _active(root: Path) -> Path:
    try:
        generation = (root / CURRENT).read_text(encoding="ascii")
    except FileNotFoundError:
        return root
    # Never interpret marker contents as a path. Missing or corrupt published
    # data must not silently resurrect a stale legacy model.
    if uuid.UUID(generation).hex != generation:
        raise ValueError("Invalid checkpoint generation")
    path = root / (_BUNDLE + generation)
    if path.is_symlink() or not path.is_dir():
        raise ValueError("Missing checkpoint generation")
    return path


def user_ckpt_dir(user_id: str, *, create: bool = False) -> Path:
    """Return this worker's candidate, pinned generation, or current model."""
    root = _root(user_id)
    pinned = _pinned.get()
    if pinned is not None and pinned[0] == root:
        return pinned[1]
    if create:
        root.mkdir(parents=True, exist_ok=True)
    return _active(root)


@contextmanager
def _directory(path: Path) -> Iterator[int]:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def checkpoint_snapshot(user_id: str) -> Iterator[Path]:
    """Pin all nested reads/writes to one generation, including LoRA updates."""
    import fcntl

    root = _root(user_id)
    path = user_ckpt_dir(user_id)
    token = _pinned.set((root, path))
    try:
        if path.name.startswith(_BUNDLE):
            # Publication never waits for a reader. The shared lease only
            # prevents cleanup of an older bundle during a long load or fit.
            with _directory(path) as fd:
                fcntl.flock(fd, fcntl.LOCK_SH)
                yield path
        else:
            yield path
    finally:
        _pinned.reset(token)


def l1_vocab_fingerprint(l1_vocab) -> str:
    """Stable hash of an L1 vocab's ordered token list.

    Two checkpoints are interchangeable iff their L1 vocab fingerprints match
    (same cluster set, same index order). Used to detect the vocab drift that
    would otherwise make a saved checkpoint unloadable into a freshly-built
    model. Accepts any object exposing ``idx_to_token`` (i.e. ci.model.vocab.Vocab).
    """
    joined = "\n".join(l1_vocab.idx_to_token)
    return hashlib.sha1(joined.encode("utf-8")).hexdigest()


# Artifact filenames live inside the per-user directory. Kept as constants so
# every reader/writer agrees on the names.
L0_MAE_CKPT = "l0_mae_checkpoint.pt"
HMT_CKPT = "hmt_checkpoint.pt"
HMT_CALIBRATED = "hmt_calibrated.pt"
HMT_FP32_ONNX = "hmt_fp32.onnx"
HMT_INT8_ONNX = "hmt_int8.onnx"
MODEL_ARTIFACTS = (HMT_INT8_ONNX, HMT_FP32_ONNX, HMT_CALIBRATED, HMT_CKPT)


def publish_graphs(source: Path, live: Path, report: dict) -> None:
    """Install complete graphs, closing the INT8 gate before a failing graph."""
    report.update(
        fp32_path=str(live / HMT_FP32_ONNX),
        int8_path=str(live / HMT_INT8_ONNX),
    )
    (source / ONNX_EXPORT_REPORT).write_text(json.dumps(report, indent=2))
    files = [HMT_FP32_ONNX, HMT_INT8_ONNX, ONNX_EXPORT_REPORT]
    if not report["delta_passed"]:
        files = [HMT_FP32_ONNX, ONNX_EXPORT_REPORT, HMT_INT8_ONNX]
    for name in files:
        (source / name).replace(live / name)


def save_candidate_vocab(directory: Path, vocab) -> None:
    """Capture exactly the ordered vocabulary used for joint training."""
    pinned = _pinned.get()
    if (
        pinned
        and pinned[1] == directory
        and directory.parent.name.startswith(".candidate-")
    ):
        atomic_write_text(
            directory / L1_VOCAB,
            json.dumps(
                {
                    "tokens": vocab.idx_to_token,
                    "fingerprint": l1_vocab_fingerprint(vocab),
                }
            ),
        )


def bundle_vocab(directory: Path):
    """Legacy flat models have no snapshot. New generations require one."""
    from ci.hbpe.model.vocab import _SPECIAL, _make_vocab

    path = directory / L1_VOCAB
    if not path.exists() and not directory.name.startswith(_BUNDLE):
        return None
    data = json.loads(path.read_text())
    tokens = data["tokens"]
    if (
        not isinstance(tokens, list)
        or tokens[: len(_SPECIAL)] != _SPECIAL
        or not all(isinstance(t, str) for t in tokens)
        or len(set(tokens)) != len(tokens)
    ):
        raise ValueError("Invalid checkpoint vocabulary")
    vocab = _make_vocab(tokens)
    if data["fingerprint"] != l1_vocab_fingerprint(vocab):
        raise ValueError("Checkpoint vocabulary fingerprint mismatch")
    return vocab


def adapter_identity(directory: Path, vocab) -> dict[str, str]:
    """Use the same base identity during fitting, serving and export."""
    return adapter_meta(
        architecture=architecture_fingerprint(),
        l1_vocab_fingerprint=l1_vocab_fingerprint(vocab),
        base_digest=file_digest(directory / HMT_CALIBRATED),
    )


_BUNDLE_FILES = {
    L0_MAE_CKPT,
    HMT_CKPT,
    HMT_CALIBRATED,
    "calibration_report.json",
    ARCH_STAMP,
    HMT_FP32_ONNX,
    HMT_INT8_ONNX,
    ONNX_EXPORT_REPORT,
    L1_VOCAB,
}


def _prepare_bundle(source: Path, target: Path) -> None:
    import torch

    # An automatic rebuild always starts with a fresh base. In particular,
    # never carry an old adapter into it, even when the dimensions match.
    if {p.name for p in source.iterdir()} != _BUNDLE_FILES:
        raise ValueError("Incomplete or unexpected candidate artifacts")
    for name in _BUNDLE_FILES:
        path = source / name
        if path.is_symlink() or not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Invalid candidate artifact {name}")

    vocab = bundle_vocab(source)
    fingerprint = l1_vocab_fingerprint(vocab)
    architecture = architecture_fingerprint()
    if json.loads((source / ARCH_STAMP).read_text())["fingerprint"] != architecture:
        raise ValueError("Candidate architecture mismatch")
    for name in (HMT_CKPT, HMT_CALIBRATED):
        saved = torch.load(source / name, map_location="meta", weights_only=True)
        if (
            saved["l1_vocab_fingerprint"] != fingerprint
            or saved["l1_vocab_size"] != len(vocab)
            or saved["architecture"] != architecture
        ):
            raise ValueError(f"Candidate vocabulary or architecture mismatch in {name}")
    temperature = float(saved["temperature"])
    calibration = json.loads((source / "calibration_report.json").read_text())
    if (
        not math.isfinite(temperature)
        or temperature <= 0
        or temperature != calibration["temperature"]
    ):
        raise ValueError("Candidate calibration mismatch")
    report = json.loads((source / ONNX_EXPORT_REPORT).read_text())
    if not isinstance(report.get("delta_passed"), bool):
        raise ValueError("Invalid INT8 gate")
    report.update(
        fp32_path=str(target / HMT_FP32_ONNX), int8_path=str(target / HMT_INT8_ONNX)
    )
    (source / ONNX_EXPORT_REPORT).write_text(json.dumps(report, indent=2))
    for name in _BUNDLE_FILES:
        with (source / name).open("r+b") as handle:
            os.fsync(handle.fileno())
    with _directory(source) as fd:
        os.fsync(fd)


def _prune_bundles(root: Path, keep: tuple[Path, Path]) -> None:
    """Keep the previous generation for rollback. Never prune legacy files."""
    import fcntl

    for path in root.glob(_BUNDLE + "?" * 32):
        if path in keep or path.is_symlink() or not (path / L1_VOCAB).is_file():
            continue
        try:
            generation = path.name.removeprefix(_BUNDLE)
            if uuid.UUID(generation).hex != generation:
                continue
            with _directory(path) as fd:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                # Only reap directories wholly owned by the automatic pipeline.
                # Keep manually added data, even inside an old generation.
                files = {p.name for p in path.iterdir()}
                extras = files - _BUNDLE_FILES - {"eval_report.json"}
                if not _BUNDLE_FILES <= files or any(
                    not re.fullmatch(
                        rf"lora_{re.escape(root.name)}[.]pt(?:[.]v[0-9]{{4}})?", name
                    )
                    for name in extras
                ):
                    continue
                shutil.rmtree(path)
        except (OSError, ValueError):
            # A reader may still be using this generation. Retry next time.
            continue


@contextmanager
def checkpoint_candidate(
    user_id: str,
) -> Iterator[tuple[TrainingInputs, Callable[[], dict[str, str]]]]:
    """Stage train and export privately, then flip one durable pointer.

    asyncio.to_thread copies the task context into both training workers.
    A crash before CURRENT is replaced leaves the original model reachable.
    """
    import fcntl

    root = _root(user_id)
    root.mkdir(parents=True, exist_ok=True)
    previous = _active(root)
    inputs = TrainingInputs(user_id)
    generation = uuid.uuid4().hex
    target = root / (_BUNDLE + generation)
    with TemporaryDirectory(dir=root, prefix=".candidate-") as temp:
        source = Path(temp) / "bundle"
        source.mkdir(mode=0o700)

        def publish() -> dict[str, str]:
            _prepare_bundle(source, target)
            with _directory(root) as fd:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if _active(root) != previous:
                    raise RuntimeError("Another rebuild already published a checkpoint")
                inputs.verify(user_id)
                source.rename(target)
                os.fsync(fd)
                atomic_write_text(root / CURRENT, generation)
                # After this commit point never remove the new target or report
                # it as unpublished. A later run can reap abandoned generations.
                try:
                    os.fsync(fd)
                    _prune_bundles(root, (target, previous))
                except OSError:
                    log.warning(
                        "Published HMT generation but could not finish directory sync or cleanup"
                    )
            return {
                "l0_checkpoint": str(target / L0_MAE_CKPT),
                "hmt_checkpoint": str(target / HMT_CKPT),
            }

        token = _pinned.set((root, source))
        try:
            yield inputs, publish
        finally:
            _pinned.reset(token)


def architecture_fingerprint() -> str:
    """Stable id of the compiled-in HMT shape.

    Stored beside checkpoints so a Hub image that grew the model (64-d → 256-d)
    refuses to keep serving the old weights and nightly/bootstrap retrains.
    """
    from ci.hbpe.model.transformer import D_FF, D_MODEL, N_HEADS, N_LAYERS

    return f"{D_MODEL}x{N_LAYERS}h{N_HEADS}ff{D_FF}"


def write_architecture_stamp(user_id: str) -> Path:
    """Write architecture.json next to this user's checkpoints."""
    from ci.hbpe.model.transformer import D_FF, D_MODEL, DROPOUT, N_HEADS, N_LAYERS

    d = user_ckpt_dir(user_id, create=True)
    path = d / ARCH_STAMP
    atomic_write_text(
        path,
        json.dumps(
            {
                "fingerprint": architecture_fingerprint(),
                "d_model": D_MODEL,
                "n_heads": N_HEADS,
                "n_layers": N_LAYERS,
                "d_ff": D_FF,
                "dropout": DROPOUT,
            },
            indent=2,
        ),
    )
    return path


def architecture_matches(user_id: str) -> bool:
    """True when architecture.json exists and matches the running binary."""
    path = user_ckpt_dir(user_id) / ARCH_STAMP
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError, TypeError):
        return False
    return data.get("fingerprint") == architecture_fingerprint()


def int8_is_servable(user_id: str) -> bool:
    """True only when the last ONNX export proved INT8 within the accuracy delta.

    A failed INT8 graph (L0 acc collapsing ~30 pp) must not be preferred over
    FP32 just because the file exists on disk.
    """
    path = user_ckpt_dir(user_id) / ONNX_EXPORT_REPORT
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError, TypeError):
        return False
    return data.get("delta_passed") is True


def lora_adapter_path(user_id: str, *, create: bool = False) -> Path:
    """Per-user LoRA adapter path."""
    return user_ckpt_dir(user_id, create=create) / f"lora_{user_id}.pt"


def model_exists(user_id: str) -> bool:
    """True if any servable HMT artifact exists for the user."""
    d = user_ckpt_dir(user_id)
    return any((d / name).exists() for name in MODEL_ARTIFACTS)
