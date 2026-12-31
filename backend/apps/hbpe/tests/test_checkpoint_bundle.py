"""Exercise publication and reader races without a live corpus or accelerator."""

import json
import os
import sys
from contextvars import Context
from pathlib import Path
from unittest.mock import Mock

import pytest
import torch

from ci.hbpe.model import checkpoints as cp
from ci.hbpe.model import lora, training_inputs
from ci.hbpe.model.train_io import AdapterMismatch
from ci.hbpe.model.vocab import _SPECIAL, _make_vocab
from ci.hbpe.pipeline import inference_engine as ie

pytestmark = pytest.mark.skipif(
    sys.platform == "win32",
    reason="Bundles are locked with flock and synced through their folder, which "
    "Windows has no call for. The service runs in a Linux container; Linux CI "
    "runs these tests.",
)

USER = "00000000-0000-0000-0000-000000000001"
OTHER = "00000000-0000-0000-0000-000000000002"


@pytest.fixture
def root(monkeypatch, tmp_path):
    monkeypatch.setattr(cp.settings, "models_dir", str(tmp_path))
    monkeypatch.setattr(
        training_inputs, "_versions", lambda _, days: dict.fromkeys(days, b"v1")
    )
    return cp.user_ckpt_dir(USER, create=True)


def stage(version: int):
    path = cp.user_ckpt_dir(USER)
    vocab = _make_vocab([*_SPECIAL, f"cluster-{version}"])
    cp.save_candidate_vocab(path, vocab)
    cp.write_architecture_stamp(USER)
    metadata = {
        "architecture": cp.architecture_fingerprint(),
        "l1_vocab_fingerprint": cp.l1_vocab_fingerprint(vocab),
        "l1_vocab_size": len(vocab),
    }
    torch.save(metadata, path / cp.HMT_CKPT)
    torch.save({**metadata, "temperature": version}, path / cp.HMT_CALIBRATED)
    (path / "calibration_report.json").write_text(json.dumps({"temperature": version}))
    (path / cp.ONNX_EXPORT_REPORT).write_text(
        json.dumps({"delta_passed": version % 2 == 1})
    )
    for name in (cp.L0_MAE_CKPT, cp.HMT_INT8_ONNX, cp.HMT_FP32_ONNX):
        (path / name).write_text(str(version))
    return path


def promote(version: int):
    with cp.checkpoint_candidate(USER) as (inputs, publish):
        inputs.pin(USER, ["2026-05-01"])
        stage(version)
        return Path(publish()["hmt_checkpoint"]).parent


def test_cutover_is_one_replace_and_no_adapter_is_inherited(root, monkeypatch):
    legacy = root / cp.HMT_CKPT
    legacy.write_bytes(b"old")
    (root / f"lora_{USER}.pt").write_bytes(b"old")
    original = os.replace
    observed = []

    def observe(src, dst):
        if Path(dst) == root / cp.CURRENT:
            observed.append(Context().run(cp.user_ckpt_dir, USER))
            original(src, dst)
            observed.append(Context().run(cp.user_ckpt_dir, USER))
            return
        original(src, dst)

    monkeypatch.setattr(os, "replace", observe)
    active = promote(1)
    assert observed == [root, active]
    assert legacy.read_bytes() == b"old"
    assert not cp.lora_adapter_path(USER).exists()
    assert not cp.model_exists(OTHER)
    assert cp.bundle_vocab(active).decode(4) == "cluster-1"
    assert cp.int8_is_servable(USER)
    assert (active / cp.HMT_INT8_ONNX).read_text() == "1"


def test_failed_pointer_commit_keeps_prior_generation_and_adapter(root, monkeypatch):
    prior = promote(1)
    cp.lora_adapter_path(USER).write_bytes(b"prior")
    original = os.replace

    def fail(src, dst):
        if Path(dst) == root / cp.CURRENT:
            raise OSError("interrupted pointer replacement")
        original(src, dst)

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError, match="interrupted"):
        promote(2)
    assert cp.user_ckpt_dir(USER) == prior
    assert cp.lora_adapter_path(USER).read_bytes() == b"prior"
    assert cp.int8_is_servable(USER)
    assert not list(root.glob(".candidate-*"))


@pytest.mark.parametrize(
    "bad", ["vocab", "bind", "temperature", "graph", "gate", "adapter"]
)
def test_inconsistent_candidates_never_publish(root, bad):
    first = promote(1)
    with pytest.raises(ValueError), cp.checkpoint_candidate(USER) as (inputs, publish):
        inputs.pin(USER, ["2026-05-01"])
        path = stage(2)
        if bad == "vocab":
            (path / cp.L1_VOCAB).unlink()
        elif bad == "bind":
            cp.save_candidate_vocab(path, _make_vocab([*_SPECIAL, "different"]))
        elif bad == "temperature":
            (path / "calibration_report.json").write_text('{"temperature": 2.1}')
        elif bad == "graph":
            (path / cp.HMT_FP32_ONNX).write_bytes(b"")
        elif bad == "gate":
            (path / cp.ONNX_EXPORT_REPORT).write_text('{"delta_passed":"true"}')
        else:
            (path / f"lora_{USER}.pt").write_bytes(b"old")
        publish()
    assert cp.user_ckpt_dir(USER) == first


def test_stale_builder_cannot_replace_a_new_generation(root):
    with cp.checkpoint_candidate(USER) as (inputs, publish):
        inputs.pin(USER, ["2026-05-01"])
        stage(1)
        winner = Context().run(promote, 2)
        with pytest.raises(RuntimeError, match="already published"):
            publish()
    assert cp.user_ckpt_dir(USER) == winner


def test_pinned_reader_sees_one_generation_through_cleanup(root):
    unrelated = root / "notes"
    unrelated.write_text("preserve")
    first = promote(1)
    with cp.checkpoint_snapshot(USER):
        second = Context().run(promote, 2)
        third = Context().run(promote, 3)
        assert cp.user_ckpt_dir(USER) == first
        assert (first / cp.HMT_FP32_ONNX).read_text() == "1"
        assert cp.int8_is_servable(USER)
        assert cp.bundle_vocab(first).decode(4) == "cluster-1"
    assert cp.user_ckpt_dir(USER) == third
    fourth = promote(4)
    assert not first.exists() and not second.exists()
    assert third.exists() and fourth.exists()
    assert unrelated.read_text() == "preserve"


def test_generation_reload_uses_matching_vocab_and_temperature_without_live_db(
    root, monkeypatch
):
    first = promote(1)

    def load(self):
        directory = cp.user_ckpt_dir(USER)
        self._session_path = directory / cp.HMT_FP32_ONNX
        self._session_mtime = self._session_path.stat().st_mtime
        return self._session_path.read_text()

    monkeypatch.setattr(ie.InferenceEngine, "_load_session", load)
    monkeypatch.setattr(ie.InferenceEngine, "_load_l1_display_names", lambda _: {})
    monkeypatch.setattr(ie.InferenceEngine, "_load_l1_l0", lambda _: {})
    monkeypatch.setattr(
        ie, "build_l1_vocab", Mock(side_effect=AssertionError("live vocab"))
    )
    engine = ie.InferenceEngine(USER)
    assert engine._session_path.parent == first
    next_dir = promote(2)
    os.utime(next_dir / cp.HMT_FP32_ONNX, (1, 1))
    engine._reload_if_model_changed()
    assert engine._session == "2" and engine._temp == 2
    assert engine._l1_vocab.decode(4) == "cluster-2"
    assert not cp.int8_is_servable(USER)
    broken = promote(3)
    (broken / cp.HMT_CALIBRATED).write_bytes(b"corrupt")
    engine._reload_if_model_changed()
    assert engine._session == "2" and engine._temp == 2
    assert engine._l1_vocab.decode(4) == "cluster-2"


def test_new_adapters_require_metadata(root):
    path = root / "adapter.pt"
    torch.save({"adapter": {}}, path)
    with pytest.raises(AdapterMismatch, match="metadata"):
        lora.load_adapter(
            Mock(), path, expect={"base_digest": "different"}, require_metadata=True
        )


def test_marker_cannot_escape_user_directory(root):
    (root / cp.CURRENT).write_text("../" + OTHER)
    with pytest.raises(ValueError):
        cp.user_ckpt_dir(USER)


def test_cleanup_leaves_manual_files_in_older_generations_untouched(root):
    manual = promote(1) / "manual-note.txt"
    manual.write_text("preserve")
    promote(2)
    promote(3)
    assert manual.read_text() == "preserve"


def test_cutover_during_session_load_never_rebinds_the_temperature(root, monkeypatch):
    first = promote(1)

    def load(self):
        self._session_path = cp.user_ckpt_dir(USER) / cp.HMT_FP32_ONNX
        self._session_mtime = self._session_path.stat().st_mtime
        Context().run(promote, 2)
        assert cp.int8_is_servable(USER)
        return self._session_path.read_text()

    monkeypatch.setattr(ie.InferenceEngine, "_load_session", load)
    monkeypatch.setattr(ie.InferenceEngine, "_load_l1_display_names", lambda _: {})
    monkeypatch.setattr(ie.InferenceEngine, "_load_l1_l0", lambda _: {})
    engine = ie.InferenceEngine(USER)
    assert engine._session_path.parent == first
    assert engine._session == "1" and engine._temp == 1
    assert engine._l1_vocab.decode(4) == "cluster-1"
    assert cp.user_ckpt_dir(USER) != first
    assert not cp.int8_is_servable(USER)


@pytest.mark.parametrize("status", ["unpinned", "rewritten", "queued", "unavailable"])
def test_invalid_sources_keep_previous_model_and_adapter(root, monkeypatch, status):
    previous = promote(1)
    cp.lora_adapter_path(USER).write_bytes(b"previous")
    with cp.checkpoint_candidate(USER) as (inputs, publish):
        if status != "unpinned":
            inputs.pin(USER, ["2026-05-01"])
        stage(2)

        def after_fit(_, days):
            if status == "unavailable":
                raise RuntimeError("eligibility unavailable")
            return dict.fromkeys(days, b"v2") if status == "rewritten" else {}

        monkeypatch.setattr(training_inputs, "_versions", after_fit)
        with pytest.raises(
            RuntimeError
            if status == "unavailable"
            else training_inputs.TrainingInputsChanged
        ):
            publish()
    assert cp.user_ckpt_dir(USER) == previous
    assert cp.lora_adapter_path(USER).read_bytes() == b"previous"
    assert not list(root.glob(".candidate-*"))
    assert list(root.glob(".bundle-*")) == [previous]
