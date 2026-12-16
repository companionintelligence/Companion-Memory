"""Contract for the L0 choice returned by the 24-hour forecast endpoint."""

from __future__ import annotations

from psycopg2.extensions import cursor

# Bump the policy version when changing the decision rule or its parameters.
ARGMAX_POLICY = "argmax-v1"
PRIOR_POLICY = "prior-corrected-v1"
KNOWN_POLICIES = frozenset({ARGMAX_POLICY, PRIOR_POLICY})

# An upgraded sidecar can start before dbmate. Probe on the current transaction
# rather than caching a negative answer across migrations or a database restore.
_RECEIPT_COLUMNS_SQL = """
    SELECT count(*) = 3
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'hbpe.prediction_log'::regclass
      AND attname IN ('forecast_id', 'predicted_l0', 'decision_policy')
      AND NOT attisdropped
"""


def supports_receipts(cur: cursor) -> bool:
    cur.execute(_RECEIPT_COLUMNS_SQL)
    return bool(cur.fetchone()[0])
