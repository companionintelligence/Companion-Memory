"""Exercise the conversion loop without lowering the test runner's resource limits."""

from __future__ import annotations

import os
import resource
from unittest.mock import Mock

import pytest

from ci.summary import parser_worker


def _run_child(monkeypatch: pytest.MonkeyPatch, failure: Exception) -> tuple[str, str]:
    from markitdown import FailedConversionAttempt, FileConversionException

    # A real converter may wrap MemoryError as one of several failed attempts.
    converter = Mock()
    converter.convert.side_effect = FileConversionException(
        attempts=[
            FailedConversionAttempt(converter, (ValueError, ValueError(), None)),
            FailedConversionAttempt(converter, (type(failure), failure, None)),
        ]
    )
    monkeypatch.setattr(resource, "setrlimit", Mock())
    for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
        monkeypatch.setenv(key, "64")
    monkeypatch.setattr(parser_worker, "_new_markitdown", lambda: converter)
    pipe = Mock()
    pipe.recv.side_effect = ["/tmp/document.pdf", EOFError()]
    parser_worker.serve(pipe, parser_worker.CONVERT_MEMORY_BYTES)
    pipe.send.assert_called_once()
    return pipe.send.call_args.args[0]


def test_wrapped_memory_error_retires_child(monkeypatch: pytest.MonkeyPatch) -> None:
    status, detail = _run_child(monkeypatch, MemoryError("private input"))

    assert status == "fatal"
    assert "more memory" in detail
    assert "private input" not in detail


def test_bad_document_keeps_worker_and_hides_document_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    status, detail = _run_child(monkeypatch, ValueError("private input MemoryError"))

    assert status == "error"
    assert "private input" not in detail


def test_worker_caps_native_threads_before_import(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(resource, "setrlimit", Mock())
    keys = ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS")
    for key in keys:
        monkeypatch.setenv(key, "64")

    def create() -> None:
        assert {os.environ[k] for k in keys} == {"1"}

    monkeypatch.setattr(parser_worker, "_new_markitdown", create)
    pipe = Mock()
    pipe.recv.side_effect = EOFError()
    parser_worker.serve(pipe, parser_worker.CONVERT_MEMORY_BYTES)
