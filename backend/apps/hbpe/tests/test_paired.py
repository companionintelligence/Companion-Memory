"""Synthetic next-day forecasts. These tests neither read nor train a model."""

from __future__ import annotations

import datetime as dt
import io
import json
from uuid import UUID

import numpy as np
import pytest

from ci.hbpe.evaluation import DayFit, PersistenceForecaster, paired
from ci.hbpe.pipeline.forecast_receipts import PRIOR_POLICY
from ci.hbpe.tokenizer.vocab_registry import L0_CLASSES

START = dt.datetime(2026, 1, 5, tzinfo=dt.UTC)
DAY = dt.timedelta(days=1)
OWNER = str(UUID(int=1001))


def _label(day=START, slot=0, activity="WORK", **extra):
    return {
        "user_id": OWNER,
        "date": day.date().isoformat(),
        "bucket_idx": slot,
        "token_id": activity,
        "available_at": (day + dt.timedelta(minutes=(slot + 1) * 15)).isoformat(),
        "eligible": True,
        "origin": "observed",
        **extra,
    }


def _study(days=1, slots=1):
    data = {
        "user_id": OWNER,
        "start": START.date().isoformat(),
        "as_of": (START + days * DAY).isoformat(),
        "issues": [],
        "labels": [],
    }
    for i in range(days):
        day = START + i * DAY
        actual = L0_CLASSES[i % 3]
        data["labels"].extend(_label(day, s, actual) for s in range(slots))
        for role in ("candidate", "incumbent"):
            chosen = actual if role == "candidate" else "ERRAND"
            data["issues"].append(
                {
                    "user_id": OWNER,
                    "role": role,
                    "artifact_sha256": ("c" if role == "candidate" else "a") * 64,
                    "forecast_id": str(UUID(int=len(data["issues"]) + 1)),
                    "horizon_start": day.isoformat(),
                    "predicted_at": (day - DAY / 4).isoformat(),
                    "input_cutoff": (day - DAY / 2).isoformat(),
                    "latest_input_available_at": (day - DAY / 2).isoformat(),
                    "inputs_eligible": True,
                    "buckets": [
                        {"bucket_index": s, "l0_probs": {chosen: 1.0}}
                        for s in range(slots)
                    ],
                }
            )
    return data


def _run(data):
    return paired.evaluate(paired.Study.model_validate_json(json.dumps(data)))


def test_only_common_observed_slots_and_known_issued_choices_are_compared():
    data = _study(slots=8)
    for index, origin in enumerate(
        ["inferred", "imputed", "corrected", "declared"], start=1
    ):
        data["labels"][index]["origin"] = origin
    data["labels"][5]["eligible"] = False
    data["labels"][6]["token_id"] = "UNKNOWN"
    data["issues"][0]["buckets"].pop()
    data["issues"][0]["buckets"][0].update(
        l0_probs={"WORK": 0.3, "SLEEP": 0.7},
        predicted_l0="WORK",
        decision_policy=PRIOR_POLICY,
    )
    result = _run(data)
    assert result["elapsed_slots"] == 96
    assert result["eligible_targets"] == {"observed": 2, "inferred": 1}
    assert result["observed_coverage"] == {"candidate": 1, "incumbent": 2}
    assert result["unpaired_observations"] == 1
    assert "incomplete_observed_coverage" in result["reasons"]
    assert result["inferred"]["matched_slots"] == 1
    scores = result["observed"]["scores"]
    assert all(s["n_l0"] == 1 for s in scores.values())
    assert scores["candidate"]["brier"] == pytest.approx(0.98)
    assert scores["candidate"]["macro_recall"] == 0
    assert scores["candidate"]["issued_decision"]["accuracy"] == 1
    assert scores["incumbent"]["issued_decision"]["accuracy"] is None
    assert scores["b0"]["issued_decision"]["n"] == 0


def test_earliest_issue_frozen_before_matching_and_refreshes():
    data = _study(slots=2)
    candidate = data["issues"][0]
    candidate["buckets"] = [{"bucket_index": 0, "l0_probs": {"SLEEP": 1.0}}]
    first = _run(data)
    assert first["observed"]["scores"]["candidate"]["brier"] == 2.0
    assert first["observed"]["matched_slots"] == 1
    for i in range(100):
        data["issues"].insert(
            0,
            {
                **candidate,
                "forecast_id": str(UUID(int=2000 + i)),
                "predicted_at": (START - DAY / 5).isoformat(),
                "buckets": _study(slots=2)["issues"][0]["buckets"],
            },
        )
    data["issues"].append(candidate.copy())
    data["labels"].extend(data["labels"].copy())
    assert _run(data) == first


def test_backdated_import_cannot_change_prior_replay_and_gaps_are_not_filled():
    data = _study()
    first = _run(data)
    data["labels"].extend(
        [
            _label(
                START - DAY,
                available_at=(START - DAY / 2 + dt.timedelta(seconds=1)).isoformat(),
            ),
            _label(START - 7 * DAY, eligible=False),
            _label(START + DAY),
        ]
    )
    assert _run(data) == first
    data["labels"][1]["available_at"] = (START - DAY / 2).isoformat()
    data["labels"].append(_label(START - 14 * DAY))
    scores = _run(data)["observed"]["scores"]
    assert scores["yesterday"]["brier"] < 0.02
    assert scores["last_week"]["brier"] == pytest.approx(0.875)
    assert scores["b1"]["brier"] < 0.875


def test_only_completed_utc_days_and_available_outcomes_with_evidence():
    data = _study(days=2)
    data["labels"][0]["available_at"] = (
        START + DAY + dt.timedelta(seconds=1)
    ).isoformat()
    data["as_of"] = "2026-01-05T16:00:00-08:00"
    result = _run(data)
    assert result["elapsed_slots"] == 96
    assert result["observed"]["matched_slots"] == 0
    assert result["observed"]["scores"]["candidate"]["brier"] is None
    assert result["status"] == "hold"
    data["as_of"] = (START + DAY + dt.timedelta(hours=3)).isoformat()
    assert _run(data)["observed"]["matched_slots"] == 1


@pytest.mark.parametrize(
    "change",
    [
        {"user_id": str(UUID(int=99))},
        {"artifact_sha256": "x"},
        {"predicted_at": START.isoformat()},
        {"predicted_at": "2026-01-04T12:00:00"},
        {"horizon_start": "2026-01-05T00:01:00Z"},
        {"input_cutoff": "2026-01-04T16:00:00Z"},
        {"latest_input_available_at": "2026-01-04T12:00:01Z"},
        {"input_cutoff": "2026-01-04T21:00:00Z"},
        {"inputs_eligible": False},
        {"forecast_id": str(UUID(int=2))},
    ],
)
def test_reject_bad_issue_metadata(change):
    data = _study()
    data["issues"][0].update(change)
    with pytest.raises(ValueError):
        _run(data)


@pytest.mark.parametrize(
    "probs",
    [
        {"WORK": 1.2, "SOCIAL": -0.2},
        {"WORK": 0.2},
        {},
        {"WORK": float("nan")},
        {"other": 1.0},
        {"WORK": True},
    ],
)
def test_reject_malformed_probabilities(probs):
    data = _study()
    data["issues"][0]["buckets"][0]["l0_probs"] = probs
    with pytest.raises(ValueError):
        _run(data)


def test_reject_mixed_artifacts_or_duplicate_slots():
    data = _study(days=2)
    data["issues"][2]["artifact_sha256"] = "e" * 64
    with pytest.raises(ValueError, match="artifact"):
        _run(data)
    data = _study()
    buckets = data["issues"][0]["buckets"]
    buckets.append(buckets[0])
    with pytest.raises(ValueError, match="duplicate"):
        _run(data)


@pytest.mark.parametrize(
    "change",
    [
        {"user_id": str(UUID(int=99))},
        {"available_at": START.isoformat()},
        {"available_at": "2026-01-05T10:00:00"},
        {"token_id": "SLEEP"},
        {"eligible": False},
        {"origin": "imputed"},
        {"bucket_idx": 96},
    ],
)
def test_invalid_or_conflicting_labels_fail_closed(change):
    data = _study()
    data["labels"].append(_label(**change))
    with pytest.raises(ValueError):
        _run(data)


def test_daily_weighting_and_week_blocks():
    # One sparse loss offsets a whole busy day. A slot-weighted mean hides it.
    losses = {START.date(): [-1.0] * 90, START.date() + DAY: [1.0]}
    assert paired._paired_difference(losses) == {
        "mean_daily_delta": 0,
        "upper_95": None,
    }
    # If each week cancels, every intact-week draw must also cancel.
    blocks = {
        day + week * 7 * DAY: values
        for week in range(4)
        for day, values in losses.items()
    }
    assert paired._paired_difference(blocks)["upper_95"] == 0


def test_thresholds_hold_sparse_or_inferred_runs_and_never_promote_a_model():
    data = _study(days=28, slots=18)
    report = _run(data)
    assert report["observed"]["weekday_days"] == [4] * 7
    assert report["observed"]["matched_slots"] == 504
    assert report["observed"]["exact_lag_support"] == {
        "yesterday": 27 * 18,
        "last_week": 21 * 18,
    }
    assert report["status"] == "needs_independent_review"
    assert report["observed"]["candidate_minus_reference"]["incumbent"] == {
        "mean_daily_delta": -2.0,
        "upper_95": -2.0,
    }
    assert OWNER not in json.dumps(report)
    for label in data["labels"][:5]:
        label["origin"] = "inferred"
    reason = _run(data)
    assert reason["observed"]["matched_slots"] == 499
    assert reason["status"] == "hold"
    assert "insufficient_matched_slots" in reason["reasons"]


def test_losing_a_single_reference_holds_review():
    data = _study(days=28, slots=18)
    for i in range(0, len(data["issues"]), 2):
        data["issues"][i + 1]["buckets"] = data["issues"][i]["buckets"]
    result = _run(data)
    assert result["status"] == "hold"
    assert "incumbent:brier_margin" in result["reasons"]
    assert "incumbent:uncertain_gain" in result["reasons"]


def test_inferred_evidence_cannot_supply_observed_support_or_fill_abstentions():
    data = _study(days=28, slots=18)
    for label in data["labels"]:
        label["origin"] = "inferred"
    report = _run(data)
    assert report["inferred"]["matched_slots"] == 504
    assert report["observed"]["matched_slots"] == 0
    assert report["status"] == "hold"
    for label in data["labels"]:
        label["origin"] = "observed"
    data["issues"][0]["buckets"].pop()
    report = _run(data)
    assert report["observed"]["matched_slots"] == 503
    assert report["reasons"] == ["incomplete_observed_coverage"]


def test_uniform_lag_fallbacks_do_not_count_as_historical_evidence():
    data = _study(days=28, slots=18)
    for label in data["labels"]:
        label["available_at"] = data["as_of"]
    report = _run(data)
    assert report["observed"]["matched_slots"] == 504
    assert report["observed"]["scores"]["last_week"]["brier"] == pytest.approx(0.875)
    assert report["observed"]["exact_lag_support"] == {"yesterday": 0, "last_week": 0}
    assert report["status"] == "hold"
    assert report["reasons"] == [
        "yesterday:no_matched_history",
        "last_week:no_matched_history",
    ]


def test_lag_support_counts_exact_slots_and_origins_separately():
    data = _study(slots=2)
    data["labels"][1]["origin"] = "inferred"
    data["labels"].extend(
        [
            _label(START - DAY, 0),
            _label(START - DAY, 1, eligible=False),
            _label(START - 7 * DAY, 0, available_at=START.isoformat()),
            _label(START - 7 * DAY, 1),
        ]
    )
    report = _run(data)
    assert report["observed"]["exact_lag_support"] == {"yesterday": 1, "last_week": 0}
    assert report["inferred"]["exact_lag_support"] == {"yesterday": 0, "last_week": 1}


def test_persistence_ignores_same_and_future_days_even_in_a_mixed_corpus():
    mixed = [_label(START), _label(START + 7 * DAY)]
    fit = DayFit.build(mixed)
    forecaster = PersistenceForecaster()
    day = START.date()
    np.testing.assert_allclose(
        forecaster.forecast(mixed, day, fit), 1 / len(L0_CLASSES)
    )
    mixed.append(_label(START - 7 * DAY, activity="SLEEP"))
    forecast = forecaster.forecast(mixed, day, fit)
    assert forecast[0].argmax() == L0_CLASSES.index("SLEEP")


def test_cli_omits_owner_and_validation_payload(monkeypatch, capsys):
    data = _study()
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(data)))
    assert paired.main() == 0
    result = capsys.readouterr()
    assert json.loads(result.out)["status"] == "hold"
    assert OWNER not in result.out
    del data["labels"][0]["eligible"]
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(data)))
    assert paired.main() == 2
    result = capsys.readouterr()
    assert not result.out and OWNER not in result.err
