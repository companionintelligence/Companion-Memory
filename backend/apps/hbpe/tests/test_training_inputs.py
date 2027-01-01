"""Owner-day training gates. PostgreSQL tests use only local temporary tables."""

import contextlib
import datetime
import os

import psycopg2
import pytest

from ci.hbpe.model import dataset, nightly_finetune, training_inputs
from ci.hbpe.model.training_inputs import TrainingInputs, TrainingInputsChanged
from ci.hbpe.pipeline import token_rollup

OWNER = "00000000-0000-0000-0000-000000000001"
OTHER = "00000000-0000-0000-0000-000000000002"
DAY = "2026-05-02"


def test_snapshot_is_owner_bound_single_use_and_requires_all_requested_days(
    monkeypatch,
):
    monkeypatch.setattr(training_inputs, "_versions", lambda *_: {DAY: b"original"})
    inputs = TrainingInputs(OWNER)
    with pytest.raises(TrainingInputsChanged):
        inputs.pin(OTHER, [DAY])
    with pytest.raises(TrainingInputsChanged):
        inputs.pin(OWNER, [DAY, "2026-05-01"])
    with pytest.raises(TrainingInputsChanged):
        inputs.verify(OWNER)
    inputs.pin(OWNER, [DAY])
    with pytest.raises(TrainingInputsChanged):
        inputs.pin(OWNER, [DAY])
    with pytest.raises(TrainingInputsChanged):
        inputs.verify(OTHER)
    inputs.verify(OWNER)


def test_nightly_skips_missing_or_pending_day_before_loading_adapter(monkeypatch):
    monkeypatch.setattr(training_inputs, "_versions", lambda *_: {})
    monkeypatch.setattr(
        nightly_finetune, "resolve_device", lambda *_: pytest.fail("started fit")
    )
    result = nightly_finetune._fine_tune(OWNER, datetime.date.fromisoformat(DAY), "cpu")
    assert result["skipped"] and not result["saved"]


@pytest.fixture
def pg(monkeypatch):
    socket = os.environ.get("HBPE_TEST_PG_SOCKET")
    if not socket or not os.path.isabs(socket):
        pytest.skip("set HBPE_TEST_PG_SOCKET to a local test server's socket directory")
    with (
        contextlib.closing(
            psycopg2.connect(
                host=socket, dbname="postgres", user="postgres", connect_timeout=3
            )
        ) as conn,
        conn.cursor() as cur,
    ):
        for module, names in (
            (training_inputs, ["_VERSIONS_SQL"]),
            (dataset, ["_DATES_SQL", "_DAY_SQL"]),
            (token_rollup, ["_LOAD_TOKENS_SQL"]),
        ):
            for attr in names:
                monkeypatch.setattr(
                    module,
                    attr,
                    getattr(module, attr)
                    .replace("hbpe.", "pg_temp.")
                    .replace("ci.users", "pg_temp.users"),
                )
            monkeypatch.setattr(
                module, "get_conn", lambda: contextlib.nullcontext(conn)
            )
        cur.execute("""
            CREATE TEMP TABLE users (
                id uuid PRIMARY KEY, deleted_at timestamptz,
                forecast_preferences jsonb DEFAULT '{"training":true}',
                forecast_generation bigint DEFAULT 0
            );
            CREATE TEMP TABLE token_stream (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, date date,
                seq_order smallint DEFAULT 0, level text DEFAULT 'L0', token_id text,
                soft_prob float4[] DEFAULT '{1}', bucket_idx smallint DEFAULT 1
            );
            CREATE TEMP TABLE reserialize_days (
                user_id uuid, date date, PRIMARY KEY (user_id, date)
            )
        """)
        cur.executemany("INSERT INTO users(id) VALUES (%s)", [(OWNER,), (OTHER,)])
        cur.executemany(
            "INSERT INTO token_stream (user_id, date, token_id) VALUES (%s, %s, %s)",
            [
                (OWNER, DAY, "WORK"),
                (OTHER, DAY, "SLEEP"),
                (OWNER, "2026-05-01", "ERRAND"),
            ],
        )
        yield cur
        conn.rollback()


def test_pending_rewrite_hides_stale_day_at_selection_and_lazy_read(pg):
    dates = dataset._fetch_dates(OWNER)
    assert dates == ["2026-05-01", DAY]
    pending = dataset.TokenStreamDataset(OWNER, dates)
    other = TrainingInputs(OTHER)
    other.pin(OTHER, [DAY])
    pg.execute("INSERT INTO reserialize_days VALUES (%s, %s)", (OWNER, DAY))
    assert dataset._fetch_dates(OWNER) == ["2026-05-01"]
    with pytest.raises(TrainingInputsChanged):
        pending[1]
    with pytest.raises(TrainingInputsChanged):
        TrainingInputs(OWNER).pin(OWNER, dates)
    assert dataset._fetch_dates(OTHER) == [DAY]
    assert dataset._fetch_day(OTHER, DAY)[0]["token_id"] == "SLEEP"
    other.verify(OTHER)


@pytest.mark.parametrize(
    "change", ["queued", "deleted", "reserialized", "corrected", "delayed"]
)
def test_change_after_selection_rejects_stale_candidate_even_when_queue_drained(
    pg, change
):
    inputs = TrainingInputs(OWNER)
    inputs.pin(OWNER, [DAY])
    inputs.verify(OWNER)
    pg.execute("INSERT INTO reserialize_days VALUES (%s, %s)", (OWNER, DAY))
    if change in {"deleted", "reserialized"}:
        pg.execute(
            "DELETE FROM token_stream WHERE user_id = %s AND date = %s", (OWNER, DAY)
        )
    if change == "reserialized":
        # Same payload, fresh row identity after a complete rewrite.
        pg.execute(
            "INSERT INTO token_stream (user_id, date, token_id) VALUES (%s,%s,'WORK')",
            (OWNER, DAY),
        )
    if change == "corrected":
        pg.execute(
            "UPDATE token_stream SET soft_prob = '{0.7}' WHERE user_id = %s AND date = %s",
            (OWNER, DAY),
        )
    if change == "delayed":
        pg.execute(
            "INSERT INTO token_stream (user_id,date,token_id,seq_order) VALUES (%s,%s,'SOCIAL',1)",
            (OWNER, DAY),
        )
    if change != "queued":
        pg.execute(
            "DELETE FROM reserialize_days WHERE user_id = %s AND date = %s",
            (OWNER, DAY),
        )
    with pytest.raises(TrainingInputsChanged):
        inputs.verify(OWNER)
    if change in {"deleted", "queued"}:
        assert DAY not in dataset._fetch_dates(OWNER)
    else:
        fresh = TrainingInputs(OWNER)
        fresh.pin(OWNER, [DAY])
        fresh.verify(OWNER)


def test_archetypes_reconstructed_without_stale_cache_or_other_owners(pg):
    today = datetime.datetime.now(datetime.UTC).date()
    day = today - datetime.timedelta(days=43)
    pg.execute("DELETE FROM token_stream")
    pg.executemany(
        "INSERT INTO token_stream (user_id, date, token_id) VALUES (%s,%s,%s)",
        [(OWNER, day, "WORK"), (OTHER, day, "SLEEP")],
    )
    assert token_rollup.fetch_rollup_days(OWNER)[0]["tokens"][0]["token_id"] == "WORK"
    pg.execute("INSERT INTO reserialize_days VALUES (%s, %s)", (OWNER, day))
    assert token_rollup.fetch_rollup_days(OWNER) == []
    assert token_rollup.fetch_rollup_days(OTHER)[0]["tokens"][0]["token_id"] == "SLEEP"


def test_large_queue_only_excludes_matching_days_and_recovers_after_three_rewrites(pg):
    # Synthetic distribution: 5,411 queued days, 131 overlap with 144 observed.
    pg.execute("DELETE FROM token_stream")
    pg.execute(
        """
        INSERT INTO token_stream (user_id,date,seq_order,token_id)
        SELECT %s, date '2026-01-01' - d, i, 'WORK'
        FROM generate_series(0,143) d,
             generate_series(1, CASE WHEN d < 2 THEN 125 WHEN d < 13 THEN 124
                                     WHEN d < 116 THEN 134 ELSE 133 END) i
    """,
        (OWNER,),
    )
    pg.execute(
        """
        INSERT INTO reserialize_days
        SELECT %s, date '2026-01-01' - d FROM generate_series(13,5423) d
    """,
        (OWNER,),
    )
    pg.execute("""
        SELECT count(*), count(q.user_id) FROM token_stream
        LEFT JOIN reserialize_days q USING (user_id, date)
    """)
    assert pg.fetchone() == (19140, 17526)
    assert len(dataset._fetch_dates(OWNER)) == 13
    with pytest.raises(dataset.InsufficientTrainingData, match="Need at least 16"):
        dataset.make_splits(OWNER)
    pg.execute(
        """
        UPDATE token_stream SET id = gen_random_uuid()
        WHERE user_id = %s AND date BETWEEN date '2026-01-01' - 15 AND date '2026-01-01' - 13
    """,
        (OWNER,),
    )
    pg.execute(
        """
        DELETE FROM reserialize_days
        WHERE user_id = %s AND date BETWEEN date '2026-01-01' - 15 AND date '2026-01-01' - 13
    """,
        (OWNER,),
    )
    splits = dataset.make_splits(OWNER)
    assert {name: len(days) for name, days in splits.items()} == {
        "train": 1,
        "val": 1,
        "test": 14,
    }
    inputs = TrainingInputs(OWNER)
    inputs.pin(OWNER, (day for days in splits.values() for day in days))
    inputs.verify(OWNER)


def test_missing_queue_fails_closed_instead_of_returning_unchecked_days(pg):
    pg.execute("DROP TABLE pg_temp.reserialize_days")
    with pytest.raises(psycopg2.errors.UndefinedTable):
        dataset._fetch_dates(OWNER)


def test_nightly_day_rewritten_during_optimizer_step_preserves_live_adapter(
    pg, tmp_path, monkeypatch
):
    import torch

    from ci.hbpe.model.vocab import _SPECIAL, _make_vocab

    pg.execute(
        """
        INSERT INTO token_stream (user_id,date,seq_order,level,token_id)
        VALUES (%s,%s,1,'L1','synthetic')
    """,
        (OWNER, DAY),
    )

    class Model(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.logits = torch.nn.Parameter(torch.ones(1, 2, 12))

        def forward(self, *_):
            pg.execute(
                "UPDATE token_stream SET id = gen_random_uuid() WHERE user_id=%s AND date=%s",
                (OWNER, DAY),
            )
            return self.logits, self.logits

    adapter = tmp_path / f"lora_{OWNER}.pt"
    adapter.write_bytes(b"previous")
    monkeypatch.setattr(
        nightly_finetune,
        "bundle_vocab",
        lambda _: _make_vocab([*_SPECIAL, "synthetic"]),
    )
    monkeypatch.setattr(nightly_finetune, "_load_calibrated", lambda *_: (Model(), 1.0))
    monkeypatch.setattr(nightly_finetune, "apply_lora", lambda _: None)
    monkeypatch.setattr(nightly_finetune, "adapter_identity", lambda *_: {})
    monkeypatch.setattr(nightly_finetune, "load_adapter", lambda *args, **kwargs: None)
    monkeypatch.setattr(
        nightly_finetune, "user_ckpt_dir", lambda *args, **kwargs: tmp_path
    )
    with pytest.raises(TrainingInputsChanged, match="during this run"):
        nightly_finetune._fine_tune(OWNER, datetime.date.fromisoformat(DAY), "cpu")
    assert list(tmp_path.iterdir()) == [adapter]
    assert adapter.read_bytes() == b"previous"


def test_pause_revokes_pending_publication_even_after_resume_and_keeps_other_owner(pg):
    mine = TrainingInputs(OWNER)
    mine.pin(OWNER, [DAY])
    other = TrainingInputs(OTHER)
    other.pin(OTHER, [DAY])
    pg.execute(
        "UPDATE users SET forecast_preferences = jsonb_build_object('paused', true, 'training', true), "
        "forecast_generation = forecast_generation + 1 WHERE id = %s",
        (OWNER,),
    )
    with pytest.raises(TrainingInputsChanged):
        mine.verify(OWNER)
    with pytest.raises(TrainingInputsChanged):
        TrainingInputs(OWNER).pin(OWNER, [DAY])
    other.verify(OTHER)
    pg.execute(
        "UPDATE users SET forecast_preferences = jsonb_build_object('training', true) WHERE id = %s",
        (OWNER,),
    )
    with pytest.raises(TrainingInputsChanged):
        mine.verify(OWNER)
    TrainingInputs(OWNER).pin(OWNER, [DAY])
