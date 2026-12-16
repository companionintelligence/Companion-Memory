"""
Histogram API backing logic — formats InferenceEngine output for the endpoint.

Accepts the occupancy-bucket list from InferenceEngine.predict() and applies any
horizon-specific post-processing before returning to the HTTP layer.  Also
writes every issued forecast to hbpe.prediction_log for retrospective accuracy
measurement and LoRA fine-tuning signal (T5.1).

Full spec: CI-HBPE-SPEC-001 §T4.4.
Response schema: 96 buckets × {bucket_index, start_time, l0_probs, l1_probs,
                                l2_probs, q10, q50, q90}

Implements T4.4 (CI-Server-k64).
"""

from __future__ import annotations

import datetime
import json
import logging
import uuid

import psycopg2.extras

from ci.hbpe.buckets import BUCKETS_PER_DAY
from ci.hbpe.database import get_conn
from ci.hbpe.model.checkpoints import (
    HMT_CALIBRATED,
    HMT_FP32_ONNX,
    HMT_INT8_ONNX,
    checkpoint_snapshot,
    int8_is_servable,
    model_exists,
)
from ci.hbpe.pipeline.forecast_receipts import KNOWN_POLICIES, supports_receipts

log = logging.getLogger(__name__)

# Only 24h horizon supported currently (96 × 15-min buckets)
SUPPORTED_HORIZONS = {"24h"}

_INSERT_LEGACY_SQL = """
    INSERT INTO hbpe.prediction_log
        (user_id, predicted_at, horizon_start, bucket_index,
         l0_probs, l1_probs, l2_probs, model_version)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_LOG_SQL = """
    INSERT INTO hbpe.prediction_log
        (user_id, predicted_at, horizon_start, bucket_index,
         l0_probs, l1_probs, l2_probs, model_version,
         forecast_id, predicted_l0, decision_policy)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""


def build_histogram(
    engine,  # InferenceEngine — typed loosely to avoid circular import
    horizon: str = "24h",
    user_id: str | None = None,
    system_status: str | None = None,
) -> dict:
    """
    Generate the histogram response dict for GET /histogram.

    Also writes all occupancy forecast buckets to hbpe.prediction_log.  The write is
    non-fatal: errors are logged but do not affect the API response.

    Args:
        engine:  An InferenceEngine instance (or compatible object with predict()).
        horizon: Forecast window string ("24h" is the only supported value).
        user_id: User UUID string; required for prediction logging.

    Returns:
        {
          "horizon": "24h",
          "generated_at": "<ISO timestamp>",
          "forecast_id": "<UUID or null if receipt unavailable>",
          "buckets": [<96 bucket dicts>]
        }

    Raises:
        ValueError if horizon is not supported.
    """
    if horizon not in SUPPORTED_HORIZONS:
        raise ValueError(
            f"Unsupported horizon '{horizon}'. Supported: {SUPPORTED_HORIZONS}"
        )

    now = datetime.datetime.utcnow()
    tomorrow = datetime.datetime(now.year, now.month, now.day) + datetime.timedelta(
        days=1
    )
    horizon_start = tomorrow  # forecast begins at midnight tonight

    log.info(
        "Building histogram: user=%s  horizon=%s  start=%s",
        (user_id or "?")[:8],
        horizon,
        horizon_start.date(),
    )

    buckets = engine.predict(horizon_start=horizon_start)

    still_learning = bool(getattr(engine, "last_still_learning", False))
    model_version = getattr(engine, "last_model_version", None) or _model_version(
        user_id
    )

    served = (model_version or "").lower()
    # Occupancy baselines and the logistic head are a real forecast. The HTTP
    # layer passes COLD_START whenever no HMT checkpoint exists, which greyed a
    # working strip. Promote COLD_START → READY while serving b0/b1/logit, but
    # never clobber a live pipeline step (NIGHTLY:train / BOOTSTRAP:label) —
    # those must stay visible for the Forecast ETA line. Logit clears
    # still_learning once it is the served model, so the promotion cannot
    # require that flag.
    if _is_pipeline_step(system_status):
        pass
    elif served in {"b0", "b1", "logit"} and (
        still_learning or system_status in (None, "COLD_START")
    ):
        system_status = "READY"
    elif system_status is None:
        if still_learning:
            system_status = "COLD_START"
        else:
            system_status = (
                "READY" if (user_id and model_exists(user_id)) else "COLD_START"
            )

    forecast_id = None
    if user_id:
        forecast_id = _log_prediction(
            user_id, now, horizon_start, buckets, model_version
        )

    payload: dict = {
        "forecast_id": forecast_id,
        "horizon": horizon,
        "generated_at": now.isoformat() + "Z",
        "system_status": system_status,
        "model_version": model_version,
        "still_learning": still_learning,
        "buckets": buckets,
    }
    progress = _pipeline_progress(user_id)
    if progress:
        payload["pipeline_eta_seconds"] = progress.get("eta_seconds")
        payload["pipeline_detail"] = progress.get("detail")
    return payload


# ── Prediction logging ─────────────────────────────────────────────────────────


def _is_pipeline_step(status: str | None) -> bool:
    if not status:
        return False
    return status.startswith("NIGHTLY:") or status.startswith("BOOTSTRAP:")


def _pipeline_progress(user_id: str | None) -> dict | None:
    if not user_id:
        return None
    from ci.hbpe.functions import pipeline_progress

    return pipeline_progress(user_id)


def _log_prediction(
    user_id: str,
    predicted_at: datetime.datetime,
    horizon_start: datetime.datetime,
    buckets: list[dict],
    model_version: str | None = None,
) -> str | None:
    """Return an opaque issuance ID only after committing the complete response.

    Old databases retain the probability log while dbmate catches up. Even on
    upgraded databases a write failure must leave the returned forecast usable.
    """
    try:
        if len(buckets) != BUCKETS_PER_DAY or any(
            b["bucket_index"] != index
            or b.get("predicted_l0") not in b["l0_probs"]
            or b.get("decision_policy") not in KNOWN_POLICIES
            for index, b in enumerate(buckets)
        ):
            log.warning("Skipping incomplete prediction_log issuance")
            return None
        version = model_version or _model_version(user_id)
        # The engine uses naive UTC. Make the timezone explicit at the DB
        # boundary even if the connection's session timezone is non-UTC.
        issued = predicted_at.replace(tzinfo=datetime.UTC)
        target = horizon_start.replace(tzinfo=datetime.UTC)
        rows = [
            (
                user_id,
                issued,
                target,
                b["bucket_index"],
                json.dumps(b["l0_probs"]),
                json.dumps(b["l1_probs"]),
                json.dumps(b["l2_probs"]) if b.get("l2_probs") else None,
                version,
            )
            for b in buckets
        ]
        forecast_id = None
        with get_conn() as conn:
            with conn.cursor() as cur:
                if supports_receipts(cur):
                    forecast_id = str(uuid.uuid4())
                    psycopg2.extras.execute_batch(
                        cur,
                        _INSERT_LOG_SQL,
                        [
                            (*row, forecast_id, b["predicted_l0"], b["decision_policy"])
                            for row, b in zip(rows, buckets, strict=True)
                        ],
                    )
                else:
                    psycopg2.extras.execute_batch(cur, _INSERT_LEGACY_SQL, rows)
        return forecast_id
    except Exception as exc:
        # Driver errors can include parameter values and private label names.
        log.warning("prediction_log write failed (%s)", type(exc).__name__)
        return None


def _model_version(user_id: str | None = None) -> str:
    """
    Return a version string for the user's currently loaded model checkpoint.

    Checks for ONNX and PyTorch checkpoints in order of preference and uses
    the filename + Unix mtime so each nightly export gets a distinct version.
    """
    if not user_id:
        return "unknown"
    with checkpoint_snapshot(user_id) as ckpt_dir:
        names = (HMT_INT8_ONNX, HMT_FP32_ONNX, HMT_CALIBRATED)
        for name in names:
            if name == HMT_INT8_ONNX and not int8_is_servable(user_id):
                continue
            p = ckpt_dir / name
            if p.exists():
                return f"{name}@{int(p.stat().st_mtime)}"
    return "unknown"
