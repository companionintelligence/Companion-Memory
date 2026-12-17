"""
Actuals backfill — Phase 5a (T5.1).

Every ``/histogram`` response logs 96 forecast buckets to ``hbpe.prediction_log``
with ``actual_l0/l1/l2`` left NULL.  The nightly job joins each elapsed day's
15-minute predictions to eligible observed tokens. It revises mutable
``actual_*`` outcomes while preserving the issued forecast and its probabilities.
A queued day may still contain stale tokens and remains unscorable until
the queue drains.

Join semantics
--------------
A prediction row forecasts bucket ``bucket_index`` of the calendar day
``horizon_start::date`` (the forecast window begins at midnight tonight — see
``histogram_api.build_histogram``).  The observed labels for that bucket live in
``hbpe.token_stream`` at ``(user_id, date = horizon_start::date,
bucket_idx = bucket_index)``.  A bucket may carry several event-derived tokens
per level; we take the dominant one — highest ``soft_prob`` first, then earliest
``seq_order`` — so ties resolve deterministically.  ``token_id`` for an L0 token
is the L0 class name; for L1/L2 it is the cluster UUID (matching what the
histogram probability distributions are keyed by).

A window has "elapsed" once its whole calendar day is in the past
(``horizon_start::date < CURRENT_DATE`` in UTC), guaranteeing the nightly
serialize for that day has had a chance to run.

Spec: CI-HBPE-SPEC-001 §T5.1; subsystem plan §6 success metric
(≥95% of buckets whose window has elapsed are backfilled, rolling 7 d).
"""

from __future__ import annotations

import logging

from ci.hbpe.database import get_conn
from ci.hbpe.model.training_inputs import ELIGIBLE_DAY

log = logging.getLogger(__name__)

# Default lookback: only re-scan recently-elapsed days so a nightly run is cheap
# and idempotent.  Days older than this are assumed already backfilled (or
# permanently un-backfillable — the user had no token_stream coverage that day).
DEFAULT_LOOKBACK_DAYS = 14

# The outer prediction log uses alias p. Preserve elapsed slots for coverage
# while withholding outcomes on days whose source is being corrected.
ACTUAL_DAY_ELIGIBLE = """
    NOT EXISTS (
        SELECT 1 FROM hbpe.reserialize_days q
        WHERE q.user_id = p.user_id
          AND q.date = (p.horizon_start AT TIME ZONE 'UTC')::date
    )
"""

# Pick one winner per level per observed slot, not three index scans per
# forecast refresh. Revisit even fully populated outcomes after a rewrite.
# The absence of a token is not evidence of a confirmed source deletion.
_BACKFILL_SQL = f"""
    WITH dominant AS (
        SELECT DISTINCT ON (ts.date, ts.bucket_idx, ts.level)
               ts.date, ts.bucket_idx, ts.level, ts.token_id
        FROM hbpe.token_stream ts
        WHERE ts.user_id = %(user_id)s
          AND ts.date < (NOW() AT TIME ZONE 'UTC')::date
          AND ts.date >= (NOW() AT TIME ZONE 'UTC')::date - %(lookback)s::int
          AND ts.level IN ('L0', 'L1', 'L2')
          AND {ELIGIBLE_DAY}
        ORDER BY ts.date, ts.bucket_idx, ts.level, ts.soft_prob[1] DESC NULLS LAST,
                 ts.seq_order, ts.token_id
    ),
    observed AS (
        SELECT date, bucket_idx,
               MAX(token_id) FILTER (WHERE level = 'L0') AS actual_l0,
               MAX(token_id) FILTER (WHERE level = 'L1') AS actual_l1,
               MAX(token_id) FILTER (WHERE level = 'L2') AS actual_l2
        FROM dominant
        GROUP BY date, bucket_idx
    )
    UPDATE hbpe.prediction_log p
    SET actual_l0 = o.actual_l0,
        actual_l1 = o.actual_l1,
        actual_l2 = o.actual_l2
    FROM observed o
    WHERE p.user_id = %(user_id)s
      AND (p.horizon_start AT TIME ZONE 'UTC')::date = o.date
      AND p.bucket_index = o.bucket_idx
      AND o.actual_l0 IS NOT NULL
      AND (p.actual_l0, p.actual_l1, p.actual_l2)
          IS DISTINCT FROM (o.actual_l0, o.actual_l1, o.actual_l2)
"""

_COVERAGE_SQL = f"""
    SELECT COUNT(*) AS elapsed,
           COUNT(*) FILTER (
               WHERE p.actual_l0 IS NOT NULL AND {ACTUAL_DAY_ELIGIBLE}
           ) AS filled
    FROM hbpe.prediction_log p
    WHERE p.user_id = %(user_id)s
      AND (p.horizon_start AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      AND (p.horizon_start AT TIME ZONE 'UTC')::date
          >= (NOW() AT TIME ZONE 'UTC')::date - %(lookback)s::int
"""


def backfill_prediction_actuals(
    user_id: str,
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
) -> dict:
    """
    Backfill ``actual_l0/l1/l2`` on elapsed-window ``prediction_log`` rows from
    observed ``token_stream`` labels for *user_id*.

    Idempotent: re-running only rewrites rows whose observed labels changed
    (e.g. a day re-serialized after new events arrived).

    Args:
        user_id:       User UUID string.
        lookback_days: Only reconsider prediction days within this many days of
                       today; older days are assumed settled.

    Returns:
        ``{"user_id", "updated", "elapsed", "filled", "coverage"}`` where
        ``coverage`` is ``filled / elapsed`` (0.0 when no elapsed buckets), the
        eligible fraction tracked against the §6 ≥0.95 success metric.
    """
    with get_conn() as conn:
        with conn.cursor() as cur:
            params = {"user_id": user_id, "lookback": lookback_days}
            cur.execute(_BACKFILL_SQL, params)
            updated = cur.rowcount or 0

            cur.execute(_COVERAGE_SQL, params)
            elapsed, filled = cur.fetchone()

    elapsed = int(elapsed or 0)
    filled = int(filled or 0)
    coverage = (filled / elapsed) if elapsed else 0.0

    log.info(
        "actuals backfill user=%s updated=%d elapsed=%d filled=%d coverage=%.3f",
        (user_id or "?")[:8],
        updated,
        elapsed,
        filled,
        coverage,
    )
    if elapsed and coverage < 0.95:
        log.warning(
            "actuals coverage %.1f%% below §6 target (95%%) for user=%s "
            "(elapsed=%d filled=%d) — likely token_stream gaps",
            coverage * 100,
            (user_id or "?")[:8],
            elapsed,
            filled,
        )

    return {
        "user_id": user_id,
        "updated": updated,
        "elapsed": elapsed,
        "filled": filled,
        "coverage": round(coverage, 4),
    }
