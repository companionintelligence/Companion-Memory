"""Contract tests for issued decisions, mixed versions and late backfill."""

from __future__ import annotations

import contextlib
import datetime
import json
import os
import uuid
from pathlib import Path

import psycopg2
import pytest

from ci.hbpe.buckets import BUCKETS_PER_DAY
from ci.hbpe.pipeline import forecast_receipts, histogram_api, scoring
from ci.hbpe.pipeline.forecast_receipts import PRIOR_POLICY

UTC = datetime.UTC
DAY = datetime.timedelta(days=1)
MIGRATION = (
    Path(__file__).resolve().parents[2]
    / "api/db/postgres/migrations/20261216062451_hbpe_forecast_issuance.sql"
)


class _Engine:
    last_model_version = "logit"
    last_still_learning = False

    def predict(self, *, horizon_start):
        return [
            {
                "bucket_index": i,
                "l0_probs": {"WORK": 0.3, "SLEEP": 0.7},
                "predicted_l0": "WORK",
                "decision_policy": PRIOR_POLICY,
                "l1_probs": {},
            }
            for i in range(BUCKETS_PER_DAY)
        ]


def test_decision_accuracy_uses_only_returned_choices():
    row = {
        "forecast_id": str(uuid.uuid4()),
        "l0_probs": {"SLEEP": 0.7, "WORK": 0.3},
        "decision_policy": PRIOR_POLICY,
        "predicted_l0": "WORK",
        "actual_l0": "WORK",
    }
    scored = scoring.score_predictions(
        [
            row,
            {**row, "forecast_id": None},
            {**row, "decision_policy": None},
            {**row, "decision_policy": "unrecognized"},
            {**row, "predicted_l0": None},
            {**row, "actual_l0": None},
        ]
    )
    assert scored.n_l0 == 5
    assert scored.l0_top1_acc == 0.0
    assert scored.brier == pytest.approx(0.98)
    assert scored.ece == pytest.approx(0.7)
    assert scored.issued_decision == {
        "n": 1,
        "accuracy": 1.0,
        "by_policy": {PRIOR_POLICY: {"n": 1, "correct": 1, "different_from_argmax": 1}},
    }
    assert row["forecast_id"] not in json.dumps(scored.as_dict())


def test_commit_failure_returns_untracked_forecast_without_logging_labels(
    monkeypatch, caplog
):
    class _Conn:
        def cursor(self):
            return contextlib.nullcontext(None)

    @contextlib.contextmanager
    def fail_on_commit():
        yield _Conn()
        raise RuntimeError("private-database-value")

    monkeypatch.setattr(histogram_api, "get_conn", fail_on_commit)
    monkeypatch.setattr(histogram_api, "supports_receipts", lambda cur: True)
    monkeypatch.setattr(histogram_api, "_pipeline_progress", lambda uid: None)
    monkeypatch.setattr(psycopg2.extras, "execute_batch", lambda *args: None)
    result = histogram_api.build_histogram(_Engine(), user_id="test")
    assert result["forecast_id"] is None
    assert len(result["buckets"]) == BUCKETS_PER_DAY
    assert "RuntimeError" in caplog.text
    assert "private-database-value" not in caplog.text


@pytest.fixture
def db(monkeypatch):
    socket = os.environ.get("HBPE_TEST_PG_SOCKET")
    if not socket or not os.path.isabs(socket):
        pytest.skip("set HBPE_TEST_PG_SOCKET to a local test server's socket directory")
    with contextlib.closing(
        psycopg2.connect(
            host=socket, dbname="postgres", user="postgres", connect_timeout=3
        )
    ) as conn:
        # Temporary objects only. Use the real SQL against pg_temp on this
        # session. Its explicit timezone catches naive timestamp binding.
        with conn.cursor() as cur:
            cur.execute("""
                SET TIME ZONE 'America/Los_Angeles';
                CREATE TEMP TABLE prediction_log (
                    id uuid DEFAULT gen_random_uuid(), user_id uuid NOT NULL,
                    predicted_at timestamptz, horizon_start timestamptz,
                    bucket_index smallint, model_version text,
                    l0_probs jsonb NOT NULL, l1_probs jsonb, l2_probs jsonb,
                    actual_l0 text, actual_l1 text, actual_l2 text
                );
                CREATE TEMP TABLE l1_clusters (user_id uuid, cluster_id uuid, label text);
            """)
        conn.commit()
        for module, keys in (
            (histogram_api, ("_INSERT_LOG_SQL", "_INSERT_LEGACY_SQL")),
            (forecast_receipts, ("_RECEIPT_COLUMNS_SQL",)),
            (scoring, ("_FETCH_ROWS_SQL", "_FETCH_LEGACY_ROWS_SQL", "_COVERAGE_SQL")),
        ):
            for key in keys:
                monkeypatch.setattr(
                    module, key, getattr(module, key).replace("hbpe.", "pg_temp.")
                )

        monkeypatch.setattr(histogram_api, "get_conn", lambda: conn)
        monkeypatch.setattr(histogram_api, "_pipeline_progress", lambda uid: None)
        yield conn


def _migrate(conn, *, up):
    before, after = MIGRATION.read_text().split("-- migrate:down")
    with conn, conn.cursor() as cur:
        cur.execute((before if up else after).replace("hbpe.", "pg_temp."))


def test_rolling_migration_and_immutable_forecasts(db):
    uid = str(uuid.uuid4())
    old = histogram_api.build_histogram(_Engine(), user_id=uid)
    assert old["forecast_id"] is None
    _migrate(db, up=True)
    with db.cursor() as cur:
        cur.execute("SELECT count(*), count(forecast_id) FROM pg_temp.prediction_log")
        assert cur.fetchone() == (BUCKETS_PER_DAY, 0)
    first = histogram_api.build_histogram(_Engine(), user_id=uid)
    refresh = histogram_api.build_histogram(_Engine(), user_id=uid)
    receipt = first["forecast_id"]
    assert uuid.UUID(receipt).version == 4
    assert receipt != refresh["forecast_id"]
    with db, db.cursor() as cur:
        cur.execute(
            """SELECT predicted_at, horizon_start, bucket_index, predicted_l0,
                      decision_policy, l0_probs
                 FROM pg_temp.prediction_log
                WHERE user_id = %s AND forecast_id = %s ORDER BY bucket_index""",
            (uid, receipt),
        )
        rows = cur.fetchall()
        assert len(rows) == BUCKETS_PER_DAY
        for row, bucket in zip(rows, first["buckets"], strict=True):
            assert row[0] == datetime.datetime.fromisoformat(first["generated_at"])
            assert row[1].astimezone(UTC).hour == 0
            assert row[2:] == (
                bucket["bucket_index"],
                bucket["predicted_l0"],
                bucket["decision_policy"],
                bucket["l0_probs"],
            )

        # Late observations still work. The probability-only first issue
        # prevents either later refresh from affecting decision accuracy.
        cur.execute("UPDATE pg_temp.prediction_log SET actual_l0='WORK'")
        target = rows[0][1].astimezone(UTC)
        selected = scoring._fetch_scored_rows(db, uid, target, target + DAY, "logit")
        assert len(selected) == BUCKETS_PER_DAY
        assert scoring.score_predictions(selected).issued_decision["n"] == 0
        assert not scoring._fetch_scored_rows(
            db, str(uuid.uuid4()), target, target + DAY, "logit"
        )

    for assignment in (
        "predicted_l0='SLEEP'",
        "forecast_id=NULL",
        "decision_policy='other'",
        "l0_probs='{}'",
        "model_version='hmt'",
        "user_id=gen_random_uuid()",
    ):
        with pytest.raises(psycopg2.errors.CheckViolation), db, db.cursor() as cur:
            cur.execute(
                f"UPDATE pg_temp.prediction_log SET {assignment} WHERE forecast_id=%s",
                (receipt,),
            )
    with pytest.raises(psycopg2.errors.CheckViolation), db, db.cursor() as cur:
        cur.execute(
            "UPDATE pg_temp.prediction_log SET forecast_id=gen_random_uuid() WHERE forecast_id IS NULL"
        )

    _migrate(db, up=False)
    assert histogram_api.build_histogram(_Engine(), user_id=uid)["forecast_id"] is None
    with db.cursor() as cur:
        cur.execute("SELECT count(*), count(actual_l0) FROM pg_temp.prediction_log")
        assert cur.fetchone() == (4 * BUCKETS_PER_DAY, 3 * BUCKETS_PER_DAY)
    _migrate(db, up=True)


def test_first_issued_decision_scored_once_despite_refresh(db):
    _migrate(db, up=True)
    uid = str(uuid.uuid4())
    first = histogram_api.build_histogram(_Engine(), user_id=uid)
    histogram_api.build_histogram(_Engine(), user_id=uid)
    with db, db.cursor() as cur:
        cur.execute(
            """UPDATE pg_temp.prediction_log SET actual_l0='WORK'
                WHERE bucket_index < 2 RETURNING horizon_start"""
        )
        target = cur.fetchone()[0].astimezone(UTC)
    rows = scoring._fetch_scored_rows(db, uid, target, target + DAY, "logit")
    assert scoring._fetch_coverage(db, uid, target, target + DAY, "logit") == (96, 2)
    assert len(rows) == 2 and all(
        str(r["forecast_id"]) == first["forecast_id"] for r in rows
    )
    scored = scoring.score_predictions(rows)
    assert scored.l0_top1_acc == 0.0
    assert scored.issued_decision["accuracy"] == 1.0
    assert scored.issued_decision["n"] == 2


def test_invalid_slot_rolls_back_the_entire_issue(db):
    _migrate(db, up=True)
    with db, db.cursor() as cur:
        cur.execute("ALTER TABLE pg_temp.prediction_log ADD CHECK (bucket_index <> 20)")
    result = histogram_api.build_histogram(_Engine(), user_id=str(uuid.uuid4()))
    assert result["forecast_id"] is None
    with db.cursor() as cur:
        cur.execute("SELECT count(*) FROM pg_temp.prediction_log")
        assert cur.fetchone()[0] == 0


def test_partial_and_duplicate_slot_responses_cannot_claim_a_receipt(db):
    _migrate(db, up=True)
    now = datetime.datetime(2026, 12, 10)
    buckets = _Engine().predict(horizon_start=now + DAY)
    uid = str(uuid.uuid4())
    for broken in (buckets[:-1], [buckets[0], *buckets[:-1]]):
        assert (
            histogram_api._log_prediction(uid, now, now + DAY, broken, "logit") is None
        )
    with db.cursor() as cur:
        cur.execute("SELECT count(*) FROM pg_temp.prediction_log")
        assert cur.fetchone()[0] == 0


def test_migrated_log_accepts_old_writers_and_keeps_unknown_choice(db):
    _migrate(db, up=True)
    target = datetime.datetime(2026, 12, 10, tzinfo=UTC)
    uid = str(uuid.uuid4())
    with db, db.cursor() as cur:
        cur.execute(
            histogram_api._INSERT_LEGACY_SQL,
            (uid, target - DAY, target, 0, '{"WORK":1}', "{}", None, "logit"),
        )
        cur.execute("UPDATE pg_temp.prediction_log SET actual_l0='WORK'")
    rows = scoring._fetch_scored_rows(db, uid, target, target + DAY, "logit")
    scored = scoring.score_predictions(rows)
    assert scored.n_l0 == 1
    assert scored.l0_top1_acc == 1.0
    assert scored.issued_decision["n"] == 0
    assert scored.issued_decision["accuracy"] is None
