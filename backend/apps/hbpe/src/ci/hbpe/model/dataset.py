"""
HMT Dataset — loads token sequences from hbpe.token_stream for model training.

Provides:
  • TokenStreamDataset   — PyTorch Dataset over one split (train/val/test)
  • make_splits          — chronological split with 14 held-out observed dates

Split strategy (CI-HBPE-SPEC-001 §T2.1):
  1. Test  — the most recent 14 observed days (chronologically held-out).
  2. Val   — the latest 15% of the remaining dates, at least one date.
  3. Train — everything else.

Each sample is one day's full token sequence as a list of dicts:
  [{"level": "SOD", "token_id": "SOD", "soft_prob": [1.0], "bucket_idx": 0}, ...]

Implements T2.1 (CI-Server-oj3).
"""

from __future__ import annotations

from datetime import date
from typing import Literal

import psycopg2.extras

from ci.hbpe.database import get_conn
from ci.hbpe.model.training_inputs import ELIGIBLE_DAY, TrainingInputsChanged

Split = Literal["train", "val", "test"]

VAL_FRACTION = 0.15
TEST_DAYS = 14


class InsufficientTrainingData(ValueError):
    """The current corpus cannot supply a usable split. Retry after new data."""


def make_splits(user_id: str) -> dict[Split, list[str]]:
    """Split distinct observed dates once, before either training stage."""
    dates = sorted(set(_fetch_dates(user_id)))
    if len(dates) < TEST_DAYS + 2:
        raise InsufficientTrainingData(
            f"Only {len(dates)} days in hbpe.token_stream. "
            f"Need at least {TEST_DAYS + 2}."
        )

    remaining = dates[:-TEST_DAYS]
    n_val = max(1, round(len(remaining) * VAL_FRACTION))
    return {
        "train": remaining[:-n_val],
        "val": remaining[-n_val:],
        "test": dates[-TEST_DAYS:],
    }


def checkpoint_splits(checkpoint: dict) -> dict[Split, list[str]]:
    """Read exactly the candidate's dates. Never infer a legacy model's holdout."""
    manifest = checkpoint.get("split_manifest")
    if not isinstance(manifest, dict) or manifest.get("version") != 1:
        raise ValueError(
            "Missing or unsupported split manifest. Retrain before calibration."
        )
    splits: dict[Split, list[str]] = {}
    previous = ""
    for name in ("train", "val", "test"):
        days = manifest.get(name)
        if not isinstance(days, list) or not days:
            raise ValueError(f"Missing {name} dates in split manifest")
        for day in days:
            if (
                not isinstance(day, str)
                or date.fromisoformat(day).isoformat() != day
                or day <= previous
            ):
                raise ValueError(
                    "Expected strictly chronological, distinct split dates"
                )
            previous = day
        splits[name] = days.copy()
    if len(splits["test"]) != TEST_DAYS:
        raise ValueError("Incomplete test partition in split manifest")
    return splits


def load_checkpoint_splits(user_id: str, filename: str) -> dict[Split, list[str]]:
    """Load only metadata, without allocating tensors or querying today's corpus."""
    import torch

    from ci.hbpe.model.checkpoints import (
        HMT_CALIBRATED,
        HMT_CKPT,
        L0_MAE_CKPT,
        user_ckpt_dir,
    )

    if filename not in (L0_MAE_CKPT, HMT_CKPT, HMT_CALIBRATED):
        raise ValueError("Unknown checkpoint type")
    path = user_ckpt_dir(user_id) / filename
    return checkpoint_splits(torch.load(path, map_location="meta", weights_only=True))


class TokenStreamDataset:
    """
    Iterable dataset over one split's token sequences.

    Each item is a list of token dicts for one day, in seq_order:
        [{"level", "token_id", "soft_prob", "bucket_idx"}, ...]

    Usage:
        splits = make_splits(user_id)
        train_ds = TokenStreamDataset(user_id, splits["train"])
        for day_tokens in train_ds:
            ...
    """

    def __init__(
        self,
        user_id: str,
        dates: list[str],
        extra_sequences: list[list[dict]] | None = None,
    ) -> None:
        self.user_id = user_id
        self.dates = dates
        self.extra_sequences = extra_sequences or []

    def __len__(self) -> int:
        return len(self.dates) + len(self.extra_sequences)

    def __getitem__(self, idx: int) -> list[dict]:
        if idx < len(self.dates):
            return _fetch_day(self.user_id, self.dates[idx])
        return self.extra_sequences[idx - len(self.dates)]

    def __iter__(self):
        for day in self.dates:
            yield _fetch_day(self.user_id, day)
        yield from self.extra_sequences


# ── DB helpers ────────────────────────────────────────────────────────────────


_DATES_SQL = f"""
    SELECT DISTINCT date::text
    FROM hbpe.token_stream AS ts
    WHERE user_id = %s AND {ELIGIBLE_DAY}
    ORDER BY date
"""
_DAY_SQL = f"""
    SELECT level, token_id, soft_prob, bucket_idx
    FROM hbpe.token_stream AS ts
    WHERE user_id = %s AND date = %s AND {ELIGIBLE_DAY}
    ORDER BY seq_order, id
"""


def _fetch_dates(user_id: str) -> list[str]:
    """Return the owner's serialized dates with no pending rewrite."""
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(_DATES_SQL, (user_id,))
        return [row[0] for row in cur.fetchall()]


def _fetch_day(user_id: str, date: str) -> list[dict]:
    """Recheck eligibility at read time, even for previously pinned dates."""
    with get_conn() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(_DAY_SQL, (user_id, date))
            rows = [dict(r) for r in cur.fetchall()]
    if not rows:
        raise TrainingInputsChanged("Selected day missing or pending rewrite")
    return rows


def split_metadata(
    train_ds: TokenStreamDataset,
    val_ds: TokenStreamDataset,
    test_dates: list[str] | None,
) -> dict:
    """Include a copy of all three date lists in each atomic checkpoint save."""
    if test_dates is None:  # Keep standalone trainer calls backwards compatible.
        return {}
    metadata = {
        "split_manifest": {
            "version": 1,
            "train": train_ds.dates.copy(),
            "val": val_ds.dates.copy(),
            "test": test_dates.copy(),
        }
    }
    checkpoint_splits(metadata)
    return metadata
