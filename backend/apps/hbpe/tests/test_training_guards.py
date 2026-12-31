"""Sparse and failed runs must not silently promote a model. Synthetic data only."""

import asyncio
import json
import sys
from unittest.mock import AsyncMock, Mock

import numpy as np
import pytest
import torch

from ci.hbpe import functions
from ci.hbpe.model import calibration, checkpoints, dataset, onnx_export, trainer
from ci.hbpe.model.dataset import InsufficientTrainingData
from ci.hbpe.model.vocab import build_l0_vocab
from ci.hbpe.pipeline import bootstrap, nightly_runner

L0 = {"level": "L0", "bucket_idx": 2, "token_id": "WORK"}
L1 = {"level": "L1", "bucket_idx": 2, "token_id": "EXERCISE"}
RETIRED = dict(L1, token_id="inactive-cluster")
SOD = {"level": "SOD", "bucket_idx": 0, "token_id": "SOD"}
VOCAB = build_l0_vocab()


@pytest.mark.parametrize("training", [True, False])
def test_empty_epochs_are_not_perfect_losses(training):
    model = torch.nn.Identity()  # never called
    with pytest.raises(InsufficientTrainingData, match="MAE"):
        trainer._run_epoch(model, [[], [SOD], [L1]], VOCAB, "cpu", None, training)
    with pytest.raises(InsufficientTrainingData, match="HMT"):
        trainer._run_joint_epoch(
            model, [[L0], [L0, RETIRED], [SOD, L1]], VOCAB, VOCAB, "cpu", None, training
        )


def test_mean_is_over_real_batches_and_rejects_nonfinite_values():
    logits = torch.zeros(1, 2, len(VOCAB))
    model = Mock(return_value=(logits, logits))
    days = [[L0], [L0, RETIRED], [L0, L1]]
    args = (model, days, VOCAB, VOCAB, "cpu", None, False)
    loss = trainer._run_joint_epoch(*args)
    assert loss > 0 and model.call_count == 1
    logits.fill_(float("nan"))
    with pytest.raises(FloatingPointError):
        trainer._run_joint_epoch(*args)


@pytest.mark.parametrize("fail", [True, False])
def test_best_joint_epoch_is_only_published_after_training(monkeypatch, tmp_path, fail):
    path = tmp_path / checkpoints.HMT_CKPT
    path.write_bytes(b"previous")
    model = torch.nn.Linear(1, 1)
    stamp = Mock()
    monkeypatch.setattr(trainer, "user_ckpt_dir", lambda *a, **kw: tmp_path)
    monkeypatch.setattr(trainer, "write_architecture_stamp", stamp)
    monkeypatch.setattr(trainer, "_note_train_progress", Mock())
    monkeypatch.setattr(trainer, "seed_everything", Mock())
    monkeypatch.setattr(trainer, "N_EPOCHS", 2)
    monkeypatch.setattr(trainer, "build_l1_vocab", Mock(return_value=VOCAB))
    monkeypatch.setattr(trainer, "HMTModel", Mock(return_value=model))
    monkeypatch.setattr(trainer, "AdamW", Mock())
    monkeypatch.setattr(trainer, "CosineAnnealingLR", Mock())
    losses = iter([0.4, 0.3, 0.2, 0.5])

    def run_epoch(*args, **kwargs):
        assert path.read_bytes() == b"previous"
        loss = next(losses)
        if loss == 0.5 and fail:
            raise InsufficientTrainingData("lost usable validation targets")
        with torch.no_grad():
            model.weight.fill_(loss)
        return loss

    monkeypatch.setattr(trainer, "_run_joint_epoch", run_epoch)
    data = dataset.TokenStreamDataset("u", [], [[L0, L1]])
    if fail:
        with pytest.raises(InsufficientTrainingData):
            trainer.train_hmt_joint("u", data, data, device="cpu")
        assert path.read_bytes() == b"previous"
        stamp.assert_not_called()
    else:
        trainer.train_hmt_joint("u", data, data, device="cpu")
        best = torch.load(path, weights_only=True)
        assert best["epoch"] == 1
        assert best["model_state"]["weight"].item() == pytest.approx(0.3)
        stamp.assert_called_once_with("u")


@pytest.mark.parametrize(
    "measure", [calibration._measure_ece, calibration._compute_nll]
)
def test_empty_calibration_is_not_a_zero_error(measure):
    with pytest.raises(InsufficientTrainingData):
        measure(torch.nn.Identity(), [[L0]], VOCAB, VOCAB, "cpu", 1.0)


def test_onnx_holdout_labels_stay_paired_when_days_are_filtered():
    batches = onnx_export._build_ort_batches(
        [[L0], [L0, RETIRED], [SOD, L0, L1]], VOCAB, VOCAB
    )
    assert len(batches) == 1
    logits = np.zeros((1, 3, len(VOCAB)))
    logits[0, 1, VOCAB.encode("WORK")] = 1
    session = Mock()
    session.run.return_value = [logits]
    assert onnx_export._ort_l0_top1(session, batches) == 1
    with pytest.raises(InsufficientTrainingData):
        onnx_export._ort_l0_top1(session, [])
    logits[0, 1, 0] = np.nan
    with pytest.raises(FloatingPointError):
        onnx_export._ort_l0_top1(session, batches)


@pytest.mark.parametrize("empty", ["val", "test", None])
def test_failed_exports_preserve_served_graphs(monkeypatch, tmp_path, empty):
    names = [
        checkpoints.HMT_FP32_ONNX,
        checkpoints.HMT_INT8_ONNX,
        checkpoints.ONNX_EXPORT_REPORT,
    ]
    for name in names:
        (tmp_path / name).write_bytes(b"previous")
    monkeypatch.setattr(onnx_export, "user_ckpt_dir", lambda *a, **kw: tmp_path)
    monkeypatch.setattr(onnx_export, "build_l1_vocab", Mock(return_value=VOCAB))
    stamp = Mock()
    monkeypatch.setattr(onnx_export, "write_architecture_stamp", stamp)

    def partial(*args):
        (args[-1] / checkpoints.HMT_FP32_ONNX).write_bytes(b"partial")
        raise RuntimeError("quantization failed")

    monkeypatch.setattr(onnx_export, "_export_candidate", partial)
    val = [[L0]] if empty == "val" else [[L0, L1]]
    test = [[L0, RETIRED]] if empty == "test" else [[L0, L1]]
    with pytest.raises(InsufficientTrainingData if empty else RuntimeError):
        onnx_export.export_and_quantize("u", val, test)
    assert {p.name: p.read_bytes() for p in tmp_path.iterdir()} == {
        k: b"previous" for k in names
    }
    stamp.assert_not_called()


@pytest.mark.asyncio
async def test_short_history_skips_before_training(monkeypatch):
    monkeypatch.setattr(dataset, "_fetch_dates", lambda _: [])
    from ci.hbpe.model.training_inputs import TrainingInputs

    result = await bootstrap.train_hmt_model("u", TrainingInputs("u"))
    assert result["skipped"] and result["reason"] == "no_training_data"


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="A rebuild locks the folder of the model with flock, which Windows has no "
    "call for. The service runs in a Linux container; Linux CI runs this test.",
)
@pytest.mark.asyncio
@pytest.mark.parametrize("pipeline", [functions.nightly, functions.bootstrap])
@pytest.mark.parametrize(
    ("fail", "skip"),
    [
        ("train", True),
        ("train", False),
        ("export", True),
        ("export", False),
        (None, False),
    ],
)
async def test_failed_steps_block_only_their_dependents(
    monkeypatch, tmp_path, pipeline, fail, skip
):
    user = "00000000-0000-0000-0000-000000000001"
    monkeypatch.setattr(checkpoints.settings, "models_dir", str(tmp_path))
    live = checkpoints.user_ckpt_dir(user, create=True)
    (live / checkpoints.HMT_CKPT).write_bytes(b"previous")
    (live / checkpoints.ARCH_STAMP).write_bytes(b"previous")
    for name in (
        "label_unlabeled",
        "label_summary_tokens",
        "l1_stale_sweep",
        "l2_stale_sweep",
        "lora_fine_tune",
        "backfill_actuals",
        "recurrence_profile",
        "drift_detection",
        "cache_invalidation",
    ):
        monkeypatch.setattr(nightly_runner, name, AsyncMock(return_value={}))
    monkeypatch.setattr(
        nightly_runner, "needs_bootstrap", AsyncMock(return_value={"needs": True})
    )
    monkeypatch.setattr(
        bootstrap, "serialize_token_stream", AsyncMock(return_value={"rows": 10})
    )

    from ci.hbpe.model import training_inputs

    monkeypatch.setattr(
        training_inputs, "_versions", lambda _, days: dict.fromkeys(days, b"v1")
    )

    async def train_step(user_id, inputs):
        await asyncio.to_thread(inputs.pin, user_id, ["2026-05-01"])
        # Both real workers use to_thread. Only their writes should be staged.
        source = await asyncio.to_thread(checkpoints.user_ckpt_dir, user_id)
        assert source != live
        checkpoints.write_architecture_stamp(user_id)
        checkpoints.save_candidate_vocab(source, VOCAB)
        (source / checkpoints.L0_MAE_CKPT).write_bytes(b"candidate")
        torch.save(
            {
                "architecture": checkpoints.architecture_fingerprint(),
                "l1_vocab_fingerprint": checkpoints.l1_vocab_fingerprint(VOCAB),
                "l1_vocab_size": len(VOCAB),
            },
            source / checkpoints.HMT_CKPT,
        )
        return {"hmt_checkpoint": str(source / checkpoints.HMT_CKPT)}

    async def export_step(user_id):
        source = await asyncio.to_thread(checkpoints.user_ckpt_dir, user_id)
        ckpt = torch.load(source / checkpoints.HMT_CKPT, weights_only=True)
        torch.save({**ckpt, "temperature": 1.0}, source / checkpoints.HMT_CALIBRATED)
        (source / "calibration_report.json").write_text('{"temperature": 1.0}')
        assert (live / checkpoints.HMT_CKPT).read_bytes() == b"previous"
        for name in [
            checkpoints.HMT_INT8_ONNX,
            checkpoints.HMT_FP32_ONNX,
        ]:
            (source / name).write_bytes(b"candidate")
        (source / checkpoints.ONNX_EXPORT_REPORT).write_text(
            json.dumps({"delta_passed": False})
        )
        return {}

    train, export = (
        AsyncMock(side_effect=train_step),
        AsyncMock(side_effect=export_step),
    )
    monkeypatch.setattr(bootstrap, "train_hmt_model", train)
    monkeypatch.setattr(bootstrap, "calibrate_and_export_onnx", export)
    if fail:
        failed = train if fail == "train" else export
        if skip:
            failed.side_effect = None
            failed.return_value = {"skipped": True}
        else:
            failed.side_effect = RuntimeError("failure")

    result = await pipeline(user)
    active = checkpoints.user_ckpt_dir(user)
    assert not list(live.glob(".candidate-*"))
    for name in (checkpoints.HMT_CKPT, checkpoints.ARCH_STAMP):
        assert (live / name).read_bytes() == b"previous"
    if not fail:
        assert active != live
        assert checkpoints.architecture_matches(user)
        assert result["steps"]["train"]["result"]["hmt_checkpoint"] == str(
            active / checkpoints.HMT_CKPT
        )
        assert not checkpoints.int8_is_servable(user)
        report = json.loads((active / checkpoints.ONNX_EXPORT_REPORT).read_text())
        assert report["fp32_path"] == str(active / checkpoints.HMT_FP32_ONNX)
    else:
        assert active == live
        assert not (live / checkpoints.HMT_FP32_ONNX).exists()
    train.assert_awaited_once()
    assert export.await_count == int(fail != "train")
    assert nightly_runner.lora_fine_tune.await_count == int(not fail)
    if fail:
        assert result["steps"][fail]["status"] == ("ok" if skip else "error")
    if pipeline is functions.nightly:
        nightly_runner.backfill_actuals.assert_awaited_once()
        nightly_runner.recurrence_profile.assert_awaited_once()
        nightly_runner.cache_invalidation.assert_awaited_once()
    elif fail and skip:
        assert result["aborted"]
