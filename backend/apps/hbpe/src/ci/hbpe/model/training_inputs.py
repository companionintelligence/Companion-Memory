"""Owner-day eligibility for DB-backed training and dataset publication.

A pending day is stale even if it still has token rows. Re-serialization
replaces those rows with fresh IDs, so checking just the queue at the end of
a long fit would miss a deletion or correction already processed meanwhile.
"""

from __future__ import annotations

from collections.abc import Iterable

from ci.hbpe.database import get_conn

# All reads using this predicate alias the outer token stream as ts.
ELIGIBLE_DAY = """
    NOT EXISTS (
        SELECT 1 FROM hbpe.reserialize_days AS q
        WHERE q.user_id = ts.user_id AND q.date = ts.date
    )
"""

# Hash only the selected owner-days. Include the IDs to catch same-payload
# rewrites, and the actual model inputs to catch edits in place. Never persist
# the rows or hashes in the model, logs or task result. Include the owner’s
# consent generation so a pause followed by a resume still invalidates a fit.
_VERSIONS_SQL = f"""
    SELECT ts.date::text,
           sha256(convert_to(string_agg(
               json_build_array(u.forecast_generation, ts.id, ts.seq_order, ts.level, ts.token_id,
                                ts.soft_prob, ts.bucket_idx)::text,
               chr(10) ORDER BY ts.seq_order, ts.id
           ), 'UTF8'))
    FROM hbpe.token_stream AS ts
    JOIN ci.users u ON u.id = ts.user_id AND u.deleted_at IS NULL
    WHERE ts.user_id = %s AND ts.date = ANY(%s::date[]) AND {ELIGIBLE_DAY}
      AND u.forecast_preferences @> '{{"training":true}}'
      AND NOT u.forecast_preferences @> '{{"paused":true}}'
    GROUP BY ts.date
"""


class TrainingInputsChanged(ValueError):
    """Discard this attempt and rebuild from a fresh selection."""


def _versions(user_id: str, days: list[str]) -> dict[str, bytes]:
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(_VERSIONS_SQL, (user_id, days))
        return {day: bytes(digest) for day, digest in cur.fetchall()}


class TrainingInputs:
    """Single-use snapshot shared by the fit worker and its publisher."""

    def __init__(self, user_id: str):
        self._user_id = user_id
        self._versions: dict[str, bytes] | None = None

    def pin(self, user_id: str, dates: Iterable[str]) -> None:
        if user_id != self._user_id or self._versions is not None:
            raise TrainingInputsChanged("Invalid training input binding")
        days = sorted(set(dates))
        versions = _versions(user_id, days)
        if not versions or versions.keys() != set(days):
            raise TrainingInputsChanged("Training days missing or pending rewrite")
        self._versions = versions

    def verify(self, user_id: str) -> None:
        if user_id != self._user_id or not self._versions:
            raise TrainingInputsChanged("Unverified training inputs")
        if _versions(user_id, list(self._versions)) != self._versions:
            raise TrainingInputsChanged("Training inputs changed during this run")
