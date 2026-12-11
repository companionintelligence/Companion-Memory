"""An event counts toward the hour it happened in, not only the hour it changed.

Imported history is written at import time, so `created_at` and `updated_at`
say nothing about when an imported event took place. Before this, an hour of
imported history read as empty and the summary backfill stored nothing for it.
"""

import os
import re
from datetime import UTC, datetime
from uuid import uuid4

import psycopg2
import psycopg2.extras
import pytest

from ci.summary.summary_sources import SUMMARY_SOURCES

QUERY = {source.name: source.query for source in SUMMARY_SOURCES}["events"]
USER = "00000000-0000-4000-8000-000000000002"
START = datetime(2026, 12, 7, 9, tzinfo=UTC)
END = datetime(2026, 12, 7, 10, tzinfo=UTC)
IMPORTED_AT = datetime(2026, 12, 9, 14, 30, tzinfo=UTC)


def test_events_match_the_hour_they_start_in_or_the_hour_they_changed_in():
    query = " ".join(QUERY.split())

    assert "GREATEST(ev.created_at, ev.updated_at) >= :start" in query
    assert "ev.start_time >= :start AND ev.start_time < :end" in query
    # A forecast or an inferred event did not happen in the hour it names.
    occurrence = query[query.index("ev.start_time >= :start") :]
    assert "ev.is_predicted IS NOT TRUE" in occurrence
    assert "ev.is_inferred IS NOT TRUE" in occurrence


@pytest.fixture
def pg():
    """The same disposable database the macOS query test reads."""
    url = os.environ.get("MACOS_TEST_DATABASE_URL")
    if not url:
        pytest.skip(
            "MACOS_TEST_DATABASE_URL must point to an empty disposable PostgreSQL database"
        )
    conn = psycopg2.connect(url)
    with conn.cursor() as cur:
        cur.execute("CREATE SCHEMA ci")
    try:
        yield conn
    finally:
        conn.rollback()
        conn.close()


def test_an_imported_event_lands_in_the_hour_it_happened(pg):
    with pg.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute("""
            CREATE TABLE ci.entities (entity_id uuid, name text, description text);
            CREATE TABLE ci.events (
                event_id uuid, user_id uuid, event_type text,
                start_time timestamptz, end_time timestamptz, location_name text,
                status text, is_all_day boolean, is_predicted boolean,
                is_inferred boolean, source_system text,
                created_at timestamptz, updated_at timestamptz,
                is_deleted boolean NOT NULL DEFAULT false
            )
        """)

        def event(name, start, changed, **flags):
            event_id = str(uuid4())
            cur.execute(
                "INSERT INTO ci.entities (entity_id, name) VALUES (%s, %s)",
                (event_id, name),
            )
            cur.execute(
                """
                INSERT INTO ci.events (event_id, user_id, start_time, source_system,
                    is_predicted, is_inferred, is_deleted, created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    event_id,
                    flags.get("user", USER),
                    start,
                    flags.get("source", "calendar"),
                    flags.get("predicted"),
                    flags.get("inferred"),
                    flags.get("deleted", False),
                    changed,
                    changed,
                ),
            )

        event("Imported standup", "2026-12-07T09:00Z", IMPORTED_AT)
        event("Moved during the hour", "2026-12-21T15:00Z", "2026-12-07T09:20Z")
        event(
            "Forecast lunch", "2026-12-07T09:30Z", "2026-12-06T02:30Z", predicted=True
        )
        event("Inferred commute", "2026-12-07T09:40Z", IMPORTED_AT, inferred=True)
        event("Deleted call", "2026-12-07T09:10Z", IMPORTED_AT, deleted=True)
        event("Another account", "2026-12-07T09:15Z", IMPORTED_AT, user=str(uuid4()))
        event("Next hour", "2026-12-07T10:00Z", IMPORTED_AT)
        event("App usage", "2026-12-07T09:05Z", IMPORTED_AT, source="macos_activity")

        sql = re.sub(r":(user_id|start|end|limit)\b", r"%(\1)s", QUERY)
        cur.execute(sql, {"user_id": USER, "start": START, "end": END, "limit": 100})

        assert sorted(row["title"] for row in cur.fetchall()) == [
            "Imported standup",
            "Moved during the hour",
        ]
