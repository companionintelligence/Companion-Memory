"""Exercise the real window SQL with HBPE_TEST_PG_SOCKET (local disposable Postgres)."""

import contextlib
import datetime
import os

import psycopg2
import pytest

from ci.hbpe import database
from ci.hbpe.pipeline import baselines, forecast_receipts, scoring


def test_score_first_eligible_issue_once_per_target(monkeypatch):
    socket = os.environ.get("HBPE_TEST_PG_SOCKET")
    if not socket or not os.path.isabs(socket):
        pytest.skip("set HBPE_TEST_PG_SOCKET to a local test server's socket directory")
    end = datetime.datetime(2026, 5, 3, tzinfo=datetime.UTC)
    day = datetime.timedelta(days=1)
    start = end - day
    with contextlib.closing(
        psycopg2.connect(
            host=socket, dbname="postgres", user="postgres", connect_timeout=3
        )
    ) as conn:
        # Only local temporary tables. Keep all writes in a rolled back transaction.
        with conn.cursor() as cur:
            cur.execute("""
                CREATE TEMP TABLE prediction_log (
                    id int GENERATED ALWAYS AS IDENTITY, user_id text,
                    predicted_at timestamptz, horizon_start timestamptz,
                    bucket_index smallint, l0_probs jsonb, l1_probs jsonb,
                    actual_l0 text, actual_l1 text, model_version text
                );
                CREATE TEMP TABLE reserialize_days (
                    user_id text, date date, PRIMARY KEY(user_id, date)
                );
                CREATE TEMP TABLE token_stream (
                    user_id text, date date, bucket_idx smallint, level text, token_id text
                );
                INSERT INTO token_stream VALUES
                    ('a', '2026-05-02', 0, 'L0', 'WORK'),
                    ('a', '2026-05-01', 0, 'L0', 'SLEEP'),
                    ('b', '2026-05-02', 0, 'L0', 'SLEEP');
                CREATE TEMP TABLE l1_clusters (user_id text, cluster_id text, label text);
                INSERT INTO l1_clusters VALUES ('other','cluster','private');
            """)
            cur.executemany(
                """INSERT INTO prediction_log
                     (user_id,predicted_at,horizon_start,bucket_index,l0_probs,l1_probs,
                      actual_l0,actual_l1,model_version)
                   VALUES (%s,%s,%s,%s,%s,'{}',%s,'cluster',%s)""",
                [
                    ("a", start - day, start, 0, '{"WORK":1}', "WORK", "logit"),
                    ("a", start - day / 2, start, 0, '{"SLEEP":1}', "WORK", "logit"),
                    ("a", start - day, start, 1, "{}", None, "logit"),
                    ("a", start - day / 2, start, 1, "{}", "WORK", "logit"),
                    ("a", start, start, 2, "{}", "WORK", "logit"),
                    ("b", start - day, start, 3, "{}", "WORK", "logit"),
                    ("a", start - day, start, 0, "{}", "WORK", "hmt_int8.onnx@1"),
                    ("a", start - day, start, 4, "{}", "WORK", "unknown"),
                    ("a", start - day * 2, start - day, 0, "{}", "WORK", "logit"),
                    ("a", start, end, 0, "{}", "WORK", "logit"),
                ],
            )
        monkeypatch.setattr(
            forecast_receipts,
            "_RECEIPT_COLUMNS_SQL",
            forecast_receipts._RECEIPT_COLUMNS_SQL.replace("hbpe.", "pg_temp."),
        )
        for attr in ("_FETCH_LEGACY_ROWS_SQL", "_COVERAGE_SQL"):
            monkeypatch.setattr(
                scoring, attr, getattr(scoring, attr).replace("hbpe.", "pg_temp.")
            )
        monkeypatch.setattr(
            baselines,
            "FIRST_ISSUES_SQL",
            scoring.FIRST_ISSUES_SQL.replace("hbpe.", "pg_temp."),
        )
        monkeypatch.setattr(
            baselines,
            "_OCCUPANCY_SQL",
            baselines._OCCUPANCY_SQL.replace("hbpe.", "pg_temp."),
        )
        monkeypatch.setattr(database, "get_conn", lambda: contextlib.nullcontext(conn))
        assert scoring._fetch_coverage(conn, "a", start, end, "logit") == (2, 1)
        assert scoring._fetch_coverage(conn, "a", start, end, "hmt") == (1, 1)
        assert scoring._fetch_coverage(conn, "a", start - day, start, "logit") == (1, 1)
        rows = scoring._fetch_scored_rows(conn, "a", start, end, "logit")
        assert len(rows) == 1
        assert rows[0]["actual_l1_label"] is None
        assert scoring.score_predictions(rows).brier == 0
        replay = baselines.fetch_actual_rows("a", start, end)
        assert sorted(r["bucket_index"] for r in replay) == [0, 1, 4]
        # Queued outcomes stay in denominators but cannot score or feed replay.
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO reserialize_days VALUES ('a', %s)", (start.date(),)
            )
        assert scoring._fetch_coverage(conn, "a", start, end, "logit") == (2, 0)
        assert not scoring._fetch_scored_rows(conn, "a", start, end, "logit")
        replay = baselines.fetch_actual_rows("a", start, end)
        assert len(replay) == 3
        assert all(r["actual_l0"] is None and r["actual_l1"] is None for r in replay)
        assert scoring._fetch_coverage(conn, "b", start, end, "logit") == (1, 1)
        assert [r["token_id"] for r in baselines.fetch_occupancy_rows("a")] == ["SLEEP"]
        assert len(baselines.fetch_occupancy_rows("b")) == 1
        conn.rollback()
