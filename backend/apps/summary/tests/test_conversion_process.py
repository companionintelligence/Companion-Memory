"""Exercise the conversion loop without lowering the test runner's resource limits."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import Mock

import pytest
from pdfminer.pdfdocument import PDFPasswordIncorrect

from ci.summary import parser_worker

resource = pytest.importorskip(
    "resource",
    reason="The child limits its memory with setrlimit, which Windows lacks.",
)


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
    assert detail is parser_worker.ConversionIssue.MEMORY_LIMIT
    assert "more memory" in detail
    assert "private input" not in detail


def test_bad_document_keeps_worker_and_hides_document_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    status, detail = _run_child(monkeypatch, ValueError("private input MemoryError"))

    assert status == "error"
    assert detail is parser_worker.ConversionIssue.CONVERSION_FAILED
    assert "private input" not in detail


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        (
            UnicodeDecodeError("ascii", b"private input", 0, 1, "private input"),
            parser_worker.ConversionIssue.ENCODING,
        ),
        (
            PDFPasswordIncorrect("private input"),
            parser_worker.ConversionIssue.ENCRYPTED,
        ),
    ],
)
def test_wrapped_conversion_errors_are_classified_without_reflecting_details(
    monkeypatch: pytest.MonkeyPatch,
    failure: Exception,
    expected: parser_worker.ConversionIssue,
) -> None:
    status, detail = _run_child(monkeypatch, failure)
    assert status == "error"
    assert detail is expected
    assert "private input" not in detail


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("report.csv", b"row\n" * 16384 + b"\xc3"),  # incomplete last code point
        ("report.csv", b"row\n" * 16384 + b"caf\xe9"),  # not UTF-8
        ("report.csv", "a,b\n1,2".encode("utf-16")),
        ("report.md", "A\x00É".encode()),
        ("report.pdf", "AÉ".encode()),
    ],
)
def test_does_not_override_other_encodings_or_binary_documents(
    tmp_path: Path, name: str, data: bytes
) -> None:
    path = tmp_path / name
    path.write_bytes(data)
    assert not parser_worker._is_utf8_text(str(path))


def test_valid_utf8_after_an_ascii_prefix_still_converts_as_a_csv(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # MarkItDown samples 4096 bytes to choose the encoding. This CSV is
    # ASCII in the sample, and its first UTF-8 character straddles 64 KiB.
    path = tmp_path / "late.csv"
    data = b"a,b\n" * 16383 + b"caf" + "é,2\n".encode()
    path.write_bytes(data)
    monkeypatch.setattr(resource, "setrlimit", Mock())
    for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
        monkeypatch.setenv(key, "64")
    pipe = Mock()
    pipe.recv.side_effect = [str(path), EOFError()]
    parser_worker.serve(pipe, parser_worker.CONVERT_MEMORY_BYTES)

    pipe.send.assert_called_once()
    status, markdown = pipe.send.call_args.args[0]
    assert status == "ok"
    assert "| café | 2 |" in markdown
    assert path.read_bytes() == data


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
