"""Tests for the headless training export: writer, validator, source read and CLI."""

from __future__ import annotations

import contextlib
import json
import os
import re
import uuid
from collections.abc import Callable, Iterator, Sequence
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from ci.hbpe.buckets import BUCKETS_PER_DAY
from ci.hbpe.config import settings
from ci.hbpe.model import dataset as dataset_mod
from ci.hbpe.model import export_training_dataset as export_mod
from ci.hbpe.model import vocab as vocab_mod
from ci.hbpe.model.export_training_dataset import (
    DATASET_FILENAME,
    MANIFEST_FILENAME,
    TrainingExportError,
    main,
    read_user_sequences,
    validate_training_export,
    write_training_export,
)
from ci.hbpe.model.parallel_trainer import TokenStreamFileDataset
from ci.hbpe.model.train_runner import run_headless_job
from ci.hbpe.tokenizer.vocab_registry import L0_CLASSES

USER_ID = "3f2a9c1e-7b4d-4e8a-9c2f-1d5e6a7b8c9d"
JOB_ID = "job-export-test"


def _day(seed: int) -> list[dict[str, Any]]:
    """A user-day shaped like hbpe.token_stream rows: SOD, L0, L1, then EOD."""
    tokens: list[dict[str, Any]] = [
        {"level": "SOD", "token_id": "SOD", "soft_prob": [1.0], "bucket_idx": 0}
    ]
    for i in range(6):
        tokens.append(
            {
                "level": "L0",
                "token_id": L0_CLASSES[(seed + i) % len(L0_CLASSES)],
                "soft_prob": [0.7],
                "bucket_idx": 4 + 4 * i,
            }
        )
    for j in range(2):
        tokens.append(
            {
                "level": "L1",
                "token_id": str(uuid.UUID(int=seed * 1000 + j + 1)),
                "soft_prob": [0.8125],
                "bucket_idx": 6 + 4 * j,
            }
        )
    tokens.sort(key=lambda t: t["bucket_idx"])
    tokens.append(
        {
            "level": "EOD",
            "token_id": "EOD",
            "soft_prob": [1.0],
            "bucket_idx": BUCKETS_PER_DAY - 1,
        }
    )
    return tokens


def _days(n: int) -> list[list[dict[str, Any]]]:
    return [_day(seed) for seed in range(1, n + 1)]


def _fields(**overrides: Any) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "userId": USER_ID,
        "jobId": JOB_ID,
        "hyperparameters": {"batchSize": 2, "epochs": 1},
        "resourcePolicy": {"devicePreference": "cpu"},
    }
    fields.update(overrides)
    return fields


def _assert_only_export_files(out: Path) -> None:
    assert sorted(p.name for p in out.iterdir()) == [
        DATASET_FILENAME,
        MANIFEST_FILENAME,
    ]


def _staging_leftovers(parent: Path) -> list[str]:
    """Staging and retired directories that a failed or interrupted export left."""
    if not parent.is_dir():
        return []
    return sorted(p.name for p in parent.iterdir() if p.name.startswith(".export-"))


def _assert_nothing_written(out: Path) -> None:
    assert not out.exists()
    assert _staging_leftovers(out.parent) == []


def _load_json(path: Path) -> dict[str, Any]:
    loaded = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(loaded, dict)
    return loaded


def _write_manifest(path: Path, manifest: dict[str, Any]) -> None:
    path.write_text(json.dumps(manifest), encoding="utf-8")


# ── Round trip ────────────────────────────────────────────────────────────────


def test_round_trip_returns_the_same_sequences(tmp_path: Path) -> None:
    days = _days(5)
    export = write_training_export(days, tmp_path / "export", _fields())

    loaded = TokenStreamFileDataset(export.dataset_path)
    assert [loaded[i] for i in range(len(loaded))] == days

    lines = export.dataset_path.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 5
    assert all(isinstance(json.loads(line), list) for line in lines)
    assert export.dataset_path.read_bytes().isascii()

    manifest = _load_json(export.manifest_path)
    assert manifest["userId"] == USER_ID
    assert manifest["jobId"] == JOB_ID
    assert manifest["hyperparameters"] == {
        "batchSize": 2,
        "epochs": 1,
        "learningRate": 1e-4,
    }
    assert manifest["resourcePolicy"] == {"devicePreference": "cpu"}
    assert manifest["dataset"]["valFraction"] == 0.15
    assert manifest["dataset"]["days"] == 5
    assert manifest["dataset"]["tokens"] == sum(len(d) for d in days)

    assert export.days == 5
    assert export.tokens == sum(len(d) for d in days)
    assert export.user_id == USER_ID
    assert export.job_id == JOB_ID
    assert validate_training_export(export.manifest_path, export.dataset_path) == export
    _assert_only_export_files(export.manifest_path.parent)


def test_caller_fields_pass_through_and_defaults_fill_in(tmp_path: Path) -> None:
    export = write_training_export(
        _days(4),
        tmp_path / "export",
        _fields(source={"table": "hbpe.token_stream", "since": "2026-10-01"}),
    )
    manifest = _load_json(export.manifest_path)
    assert manifest["source"] == {"table": "hbpe.token_stream", "since": "2026-10-01"}
    assert manifest["resourcePolicy"] == {"devicePreference": "cpu"}


def test_omitted_manifest_fields_take_the_runner_defaults(tmp_path: Path) -> None:
    export = write_training_export(
        _days(4), tmp_path / "export", {"userId": USER_ID, "jobId": JOB_ID}
    )
    manifest = _load_json(export.manifest_path)
    # The values run_headless_job uses when a manifest leaves these out.
    assert manifest["hyperparameters"] == {
        "batchSize": 16,
        "epochs": 50,
        "learningRate": 1e-4,
    }
    assert manifest["resourcePolicy"] == {"devicePreference": "auto"}
    assert manifest["dataset"]["valFraction"] == 0.15


# Generic training-jobs v1, independent of Hub's live submission API.
# Exact nesting and values matter: checking just the four identity fields
# would miss a writable mount or unsupported placement.
@pytest.mark.parametrize(
    ("device", "placement", "images"),
    [
        ("auto", "any", ["cpu", "cuda", "rocm"]),
        ("cpu", "cpu", ["cpu"]),
        ("cuda", "gpu", ["cuda"]),
        ("cuda:1", "gpu", ["cuda"]),
    ],
)
def test_exported_manifest_matches_hub_training_job_contract(
    tmp_path: Path, device: str, placement: str, images: list[str]
) -> None:
    export = write_training_export(
        _days(4),
        tmp_path / "export",
        _fields(resourcePolicy={"devicePreference": device}),
    )
    manifest = _load_json(export.manifest_path)
    assert manifest["userId"] == USER_ID
    assert manifest["resourcePolicy"]["devicePreference"] == device
    expected = {
        "version": 1,
        "kind": "hbpe.train",
        "subject": USER_ID,
        "steps": [{"name": "train", "onFailure": "stop", "etaSeconds": 2700}],
        "resources": {
            "device": placement,
            "images": images,
            "minMemoryMb": 4096,
            "framework": "pytorch",
        },
        "trigger": {"onEvent": "hbpe.train.requested"},
        "yieldToInference": {"mode": "yield", "maxWaitSeconds": 600},
        "data": {
            "mounts": [
                {
                    "name": "token-stream",
                    "path": f"/data/memory/hbpe/{USER_ID}",
                    "mode": "ro",
                }
            ],
            "network": "none",
            "allowRemoteOffload": False,
        },
        "artifacts": {
            "dir": f"/data/models/hmt/users/{USER_ID}/exports",
            "compatibility": {"architecture": "256x6h8ff1024"},
            "keepVersions": 3,
        },
        "timeoutSeconds": 14400,
    }
    assert {key: manifest[key] for key in expected} == expected
    assert "evalGate" not in manifest
    assert "dataPath" not in manifest["dataset"]
    assert str(tmp_path) not in json.dumps(manifest)
    assert validate_training_export(export.manifest_path, export.dataset_path) == export


def test_mps_is_runner_only_and_rejects_an_incompatible_declaration(
    tmp_path: Path,
) -> None:
    fields = _fields(resourcePolicy={"devicePreference": "mps"})
    export = write_training_export(_days(4), tmp_path / "export", fields)
    manifest = _load_json(export.manifest_path)
    assert manifest["resourcePolicy"]["devicePreference"] == "mps"
    assert "resources" not in manifest
    assert "kind" not in manifest
    assert validate_training_export(export.manifest_path, export.dataset_path) == export
    with pytest.raises(TrainingExportError, match="MPS"):
        write_training_export(_days(4), tmp_path / "other", {**fields, "version": 1})
    _assert_nothing_written(tmp_path / "other")


OTHER_USER_ID = "a6f6e148-77c0-4ed8-852a-c9c33187c876"


def test_overwrite_cannot_cross_subjects(tmp_path: Path) -> None:
    out = tmp_path / "export"
    first = write_training_export(_days(4), out, _fields())
    with pytest.raises(TrainingExportError, match="different userId"):
        write_training_export(
            _days(5), out, _fields(userId=OTHER_USER_ID), overwrite=True
        )
    assert validate_training_export(first.manifest_path, first.dataset_path) == first
    assert _staging_leftovers(tmp_path) == []


@pytest.mark.parametrize(
    ("key", "unsafe"),
    [
        ("subject", OTHER_USER_ID),
        ("source", {"userId": OTHER_USER_ID}),
        ("dataset", {"user_id": OTHER_USER_ID}),
        ("dataset", {"dataPath": "/tmp/unscoped"}),
        ("resourcePolicy", {"devicePreference": "cpu", "allowRemoteOffload": True}),
        ("version", True),
        ("kind", "hbpe.nightly"),
        ("steps", []),
        ("trigger", {"cron": "0 3 * * *"}),
        ("resources", {"images": ["cuda"], "device": "gpu"}),
        ("data", {"mounts": [{"name": "all", "path": "/", "mode": "ro"}]}),
        ("artifacts", {"dir": f"/data/models/hmt/users/{OTHER_USER_ID}"}),
        ("yieldToInference", {"mode": "ignore"}),
        ("timeoutSeconds", 0),
        ("evalGate", {"metric": "unsupported", "higherIsBetter": True}),
    ],
)
def test_writer_refuses_conflicting_scope_or_declaration(
    tmp_path: Path, key: str, unsafe: Any
) -> None:
    out = tmp_path / "export"
    with pytest.raises(TrainingExportError, match=key):
        write_training_export(_days(4), out, _fields(**{key: unsafe}))
    _assert_nothing_written(out)


# ── Manifest validation ───────────────────────────────────────────────────────


def _set(path: tuple[str, ...], value: Any) -> Callable[[dict[str, Any]], None]:
    def mutate(manifest: dict[str, Any]) -> None:
        target = manifest
        for key in path[:-1]:
            target = target[key]
        target[path[-1]] = value

    return mutate


def _drop(*path: str) -> Callable[[dict[str, Any]], None]:
    def mutate(manifest: dict[str, Any]) -> None:
        target = manifest
        for key in path[:-1]:
            target = target[key]
        del target[path[-1]]

    return mutate


MANIFEST_FAILURES = [
    *[
        pytest.param(_drop(key), key, id=f"missing-{key}")
        for key in (
            "version",
            "kind",
            "subject",
            "steps",
            "resources",
            "trigger",
            "data",
            "artifacts",
            "yieldToInference",
            "timeoutSeconds",
        )
    ],
    pytest.param(_set(("userId",), OTHER_USER_ID), "subject", id="owner-mismatch"),
    pytest.param(_set(("subject",), OTHER_USER_ID), "subject", id="subject-mismatch"),
    pytest.param(_set(("data", "network"), "bridge"), "data", id="network"),
    pytest.param(_set(("data", "allowRemoteOffload"), True), "data", id="remote"),
    pytest.param(_set(("data", "allowRemoteOffload"), 0), "data", id="remote-int"),
    pytest.param(
        _set(
            ("data", "mounts"),
            [
                {
                    "name": "token-stream",
                    "path": f"/data/memory/hbpe/{USER_ID}",
                    "mode": "rw",
                }
            ],
        ),
        "data",
        id="mount-rw",
    ),
    pytest.param(
        _set(
            ("data", "mounts"),
            [
                {
                    "name": "token-stream",
                    "path": f"/data/memory/hbpe/{OTHER_USER_ID}",
                    "mode": "ro",
                }
            ],
        ),
        "data",
        id="mount-user",
    ),
    pytest.param(
        _set(("artifacts", "dir"), f"/data/memory/hbpe/{USER_ID}/models"),
        "artifacts",
        id="write-into-input",
    ),
    pytest.param(_set(("resources", "device"), "gpu"), "resources", id="gpu-on-cpu"),
    pytest.param(
        _set(("resourcePolicy", "devicePreference"), "mps"), "MPS", id="mps-downgrade"
    ),
    pytest.param(_drop("userId"), "userId", id="missing-userId"),
    pytest.param(_set(("userId",), USER_ID.upper()), "userId", id="uppercase-userId"),
    pytest.param(_set(("userId",), "headless-user"), "userId", id="non-uuid-userId"),
    pytest.param(_set(("jobId",), "   "), "jobId", id="blank-jobId"),
    pytest.param(_drop("hyperparameters"), "hyperparameters", id="no-hyperparameters"),
    pytest.param(
        _set(("hyperparameters", "batchSize"), 0), "batchSize", id="batchSize-zero"
    ),
    pytest.param(
        _set(("hyperparameters", "batchSize"), "16"), "batchSize", id="batchSize-str"
    ),
    pytest.param(
        _set(("hyperparameters", "batchSize"), True), "batchSize", id="batchSize-bool"
    ),
    pytest.param(_set(("hyperparameters", "epochs"), 0), "epochs", id="epochs-zero"),
    pytest.param(
        _set(("hyperparameters", "learningRate"), 0),
        "learningRate",
        id="learningRate-zero",
    ),
    pytest.param(
        _set(("hyperparameters", "learningRate"), float("nan")),
        "learningRate",
        id="learningRate-nan",
    ),
    pytest.param(
        _set(("resourcePolicy", "devicePreference"), "tpu"),
        "devicePreference",
        id="unknown-device",
    ),
    pytest.param(
        _set(("resourcePolicy", "devicePreference"), "cpu\n"),
        "devicePreference",
        id="device-trailing-newline",
    ),
    pytest.param(
        _set(("resourcePolicy", "devicePreference"), "cuda:0\n"),
        "devicePreference",
        id="cuda-trailing-newline",
    ),
    pytest.param(
        _set(("resourcePolicy", "devicePreference"), "cuda:"),
        "devicePreference",
        id="cuda-without-index",
    ),
    pytest.param(_set(("dataset", "valFraction"), 0), "valFraction", id="val-zero"),
    pytest.param(_set(("dataset", "valFraction"), 1.0), "valFraction", id="val-one"),
    pytest.param(
        _set(("dataset", "valFraction"), 1.5), "valFraction", id="val-above-one"
    ),
]


@pytest.mark.parametrize(("mutate", "fragment"), MANIFEST_FAILURES)
def test_validator_rejects_bad_manifest_fields(
    tmp_path: Path, mutate: Callable[[dict[str, Any]], None], fragment: str
) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    manifest = _load_json(export.manifest_path)
    mutate(manifest)
    _write_manifest(export.manifest_path, manifest)

    with pytest.raises(TrainingExportError, match=fragment):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_rejects_a_manifest_that_is_not_an_object(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    export.manifest_path.write_text("[]", encoding="utf-8")
    with pytest.raises(TrainingExportError, match="JSON object"):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_rejects_a_manifest_that_is_not_json(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    export.manifest_path.write_text("{not json", encoding="utf-8")
    with pytest.raises(TrainingExportError, match="not valid JSON"):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_rejects_a_dataset_changed_after_export(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    lines = export.dataset_path.read_text(encoding="utf-8").splitlines()
    first = json.loads(lines[0])
    first[1]["bucket_idx"] += 1
    lines[0] = json.dumps(first, separators=(",", ":"))
    export.dataset_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    with pytest.raises(TrainingExportError, match="sha256"):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_rejects_a_dataset_under_the_runner_minimum(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    export.dataset_path.write_text(
        "".join(json.dumps(day) + "\n" for day in _days(3)), encoding="utf-8"
    )
    manifest = _load_json(export.manifest_path)
    for key in ("sha256", "days", "tokens"):
        del manifest["dataset"][key]
    _write_manifest(export.manifest_path, manifest)

    with pytest.raises(TrainingExportError, match="at least 4"):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_checks_every_day_in_a_hand_written_dataset(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    days = _days(4)
    days[2][3]["level"] = "BOGUS"
    export.dataset_path.write_text(
        "".join(json.dumps(day) + "\n" for day in days), encoding="utf-8"
    )
    manifest = _load_json(export.manifest_path)
    for key in ("sha256", "days", "tokens"):
        del manifest["dataset"][key]
    _write_manifest(export.manifest_path, manifest)

    with pytest.raises(TrainingExportError, match="level"):
        validate_training_export(export.manifest_path, export.dataset_path)


def test_validator_reports_a_missing_dataset(tmp_path: Path) -> None:
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    with pytest.raises(TrainingExportError, match="dataset not found"):
        validate_training_export(export.manifest_path, tmp_path / "absent.jsonl")


# ── Writer refusals (nothing is left behind) ──────────────────────────────────


def test_writer_refuses_fewer_days_than_the_runner_needs(tmp_path: Path) -> None:
    out = tmp_path / "export"
    with pytest.raises(TrainingExportError, match="at least 4"):
        write_training_export(_days(3), out, _fields())
    assert not out.exists()


def _mutated(mutate: Callable[[list[Any]], object]) -> list[Any]:
    # Invalid shapes (including non-list days) are deliberate in these fixtures.
    days: list[Any] = _days(4)
    mutate(days)
    return days


BAD_DAYS = [
    pytest.param(
        _mutated(lambda d: d[1][2].__setitem__("level", "BOGUS")),
        "level must be one of",
        id="unknown-level",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("token_id", "DANCING")),
        "L0 token_id",
        id="l0-outside-class-list",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("bucket_idx", BUCKETS_PER_DAY)),
        "bucket_idx",
        id="bucket-too-high",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("bucket_idx", -1)),
        "bucket_idx",
        id="bucket-negative",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("bucket_idx", "4")),
        "bucket_idx",
        id="bucket-string",
    ),
    pytest.param(
        _mutated(lambda d: d[1][0].__setitem__("token_id", "WORK")),
        "token_id SOD",
        id="sod-token-id",
    ),
    pytest.param(
        _mutated(
            lambda d: d[1].__setitem__(0, dict(d[1][0], level="L0", token_id="WORK"))
        ),
        "start with SOD",
        id="no-leading-sod",
    ),
    pytest.param(
        _mutated(lambda d: d[1].pop()),
        "end with EOD",
        id="no-trailing-eod",
    ),
    pytest.param(
        _mutated(lambda d: d.__setitem__(1, [])),
        "non-empty list",
        id="empty-day",
    ),
    pytest.param(
        _mutated(lambda d: d.__setitem__(1, tuple(d[1]))),
        "non-empty list",
        id="tuple-day",
    ),
    pytest.param(
        _mutated(lambda d: d[1].__setitem__(1, "L0")),
        "must be an object",
        id="token-not-object",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("soft_prob", [float("nan")])),
        "soft_prob",
        id="nan-soft-prob",
    ),
    pytest.param(
        _mutated(lambda d: d[1][1].__setitem__("when", object())),
        "strict JSON",
        id="not-json-serialisable",
    ),
]


@pytest.mark.parametrize(("days", "fragment"), BAD_DAYS)
def test_writer_refuses_a_bad_day_and_writes_nothing(
    tmp_path: Path, days: list[Any], fragment: str
) -> None:
    out = tmp_path / "export"
    with pytest.raises(TrainingExportError, match=fragment):
        write_training_export(days, out, _fields())
    _assert_nothing_written(out)


@pytest.mark.parametrize(
    ("fields", "fragment"),
    [
        pytest.param(_fields(userId="headless-user"), "userId", id="bad-user"),
        pytest.param(_fields(jobId=""), "jobId", id="blank-job"),
        pytest.param(
            _fields(hyperparameters={"epochs": 0}), "epochs", id="epochs-zero"
        ),
        pytest.param(_fields(dataset={"valFraction": 1}), "valFraction", id="val-one"),
        pytest.param(
            _fields(resourcePolicy={"devicePreference": "cpu\n"}),
            "devicePreference",
            id="device-trailing-newline",
        ),
    ],
)
def test_writer_checks_manifest_fields_before_writing(
    tmp_path: Path, fields: dict[str, Any], fragment: str
) -> None:
    out = tmp_path / "export"
    with pytest.raises(TrainingExportError, match=fragment):
        write_training_export(_days(4), out, fields)
    _assert_nothing_written(out)


def test_writer_refuses_to_replace_an_export_without_overwrite(tmp_path: Path) -> None:
    out = tmp_path / "export"
    first = write_training_export(_days(4), out, _fields(jobId="job-a"))

    with pytest.raises(TrainingExportError, match="overwrite=True"):
        write_training_export(_days(5), out, _fields(jobId="job-b"))
    assert _load_json(first.manifest_path)["jobId"] == "job-a"
    assert first.dataset_path.read_text(encoding="utf-8").count("\n") == 4

    replaced = write_training_export(
        _days(5), out, _fields(jobId="job-b"), overwrite=True
    )
    assert replaced.days == 5
    assert replaced.job_id == "job-b"
    _assert_only_export_files(out)


# ── Re-read and publish ───────────────────────────────────────────────────────


def _write_unknown_l0(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make the written dataset carry an L0 id outside the class list.

    The days still pass every check made on them in memory, so only the re-read
    of the written pair can refuse them.
    """
    real_text = export_mod._dataset_text

    def corrupted(days: Sequence[list[dict[str, Any]]]) -> str:
        first_l0 = days[0][1]["token_id"]
        return real_text(days).replace(f'"{first_l0}"', '"DANCING"', 1)

    monkeypatch.setattr(export_mod, "_dataset_text", corrupted)


@pytest.mark.parametrize("nested", [False, True], ids=["flat", "nested"])
def test_writer_rereads_the_staged_pair_and_publishes_nothing_it_rejects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, nested: bool
) -> None:
    _write_unknown_l0(monkeypatch)
    out = tmp_path / "a" / "b" / "export" if nested else tmp_path / "export"

    with pytest.raises(TrainingExportError, match="is not one of"):
        write_training_export(_days(4), out, _fields())

    _assert_nothing_written(out)
    # Directories the failed export created on its way are removed as well.
    assert not (tmp_path / "a").exists()


def test_failed_rewrite_leaves_the_previous_export_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "export"
    first = write_training_export(_days(4), out, _fields(jobId="job-a"))
    before = {
        DATASET_FILENAME: first.dataset_path.read_bytes(),
        MANIFEST_FILENAME: first.manifest_path.read_bytes(),
    }

    _write_unknown_l0(monkeypatch)
    with pytest.raises(TrainingExportError, match="is not one of"):
        write_training_export(_days(5), out, _fields(jobId="job-b"), overwrite=True)

    after = {
        DATASET_FILENAME: (out / DATASET_FILENAME).read_bytes(),
        MANIFEST_FILENAME: (out / MANIFEST_FILENAME).read_bytes(),
    }
    assert after == before
    _assert_only_export_files(out)
    assert _staging_leftovers(tmp_path) == []


def test_a_failed_publish_leaves_the_previous_export_whole(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "export"
    write_training_export(_days(4), out, _fields(jobId="job-a"))
    before = {
        name: (out / name).read_bytes()
        for name in (DATASET_FILENAME, MANIFEST_FILENAME)
    }

    # Fail the second rename the writer makes. Two separate file replaces would
    # already have moved the new dataset over the old one by that point.
    real_replace = os.replace
    renames: list[tuple[str, str]] = []

    def fail_second_rename(src: str | Path, dst: str | Path) -> None:
        renames.append((str(src), str(dst)))
        if len(renames) == 2:
            raise OSError("simulated failure during publish")
        real_replace(src, dst)

    monkeypatch.setattr(os, "replace", fail_second_rename)
    with pytest.raises(OSError, match="simulated failure"):
        write_training_export(_days(5), out, _fields(jobId="job-b"), overwrite=True)

    after = {name: (out / name).read_bytes() for name in before}
    assert after == before
    _assert_only_export_files(out)
    assert _staging_leftovers(tmp_path) == []


def test_writer_publishes_into_an_existing_empty_directory(tmp_path: Path) -> None:
    out = tmp_path / "export"
    out.mkdir()

    export = write_training_export(_days(4), out, _fields())

    assert validate_training_export(export.manifest_path, export.dataset_path) == export
    _assert_only_export_files(out)
    assert _staging_leftovers(tmp_path) == []


def test_writer_creates_missing_parent_directories(tmp_path: Path) -> None:
    out = tmp_path / "a" / "b" / "export"

    export = write_training_export(_days(4), out, _fields())

    assert validate_training_export(export.manifest_path, export.dataset_path) == export
    _assert_only_export_files(out)
    assert _staging_leftovers(out.parent) == []


def test_writer_keeps_a_directory_that_holds_other_files(tmp_path: Path) -> None:
    out = tmp_path / "export"
    out.mkdir()
    (out / "notes.txt").write_text("keep me", encoding="utf-8")

    with pytest.raises(TrainingExportError, match=re.escape("notes.txt")):
        write_training_export(_days(4), out, _fields(), overwrite=True)

    assert sorted(p.name for p in out.iterdir()) == ["notes.txt"]
    assert (out / "notes.txt").read_text(encoding="utf-8") == "keep me"
    assert _staging_leftovers(tmp_path) == []


def test_writer_refuses_a_target_that_is_a_file(tmp_path: Path) -> None:
    out = tmp_path / "export"
    out.write_text("not a directory", encoding="utf-8")

    with pytest.raises(TrainingExportError, match="not a directory"):
        write_training_export(_days(4), out, _fields(), overwrite=True)

    assert out.read_text(encoding="utf-8") == "not a directory"


# ── Source read ───────────────────────────────────────────────────────────────

_Store = dict[str, dict[str, list[dict[str, Any]]]]
_ORDER_BY = re.compile(r"ORDER BY (\w+)")
_TOKEN_COLUMNS = ("level", "token_id", "soft_prob", "bucket_idx")


class _FakeCursor:
    """Answers the two nightly training reads from an in-memory store.

    A query gets its rows back in the order the store holds them, unless its
    ORDER BY clause sorts them, as PostgreSQL does. The source test fills the
    store out of order, so a removed ORDER BY clause changes what is read.
    """

    def __init__(self, store: _Store) -> None:
        self._store = store
        self._rows: list[Any] = []

    def __enter__(self) -> _FakeCursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        days = self._store.get(params[0], {})
        order = _ORDER_BY.search(sql)
        sort_by = order.group(1) if order else None
        if sort_by not in (None, "date", "seq_order"):
            raise AssertionError(f"the fake cursor does not sort by {sort_by}")
        if "DISTINCT date::text" in sql:
            dates = sorted(days) if sort_by == "date" else list(days)
            self._rows = [(d,) for d in dates]
        elif "SELECT level, token_id, soft_prob, bucket_idx" in sql:
            rows = list(days.get(params[1], []))
            if sort_by == "seq_order":
                rows.sort(key=lambda row: row["seq_order"])
            self._rows = [{c: row[c] for c in _TOKEN_COLUMNS} for row in rows]
        else:
            raise AssertionError(f"unexpected query: {sql}")

    def fetchall(self) -> list[Any]:
        return self._rows


class _FakeConnection:
    def __init__(self, store: _Store) -> None:
        self._store = store

    def cursor(self, *args: Any, **kwargs: Any) -> _FakeCursor:
        return _FakeCursor(self._store)


def _fake_database(
    store: _Store,
) -> Callable[[], contextlib.AbstractContextManager[_FakeConnection]]:
    @contextlib.contextmanager
    def get_conn() -> Iterator[_FakeConnection]:
        yield _FakeConnection(store)

    return get_conn


def _stored(day: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A day's rows as the table holds them: seq_order on each, last token first."""
    rows = [dict(token, seq_order=position) for position, token in enumerate(day)]
    return rows[::-1]


def test_source_reads_one_users_days_since_the_cutoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    other = str(uuid.uuid4())
    # Out of order on purpose: newest day first, and each day's rows last first.
    store: _Store = {
        USER_ID: {
            "2026-10-09": _stored(_day(9)),
            "2026-10-05": _stored(_day(5)),
            "2026-10-03": _stored(_day(3)),
            "2026-10-01": _stored(_day(1)),
        },
        other: {"2026-10-04": _stored(_day(4))},
    }
    assert list(store[USER_ID]) != sorted(store[USER_ID])
    monkeypatch.setattr(dataset_mod, "get_conn", _fake_database(store))

    got = read_user_sequences(USER_ID.upper(), date(2026, 10, 3))
    assert got == [_day(3), _day(5), _day(9)]
    assert read_user_sequences(USER_ID, date(2026, 10, 5)) == [_day(5), _day(9)]
    assert read_user_sequences(USER_ID, date(2027, 1, 1)) == []


def test_source_rejects_a_user_id_that_is_not_a_uuid() -> None:
    with pytest.raises(TrainingExportError, match="user id must be a UUID"):
        read_user_sequences("headless-user", date(2026, 10, 1))


# ── CLI ───────────────────────────────────────────────────────────────────────


def _cli_args(out: Path, *extra: str) -> list[str]:
    return [
        "--user-id",
        USER_ID,
        "--since",
        "2026-10-01",
        "--out-dir",
        str(out),
        *extra,
    ]


@pytest.fixture
def exported_days(monkeypatch):
    from ci.hbpe.model import training_inputs

    monkeypatch.setattr(
        training_inputs, "_versions", lambda _, days: dict.fromkeys(days, b"v1")
    )

    def read(user_id, since, *, inputs):
        inputs.pin(user_id, [f"2026-10-0{i}" for i in range(1, 5)])
        return _days(4)

    monkeypatch.setattr(export_mod, "read_user_sequences", read)
    return read


def test_cli_passes_each_flag_into_the_export(
    exported_days,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    seen: list[tuple[str, date]] = []

    def fake_read(user_id: str, since: date, *, inputs) -> list[list[dict[str, Any]]]:
        seen.append((user_id, since))
        return exported_days(user_id, since, inputs=inputs)

    monkeypatch.setattr(export_mod, "read_user_sequences", fake_read)
    out = tmp_path / "export"

    # Each flag is set away from its default, so a flag the CLI drops shows up.
    code = main(
        _cli_args(
            out,
            "--job-id",
            JOB_ID,
            "--batch-size",
            "2",
            "--epochs",
            "1",
            "--learning-rate",
            "0.0003",
            "--val-fraction",
            "0.25",
            "--device",
            "cpu",
        )
    )

    assert code == 0
    assert seen == [(USER_ID, date(2026, 10, 1))]
    manifest = _load_json(out / MANIFEST_FILENAME)
    assert manifest["userId"] == USER_ID
    assert manifest["jobId"] == JOB_ID
    assert manifest["hyperparameters"] == {
        "batchSize": 2,
        "epochs": 1,
        "learningRate": 0.0003,
    }
    assert manifest["resourcePolicy"] == {"devicePreference": "cpu"}
    assert manifest["dataset"]["valFraction"] == 0.25
    assert manifest["source"] == {"table": "hbpe.token_stream", "since": "2026-10-01"}

    export = validate_training_export(out / MANIFEST_FILENAME, out / DATASET_FILENAME)
    assert (export.days, export.job_id, export.user_id) == (4, JOB_ID, USER_ID)
    printed = capsys.readouterr().out
    assert "ci.hbpe.model.train_runner" in printed
    assert "--manifest" in printed


def test_cli_generates_a_job_id_when_none_is_given(
    tmp_path: Path, exported_days
) -> None:
    out = tmp_path / "export"

    assert main(_cli_args(out)) == 0

    job_id = _load_json(out / MANIFEST_FILENAME)["jobId"]
    assert str(uuid.UUID(job_id)) == job_id


def test_cli_replaces_an_export_only_with_overwrite(
    tmp_path: Path, exported_days
) -> None:
    out = tmp_path / "export"
    assert main(_cli_args(out, "--job-id", "job-a")) == 0

    assert main(_cli_args(out, "--job-id", "job-b")) == 1
    assert _load_json(out / MANIFEST_FILENAME)["jobId"] == "job-a"

    assert main(_cli_args(out, "--job-id", "job-b", "--overwrite")) == 0
    assert _load_json(out / MANIFEST_FILENAME)["jobId"] == "job-b"


def test_cli_reports_too_few_days_with_exit_code_1(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(
        export_mod, "read_user_sequences", lambda u, s, **kwargs: _days(2)
    )
    out = tmp_path / "export"

    assert main(_cli_args(out)) == 1
    assert "at least 4" in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize(
    "args",
    [
        pytest.param(
            ["--user-id", "not-a-uuid", "--since", "2026-10-01", "--out-dir", "x"],
            id="bad-user-id",
        ),
        pytest.param(
            ["--user-id", USER_ID, "--since", "2026-02-30", "--out-dir", "x"],
            id="bad-date",
        ),
        pytest.param(
            [*_cli_args(Path("x")), "--epochs", "0"],
            id="zero-epochs",
        ),
    ],
)
def test_cli_rejects_bad_arguments(args: list[str]) -> None:
    with pytest.raises(SystemExit) as excinfo:
        main(args)
    assert excinfo.value.code == 2


# ── End to end through the runner ─────────────────────────────────────────────


def _no_database() -> None:
    pytest.fail("Headless training cannot read the live database")


def test_run_headless_job_accepts_the_export(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # Neither PostgreSQL nor the active model cache belongs to a portable job.
    monkeypatch.setattr(settings, "models_dir", str(tmp_path / "models"))
    monkeypatch.setattr(vocab_mod, "get_conn", _no_database)

    export = write_training_export(
        _days(4),
        tmp_path / "export",
        _fields(
            jobId="job-e2e",
            hyperparameters={"batchSize": 1, "epochs": 1},
            resourcePolicy={"devicePreference": "cpu"},
        ),
    )

    summary = run_headless_job(
        export.manifest_path, export.dataset_path, tmp_path / "artifacts"
    )

    assert summary["status"] == "COMPLETED"
    assert summary["jobId"] == "job-e2e"
    assert Path(summary["artifacts"]["maeCheckpoint"]).exists()
    assert Path(summary["artifacts"]["hmtCheckpoint"]).exists()
    assert "CI_TRAIN_COMPLETE" in capsys.readouterr().out
    assert not (tmp_path / "models").exists()


@pytest.mark.parametrize(
    "problem",
    [
        "missing",
        "nil",
        "owner",
        "sha256",
        "days",
        "tokens",
        "truncated",
        "replaced",
        "private",
    ],
)
def test_headless_job_rejects_incomplete_or_mismatched_export_before_training(
    tmp_path, monkeypatch, problem
):
    from ci.hbpe.model import train_runner

    export = write_training_export(_days(4), tmp_path / "export", _fields())
    manifest = _load_json(export.manifest_path)
    if problem == "missing":
        del manifest["userId"]
    elif problem == "nil":
        manifest["userId"] = str(uuid.UUID(int=0))
    elif problem == "owner":
        manifest["subject"] = OTHER_USER_ID
    elif problem == "truncated":
        export.dataset_path.write_bytes(b"[]")
    elif problem == "replaced":
        export.dataset_path.write_bytes(export.dataset_path.read_bytes() + b"\n")
    elif problem == "private":
        manifest["source"] = {"subject": "private-value"}
    else:
        del manifest["dataset"][problem]
    _write_manifest(export.manifest_path, manifest)
    monkeypatch.setattr(
        train_runner,
        "train_l0_mae_parallel",
        lambda **kw: pytest.fail("started training"),
    )
    out = tmp_path / "artifacts"
    with pytest.raises(TrainingExportError, match="Invalid HBPE export") as error:
        run_headless_job(export.manifest_path, export.dataset_path, out)
    assert "private-value" not in str(error.value)
    assert not out.exists()


def test_headless_job_refuses_to_reuse_older_artifacts(tmp_path):
    export = write_training_export(_days(4), tmp_path / "export", _fields())
    out = tmp_path / "artifacts"
    out.mkdir()
    prior = out / "l0_mae.pt"
    prior.write_bytes(b"unrelated owner")
    with pytest.raises(TrainingExportError, match="empty artifact"):
        run_headless_job(export.manifest_path, export.dataset_path, out)
    assert prior.read_bytes() == b"unrelated owner"


def test_cli_rechecks_inputs_before_overwriting_previous_export(
    tmp_path, monkeypatch, exported_days
):
    from ci.hbpe.model import training_inputs

    out = tmp_path / "export"
    assert main(_cli_args(out, "--job-id", "job-a")) == 0
    versions = iter([{f"2026-10-0{i}": b"v1" for i in range(1, 5)}, {}])
    monkeypatch.setattr(training_inputs, "_versions", lambda *_: next(versions))
    assert main(_cli_args(out, "--job-id", "job-b", "--overwrite")) == 1
    assert _load_json(out / MANIFEST_FILENAME)["jobId"] == "job-a"
    assert _staging_leftovers(tmp_path) == []


def test_export_rejects_rows_with_conflicting_owner_even_with_valid_digest(tmp_path):
    days = _days(4)
    days[-1][1]["user_id"] = OTHER_USER_ID
    with pytest.raises(TrainingExportError, match="conflicts with userId"):
        write_training_export(days, tmp_path / "export", _fields())
    assert not list(tmp_path.iterdir())


def test_mps_requires_original_dataset_owner(tmp_path):
    export = write_training_export(
        _days(4),
        tmp_path / "export",
        _fields(resourcePolicy={"devicePreference": "mps"}),
    )
    manifest = _load_json(export.manifest_path)
    assert manifest["dataset"]["userId"] == USER_ID
    manifest["userId"] = OTHER_USER_ID
    _write_manifest(export.manifest_path, manifest)
    with pytest.raises(TrainingExportError, match="conflicts with userId"):
        validate_training_export(export.manifest_path, export.dataset_path)
