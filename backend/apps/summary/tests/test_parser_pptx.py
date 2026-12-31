"""What the document parser makes of a PowerPoint deck."""

from __future__ import annotations

import base64
import io
import sys
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.enum.shapes import PP_PLACEHOLDER
from pptx.opc.package import Part
from pptx.opc.packuri import PackURI
from pptx.oxml import parse_xml
from pptx.util import Inches

from ci.summary import parser as parser_module
from ci.summary.parser import app
from ci.summary.parser_worker import _new_markitdown

PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

# A 1x1 PNG.
PIXEL = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

# Indexes into the default template's layouts.
TITLE_SLIDE, SECTION_HEADER, TITLE_ONLY, BLANK = 0, 2, 5, 6


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    """/parse with the real converters, run here: the child cannot start on macOS."""
    monkeypatch.setenv("PARSER_AUTH_SECRET", "s3cret")
    markitdown = _new_markitdown()

    async def convert(path: str) -> str:
        return markitdown.convert(path).text_content

    monkeypatch.setattr(parser_module._worker, "convert", convert)
    return TestClient(app)


def _parse(client: TestClient, deck: Any) -> Any:
    buffer = io.BytesIO()
    deck.save(buffer)
    response = client.post(
        "/parse",
        headers={"Authorization": "Bearer s3cret"},
        files={"file": ("deck.pptx", buffer.getvalue(), PPTX)},
        data={"mime_type": PPTX},
    )
    assert response.status_code == 200, response.text
    return response


def _slide(deck: Any, layout: int, title: str | None = None) -> Any:
    slide = deck.slides.add_slide(deck.slide_layouts[layout])
    if title is not None:
        slide.shapes.title.text = title
    return slide


def _slide_number(deck: Any, slide: Any, number: str) -> None:
    """The slide-number placeholder that PowerPoint's header and footer box adds."""
    placeholder = next(
        shape
        for shape in deck.slide_layouts[BLANK].placeholders
        if shape.placeholder_format.type == PP_PLACEHOLDER.SLIDE_NUMBER
    )
    slide.shapes.clone_placeholder(placeholder)
    slide.placeholders[placeholder.placeholder_format.idx].text = number


def _textbox(shapes: Any, text: str, top: float) -> None:
    box = shapes.add_textbox(Inches(1), Inches(top), Inches(5), Inches(0.5))
    box.text_frame.text = text


def test_each_slide_is_one_section_with_its_text_table_and_notes(
    client: TestClient,
) -> None:
    deck = Presentation()
    slide = _slide(deck, TITLE_SLIDE, "Q3 planning")
    slide.placeholders[1].text = "Prepared by the pantry team"
    slide.notes_slide.notes_text_frame.text = "Open with the walnut shortage"

    slide = _slide(deck, TITLE_ONLY, "Stock on hand")
    table = slide.shapes.add_table(
        2, 2, Inches(1), Inches(2), Inches(6), Inches(1)
    ).table
    for row, cells in enumerate([["Item", "Jars"], ["Quince | plum", "14"]]):
        for column, value in enumerate(cells):
            table.cell(row, column).text = value

    # A divider slide: the title is all there is to find.
    _slide_number(deck, _slide(deck, SECTION_HEADER, "Appendix: supplier list"), "3")
    _slide_number(deck, _slide(deck, BLANK), "4")  # nothing on it but its number
    slide = _slide(deck, BLANK)
    slide.notes_slide.notes_text_frame.text = "Nothing on the slide, only a note"

    sections = _parse(client, deck).json()["sections"]

    assert [(section["title"], section["text"]) for section in sections] == [
        (
            "Slide 1: Q3 planning",
            "Q3 planning\n\nPrepared by the pantry team\n\n"
            "Speaker notes:\nOpen with the walnut shortage",
        ),
        (
            "Slide 2: Stock on hand",
            "Stock on hand\n\n| Item | Jars |\n| --- | --- |\n| Quince \\| plum | 14 |",
        ),
        ("Slide 3: Appendix: supplier list", "Appendix: supplier list"),
        ("Slide 5", "Speaker notes:\nNothing on the slide, only a note"),
    ]


def test_slide_text_that_looks_like_a_heading_stays_on_its_slide(
    client: TestClient,
) -> None:
    deck = Presentation()
    # Vertical tab is how python-pptx writes a line break inside a title.
    slide = _slide(deck, TITLE_ONLY, "Harvest\vreview")
    _textbox(slide.shapes, "# of jars sold: 40", top=2)
    _textbox(slide.shapes, "## of lids\v### of labels", top=3)
    slide.notes_slide.notes_text_frame.text = "# of crates: ask Marta"

    (section,) = _parse(client, deck).json()["sections"]

    assert section["title"] == "Slide 1: Harvest review"
    for line in ("# of jars sold: 40", "## of lids", "### of labels", "# of crates"):
        assert line in section["text"]


def test_text_is_read_in_reading_order_and_out_of_groups_charts_and_pictures(
    client: TestClient,
) -> None:
    deck = Presentation()
    slide = _slide(deck, BLANK)
    _textbox(slide.shapes, "Second line down", top=2)
    _textbox(slide.shapes, "First line down", top=1)
    group = slide.shapes.add_group_shape()
    _textbox(group.shapes, "Inside a group", top=3)
    _textbox(group.shapes.add_group_shape().shapes, "Inside a group in it", top=4)

    chart = CategoryChartData()
    chart.categories = ["January", "February"]
    chart.add_series("Quince", [4, 7.5])
    frame = slide.shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED,
        Inches(1),
        Inches(5),
        Inches(4),
        Inches(2),
        chart,
    )
    frame.chart.has_title = True
    frame.chart.chart_title.text_frame.text = "Jars sold by month"

    picture = slide.shapes.add_picture(io.BytesIO(PIXEL), Inches(1), Inches(7))
    picture.element.xpath("./p:nvPicPr/p:cNvPr")[0].set(
        "descr", "Shelf of labelled jars"
    )

    (section,) = _parse(client, deck).json()["sections"]
    text = section["text"]

    assert section["title"] == "Slide 1"
    assert text.index("First line down") < text.index("Second line down")
    assert "Inside a group\n\nInside a group in it" in text
    assert (
        "Jars sold by month\n\n|  | Quince |\n| --- | --- |\n"
        "| January | 4 |\n| February | 7.5 |" in text
    )
    assert "Shelf of labelled jars" in text


def _draw_last_series_as_a_line(chart: Any) -> None:
    """PowerPoint's combo chart, a second plot over the first. python-pptx cannot make it."""
    (columns,) = chart._chartSpace.xpath("//c:barChart")
    line = parse_xml(
        '<c:lineChart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">'
        '<c:grouping val="standard"/></c:lineChart>'
    )
    line.append(columns.xpath("./c:ser")[-1])
    columns.addnext(line)


def test_a_chart_of_columns_and_a_line_keeps_both_and_their_gaps(
    client: TestClient,
) -> None:
    deck = Presentation()
    chart = CategoryChartData()
    chart.categories = ["January", "February", "March"]
    chart.add_series("Sold", [4, None, 9])
    chart.add_series("Target", [5, 6])  # stops before the categories do
    frame = _slide(deck, BLANK).shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED,
        Inches(1),
        Inches(1),
        Inches(4),
        Inches(2),
        chart,
    )
    _draw_last_series_as_a_line(frame.chart)

    (section,) = _parse(client, deck).json()["sections"]

    assert section["text"] == (
        "|  | Sold | Target |\n| --- | --- | --- |\n"
        "| January | 4 | 5 |\n| February |  | 6 |\n| March | 9 |  |"
    )


def _add_smartart(slide: Any, *labels: str) -> None:
    """A SmartArt diagram as PowerPoint stores one; python-pptx cannot make it."""
    drawing = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    diagram = 'xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"'
    related = (
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    )
    points = "".join(
        f"<dgm:pt><dgm:t><a:bodyPr/><a:p><a:r><a:t>{label}</a:t></a:r></a:p></dgm:t></dgm:pt>"
        for label in labels
    )
    data = Part(
        PackURI("/ppt/diagrams/data1.xml"),
        "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml",
        slide.part.package,
        f"<dgm:dataModel {diagram} {drawing}><dgm:ptLst>{points}</dgm:ptLst></dgm:dataModel>".encode(),
    )
    reference = slide.part.relate_to(
        data,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData",
    )
    slide.shapes._spTree.append(
        parse_xml(
            f'<p:graphicFrame xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
            f"{drawing} {diagram} {related}>"
            '<p:nvGraphicFramePr><p:cNvPr id="90" name="Diagram"/><p:cNvGraphicFramePr/><p:nvPr/>'
            '</p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm>'
            '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">'
            f'<dgm:relIds r:dm="{reference}" r:lo="" r:qs="" r:cs=""/>'
            "</a:graphicData></a:graphic></p:graphicFrame>"
        )
    )


def test_the_text_of_a_smartart_diagram_is_read(client: TestClient) -> None:
    deck = Presentation()
    _add_smartart(_slide(deck, BLANK), "Pick the fruit", "Fill the jars")

    (section,) = _parse(client, deck).json()["sections"]

    assert section["text"] == "Pick the fruit\nFill the jars"


def test_a_deck_without_words_is_reported_as_having_no_text(
    client: TestClient,
) -> None:
    deck = Presentation()
    _slide(deck, BLANK)

    response = _parse(client, deck)

    assert response.json()["sections"] == []
    assert response.headers["X-Parser-Reason"] == "no_text"


@pytest.mark.skipif(
    sys.platform in ("darwin", "win32"),
    reason="Darwin refuses the child's address-space cap, and Windows has none (see test_parser_limits.py)",
)
def test_the_conversion_child_reads_a_deck(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PARSER_AUTH_SECRET", "s3cret")
    deck = Presentation()
    _slide(deck, TITLE_ONLY, "Read in the child")

    (section,) = _parse(TestClient(app), deck).json()["sections"]

    assert section["text"] == "Read in the child"
