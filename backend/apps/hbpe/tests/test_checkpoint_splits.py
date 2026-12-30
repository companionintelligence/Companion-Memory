"""Synthetic date lists and metadata only. No database or trained model required."""

from datetime import date, timedelta

import pytest
import torch

from ci.hbpe.model import calibration, checkpoints, dataset, onnx_export, trainer
from ci.hbpe.pipeline import bootstrap, token_rollup


def _days(n):
    return [(date(2025, 1, 6) + timedelta(days=i)).isoformat() for i in range(n)]


@pytest.mark.parametrize("n", [16, 17, 18, 19, 20, 21, 90])
def test_chronological_split_always_leaves_training_days(monkeypatch, n):
    dates = _days(n)
    monkeypatch.setattr(dataset, "_fetch_dates", lambda _: dates[::-1] + dates[:2])
    split = dataset.make_splits("u")
    assert split == dataset.make_splits("u")
    assert split["train"] and split["val"]
    assert split["test"] == dates[-14:]
    assert split["train"] + split["val"] + split["test"] == dates


def test_insufficient_distinct_days(monkeypatch):
    monkeypatch.setattr(dataset, "_fetch_dates", lambda _: _days(15) * 2)
    with pytest.raises(ValueError, match="Need at least 16"):
        dataset.make_splits("u")


def test_require_complete_training_only_rollups():
    days = _days(21)
    for tier, heldout in (
        ("weekly_weekday", 11),
        ("weekly_weekend", 13),
        ("prior_year", 20),
    ):
        day = {"date": days[7], "tier": tier}
        assert bootstrap._rollup_in_training(day, set(days))
        assert not bootstrap._rollup_in_training(day, set(days) - {days[heldout]})
    assert not bootstrap._rollup_in_training({"tier": "unknown"}, set(days))


@pytest.mark.asyncio
async def test_bootstrap_keeps_candidate_dates_after_more_history_arrives(
    monkeypatch, tmp_path
):
    observed = _days(90)
    monkeypatch.setattr(dataset, "_fetch_dates", lambda _: observed)
    monkeypatch.setattr(checkpoints, "user_ckpt_dir", lambda _: tmp_path)
    expected = dataset.make_splits("u")

    def rollup(day):
        return {"tier": "weekly_weekday", "date": day, "tokens": []}

    # The second week starts in training but ends in validation.
    assert observed[63] in expected["train"] and observed[67] in expected["val"]
    monkeypatch.setattr(
        token_rollup,
        "fetch_rollup_days",
        lambda _: [rollup(observed[0]), rollup(observed[63])],
    )
    stages = []

    def save(user_id, train, val, *, test_dates):
        assert user_id == "u" and len(train.extra_sequences) == 1
        metadata = dataset.split_metadata(train, val, test_dates)
        stages.append(dataset.checkpoint_splits(metadata))
        path = tmp_path / checkpoints.HMT_CKPT
        torch.save(metadata, path)
        return path

    monkeypatch.setattr(trainer, "train_l0_mae", save)
    monkeypatch.setattr(trainer, "train_hmt_joint", save)
    from ci.hbpe.model import training_inputs

    monkeypatch.setattr(
        training_inputs, "_versions", lambda _, days: dict.fromkeys(days, b"v1")
    )
    inputs = training_inputs.TrainingInputs("u")
    await bootstrap.train_hmt_model("u", inputs)
    inputs.verify("u")
    assert stages == [expected, expected]

    observed[:] = _days(120)
    assert dataset.make_splits("u") != expected
    monkeypatch.setattr(
        dataset, "_fetch_dates", lambda _: pytest.fail("resampled after training")
    )
    seen = []
    monkeypatch.setattr(calibration, "calibrate", lambda _, val: seen.append(val.dates))

    def export(_, val, test):
        seen.extend([val.dates, test.dates])
        return {"fp32_size_mb": 1, "int8_size_mb": 1, "l0_acc_int8": 0}

    monkeypatch.setattr(onnx_export, "export_and_quantize", export)
    await bootstrap.calibrate_and_export_onnx("u")
    assert seen == [expected["val"], expected["val"], expected["test"]]


@pytest.mark.parametrize(
    "manifest",
    [
        None,
        {},
        {"version": 1, "train": []},
        {"version": 1, "train": _days(1), "val": _days(1), "test": _days(16)[2:]},
    ],
)
def test_legacy_or_invalid_manifest_never_invents_a_holdout(manifest):
    with pytest.raises(ValueError):
        dataset.checkpoint_splits({"split_manifest": manifest})


def test_calibration_refuses_training_dates_before_computing_logits(
    monkeypatch, tmp_path
):
    dates = _days(16)
    manifest = {"version": 1, "train": dates[:1], "val": dates[1:2], "test": dates[2:]}
    torch.save({"split_manifest": manifest}, tmp_path / checkpoints.HMT_CKPT)
    monkeypatch.setattr(calibration, "user_ckpt_dir", lambda _: tmp_path)
    with pytest.raises(ValueError, match="validation split"):
        calibration.calibrate("u", dataset.TokenStreamDataset("u", dates[:1]), "cpu")


def test_both_trainers_persist_the_same_manifest_without_running_epochs(
    monkeypatch, tmp_path
):
    from unittest.mock import Mock

    # Exercise the real checkpoint writers, replacing models, losses, and optimizer.
    monkeypatch.setattr(trainer, "user_ckpt_dir", lambda *a, **kw: tmp_path)
    monkeypatch.setattr(trainer, "write_architecture_stamp", Mock())
    monkeypatch.setattr(trainer, "_note_train_progress", Mock())
    monkeypatch.setattr(trainer, "seed_everything", Mock())
    monkeypatch.setattr(trainer, "N_EPOCHS", 1)
    monkeypatch.setattr(trainer, "build_l1_vocab", Mock(return_value=[]))
    monkeypatch.setattr(trainer, "l1_vocab_fingerprint", Mock(return_value="test"))
    for model in ("HMTModel", "L0MAEModel"):
        monkeypatch.setattr(trainer, model, lambda **kwargs: torch.nn.Identity())
    for name in ("AdamW", "CosineAnnealingLR"):
        monkeypatch.setattr(trainer, name, Mock())
    for name in ("_run_epoch", "_run_joint_epoch"):
        monkeypatch.setattr(trainer, name, Mock(return_value=0.5))

    dates = _days(16)
    train = dataset.TokenStreamDataset("u", dates[:1])
    val = dataset.TokenStreamDataset("u", dates[1:2])
    for save in (trainer.train_l0_mae, trainer.train_hmt_joint):
        path = save("u", train, val, device="cpu", test_dates=dates[2:])
        metadata = torch.load(path, weights_only=True)
        assert dataset.checkpoint_splits(metadata) == {
            "train": dates[:1],
            "val": dates[1:2],
            "test": dates[2:],
        }
    with pytest.raises(ValueError, match="Pretraining split"):
        trainer.train_hmt_joint("u", train, val, device="cpu", test_dates=_days(17)[3:])
