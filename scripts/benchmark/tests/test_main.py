"""Command line — what `python -m benchmark` prints reaches a file or a pipe."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parents[1]


def test_results_can_be_written_to_a_file() -> None:
    # Windows gives a redirected program a code page without the check mark.
    env = {**os.environ, "PYTHONIOENCODING": "cp1252"}
    env.pop("PYTHONUTF8", None)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "benchmark",
            "--persona",
            "personas/jordan_rivera.json",
            "--systems",
            "naive",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        encoding="utf-8",
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert "✓" in result.stdout
