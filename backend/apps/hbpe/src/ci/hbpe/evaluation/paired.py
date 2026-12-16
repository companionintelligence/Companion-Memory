"""Compare frozen next-day forecasts against one owner's timestamped evidence.

Usage: python -m ci.hbpe.evaluation.paired < snapshot.json
No database access, fitting of candidates, persistence or serving decisions.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import sys
from collections import Counter, defaultdict
from typing import Annotated, Literal
from uuid import UUID

import numpy as np
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator

from ci.hbpe.buckets import BUCKET_SECONDS, BUCKETS_PER_DAY
from ci.hbpe.evaluation.forecaster import (
    B0Forecaster,
    B1Forecaster,
    B2Forecaster,
    DayFit,
    repeat_day,
)
from ci.hbpe.evaluation.report import macro_recall
from ci.hbpe.pipeline.scoring import multiclass_brier, score_predictions
from ci.hbpe.pipeline.serve import BRIER_MARGIN, ECE_TOLERANCE
from ci.hbpe.tokenizer.vocab_registry import L0_CLASSES

DAY = dt.timedelta(days=1)
ROLES = ("candidate", "incumbent")
LAGS = {"yesterday": DAY, "last_week": 7 * DAY}
BASELINES = (*LAGS, "b0", "b1", "b2")
BucketIndex = Annotated[int, Field(ge=0, lt=BUCKETS_PER_DAY)]
Activity = Annotated[str, Field(pattern="^(" + "|".join(L0_CLASSES) + ")$")]


class _Record(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Label(_Record):
    user_id: UUID
    date: dt.date
    bucket_idx: BucketIndex
    token_id: Activity
    origin: Literal["observed", "inferred", "declared", "imputed", "corrected"]
    available_at: AwareDatetime
    eligible: bool


class Bucket(_Record):
    bucket_index: BucketIndex
    l0_probs: dict[Activity, Annotated[float, Field(ge=0, le=1)]]
    predicted_l0: Activity | None = None
    decision_policy: str | None = None

    @field_validator("l0_probs")
    @classmethod
    def valid_mass(cls, probs: dict[str, float]) -> dict[str, float]:
        if not math.isclose(sum(probs.values()), 1.0, abs_tol=1e-6):
            raise ValueError("invalid probability mass")
        return probs


class Issue(_Record):
    user_id: UUID
    role: Literal["candidate", "incumbent"]
    artifact_sha256: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    forecast_id: UUID
    horizon_start: AwareDatetime
    predicted_at: AwareDatetime
    input_cutoff: AwareDatetime
    latest_input_available_at: AwareDatetime
    inputs_eligible: bool
    buckets: list[Bucket] = Field(max_length=BUCKETS_PER_DAY)


class Study(_Record):
    user_id: UUID
    start: dt.date
    as_of: AwareDatetime
    issues: list[Issue]
    labels: list[Label]


def _first_issues(study: Study) -> dict[dt.date, dict[str, Issue]]:
    """Freeze one issue per role and day before looking at labels or coverage."""
    first: dict[dt.date, dict[str, Issue]] = defaultdict(dict)
    ids: dict[UUID, Issue] = {}
    pins: dict[str, str] = {}
    for issue in sorted(study.issues, key=lambda i: (i.predicted_at, i.forecast_id)):
        start = issue.horizon_start.astimezone(dt.UTC)
        if issue.user_id != study.user_id or not issue.inputs_eligible:
            raise ValueError("untrusted forecast inputs")
        if start.time() != dt.time() or not (
            start - DAY <= issue.predicted_at < start
            and issue.latest_input_available_at
            <= issue.input_cutoff
            <= issue.predicted_at
        ):
            raise ValueError("invalid next-day issue time or input cutoff")
        if len({b.bucket_index for b in issue.buckets}) != len(issue.buckets):
            raise ValueError("duplicate slot in issue")
        if ids.setdefault(issue.forecast_id, issue) != issue:
            raise ValueError("conflicting issue identity")
        if start.date() < study.start or start + DAY > study.as_of:
            continue
        if pins.setdefault(issue.role, issue.artifact_sha256) != issue.artifact_sha256:
            raise ValueError("artifact changed during study")
        first[start.date()].setdefault(issue.role, issue)
    return first


def _evidence(study: Study) -> list[Label]:
    unique: dict[tuple[dt.date, int], Label] = {}
    for label in study.labels:
        if label.user_id != study.user_id:
            raise ValueError("mixed label owners")
        day = dt.datetime.combine(label.date, dt.time(), dt.UTC)
        end = day + dt.timedelta(seconds=(label.bucket_idx + 1) * BUCKET_SECONDS)
        if label.origin in ("observed", "inferred") and label.available_at < end:
            raise ValueError("outcome predates slot completion")
        if label.available_at > study.as_of:
            continue
        key = label.date, label.bucket_idx
        if unique.setdefault(key, label) != label:
            raise ValueError("conflicting outcome evidence")
    return [
        row
        for row in unique.values()
        if row.eligible
        and row.origin in ("observed", "inferred")
        and row.token_id != "UNKNOWN"
    ]


def _baselines(
    evidence: list[Label], day: dt.date, cutoff: dt.datetime
) -> tuple[dict, dict[str, set[int]]]:
    """Backdated imports do not become inputs to an earlier forecast."""
    available = [r for r in evidence if r.date < day and r.available_at <= cutoff]
    rows = [
        {"date": r.date, "bucket_idx": r.bucket_idx, "token_id": r.token_id}
        for r in available
    ]
    fit = DayFit.build(rows)
    support = {
        name: {row.bucket_idx for row in available if row.date == day - lag}
        for name, lag in LAGS.items()
    }
    return {
        **{name: repeat_day(rows, day - lag) for name, lag in LAGS.items()},
        **{
            f.name: f.forecast(rows, day, fit)
            for f in (B0Forecaster(), B1Forecaster(), B2Forecaster())
        },
    }, support


def _paired_difference(losses: dict[dt.date, list[float]]) -> dict:
    """Equal day weight. Resample intact calendar weeks so gaps stay gaps."""
    weeks: dict[dt.date, list[float]] = defaultdict(list)
    for day, slots in sorted(losses.items()):
        weeks[day - day.weekday() * DAY].append(sum(slots) / len(slots))
    if not weeks:
        return {"mean_daily_delta": None, "upper_95": None}
    totals = np.array([sum(w) for w in weeks.values()])
    counts = np.array([len(w) for w in weeks.values()])
    upper = None
    if len(weeks) >= 4:
        picks = np.random.default_rng(0).integers(len(weeks), size=(2000, len(weeks)))
        draws = totals[picks].sum(axis=1) / counts[picks].sum(axis=1)
        upper = float(np.quantile(draws, 0.95))
    return {"mean_daily_delta": float(totals.sum() / counts.sum()), "upper_95": upper}


def _summarise(rows: list[tuple[dt.date, str, dict]]) -> dict:
    scores = {}
    deltas = {}
    for name in (*ROLES, *BASELINES):
        score = score_predictions(
            [{"actual_l0": actual, **vectors[name]} for _, actual, vectors in rows]
        )
        scores[name] = {**score.as_dict(), "macro_recall": macro_recall(score)}
        if name != "candidate":
            losses: dict[dt.date, list[float]] = defaultdict(list)
            for day, actual, vectors in rows:
                losses[day].append(
                    multiclass_brier(vectors["candidate"]["l0_probs"], actual)
                    - multiclass_brier(vectors[name]["l0_probs"], actual)
                )
            deltas[name] = _paired_difference(losses)
    days = {day for day, _, _ in rows}
    weekdays = Counter(day.weekday() for day in days)
    return {
        "matched_slots": len(rows),
        "days": len(days),
        "weekday_days": [weekdays[i] for i in range(7)],
        "exact_lag_support": {
            name: sum(vectors[name]["has_source"] for _, _, vectors in rows)
            for name in LAGS
        },
        "scores": scores,
        "candidate_minus_reference": deltas,
    }


def evaluate(study: Study) -> dict:
    """Aggregate only. This never returns a promote or serve verdict."""
    elapsed = (study.as_of.astimezone(dt.UTC).date() - study.start).days
    if elapsed < 0:
        raise ValueError("invalid study window")
    issues = _first_issues(study)
    labels = _evidence(study)
    outcomes: dict[dt.date, list[Label]] = defaultdict(list)
    for label in labels:
        if study.start <= label.date < study.start + elapsed * DAY:
            outcomes[label.date].append(label)
    matched: dict[str, list] = {"observed": [], "inferred": []}
    coverage: Counter[str] = Counter()
    support: Counter[str] = Counter()
    for day, actuals in sorted(outcomes.items()):
        pair = issues.get(day, {})
        if len({i.input_cutoff for i in pair.values()}) > 1:
            raise ValueError("models used different input cutoffs")
        issued = {
            role: {b.bucket_index: b for b in issue.buckets}
            for role, issue in pair.items()
        }
        baselines, support_by_lag = (
            _baselines(labels, day, pair["candidate"].input_cutoff)
            if len(pair) == 2
            else ({}, {})
        )
        for actual in sorted(actuals, key=lambda a: a.bucket_idx):
            slot = actual.bucket_idx
            present = [role for role in ROLES if slot in issued.get(role, {})]
            support[actual.origin] += 1
            if actual.origin == "observed":
                coverage.update(present)
            if len(present) != 2:
                continue
            vectors: dict[str, dict[str, object]] = {
                name: {
                    "l0_probs": dict(zip(L0_CLASSES, probs[slot].tolist(), strict=True))
                }
                for name, probs in baselines.items()
            }
            for name, supported in support_by_lag.items():
                vectors[name]["has_source"] = slot in supported
            for role in ROLES:
                value = issued[role][slot]
                vectors[role] = {
                    "l0_probs": value.l0_probs,
                    "forecast_id": str(pair[role].forecast_id),
                    "predicted_l0": value.predicted_l0,
                    "decision_policy": value.decision_policy,
                }
            matched[actual.origin].append((day, actual.token_id, vectors))
    observed = _summarise(matched["observed"])
    reasons = []
    if observed["days"] < 28 or min(observed["weekday_days"]) < 4:
        reasons.append("insufficient_weekday_support")
    if observed["matched_slots"] < 500:
        reasons.append("insufficient_matched_slots")
    if observed["matched_slots"] < support["observed"]:
        reasons.append("incomplete_observed_coverage")
    for name, count in observed["exact_lag_support"].items():
        if not count:
            reasons.append(f"{name}:no_matched_history")
    scores = observed["scores"]
    if observed["matched_slots"]:
        for name, delta in observed["candidate_minus_reference"].items():
            if delta["mean_daily_delta"] > -BRIER_MARGIN:
                reasons.append(f"{name}:brier_margin")
            if delta["upper_95"] is None or delta["upper_95"] >= 0:
                reasons.append(f"{name}:uncertain_gain")
            if scores["candidate"]["ece"] > scores[name]["ece"] + ECE_TOLERANCE:
                reasons.append(f"{name}:calibration_regression")
    return {
        "method": "paired-first-utc-v1",
        "elapsed_slots": elapsed * BUCKETS_PER_DAY,
        "observed_coverage": {role: coverage[role] for role in ROLES},
        "eligible_targets": {key: support[key] for key in matched},
        "unpaired_observations": support["observed"] - observed["matched_slots"],
        "observed": observed,
        "inferred": _summarise(matched["inferred"]),
        "status": "hold" if reasons else "needs_independent_review",
        "reasons": reasons,
    }


def main() -> int:
    try:
        result = evaluate(Study.model_validate_json(sys.stdin.read()))
    except (ValueError, OverflowError):
        print(
            "Invalid study. Check schema, ownership, timing, eligibility and duplicate rows.",
            file=sys.stderr,
        )
        return 2
    print(json.dumps(result, allow_nan=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
