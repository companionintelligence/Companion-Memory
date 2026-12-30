"""Synthetic boundary cases for skipping impossible redaction matches."""

import pytest

from ci.hbpe.model.redaction import Redactor


@pytest.mark.parametrize(
    ("text", "expected", "counts"),
    [
        ("a'" * 128, "a'" * 128, {}),
        ("o'brien@example.test a%40b.invalid", "[EMAIL] [EMAIL]", {"email": 2}),
        ("n%40example.test", "[EMAIL]", {"email": 1}),
        ("https://localhost?q=abc", "https://localhost", {"url": 1}),
        ("example.test?q=abc", "example.test", {"url": 1}),
        (
            '"Admin password" "fictional only"',
            '"Admin password" "[SECRET]"',
            {"secret": 1},
        ),
        ("pin:12345678901," * 17, "pin:[SECRET],", {"phone": 17, "secret": 1}),
        ("12345678901 876", "[PHONE] 876", {"phone": 1}),
        ("123456789012", "123456789012", {}),
        ("4222222222222", "[CARD]", {"card": 1}),
        ("١٢٣٤٥٦٧٨٩٠١", "[PHONE]", {"phone": 1}),
        ("４１１１ １１１１ １１１１ １１１１", "[CARD]", {"card": 1}),
        ("12345678901,4222222222222", "[PHONE],[CARD]", {"phone": 1, "card": 1}),
    ],
)
def test_redaction_preserves_text_counts_and_idempotence(
    text: str, expected: str, counts: dict[str, int]
) -> None:
    redactor = Redactor()
    assert redactor.redact(text) == (expected, counts)
    assert redactor.redact(expected) == (expected, {})
