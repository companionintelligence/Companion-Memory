"""
PowerPoint decks as Markdown for the parser: one ``##`` section per slide.

MarkItDown ships a PowerPoint converter, but the parser splits its output at
every heading. That puts speaker notes in sections of their own, leaves
slide-number comments in the text, and loses a text box that starts with ``#``.

Imported only in the conversion child, like MarkItDown itself.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any, BinaryIO

from markitdown import DocumentConverter, DocumentConverterResult, StreamInfo
from pptx import Presentation
from pptx.chart.chart import Chart
from pptx.enum.shapes import PP_PLACEHOLDER
from pptx.oxml import parse_xml
from pptx.shapes.autoshape import Shape
from pptx.shapes.base import BaseShape
from pptx.shapes.graphfrm import GraphicFrame
from pptx.shapes.group import GroupShape
from pptx.slide import Slide

_DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/main"
_DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
_RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

# The parser starts a section at each line that looks like a heading. A slide's
# own text must not: a leading space keeps "# of jars" a line of its slide.
_HEADING_LIKE = re.compile(r"^(?=#{1,3}\s)", re.MULTILINE)


class PptxSlidesConverter(DocumentConverter):
    """Each slide's text, tables, charts, diagrams and speaker notes."""

    def accepts(
        self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any
    ) -> bool:
        return (stream_info.extension or "").lower() == ".pptx"

    def convert(
        self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any
    ) -> DocumentConverterResult:
        slides = Presentation(file_stream).slides
        sections = (_section(number, slide) for number, slide in enumerate(slides, 1))
        return DocumentConverterResult(markdown="\n\n".join(filter(None, sections)))


def _section(number: int, slide: Slide) -> str:
    """The slide's heading and text, or "" for a slide with no words on it."""
    title = slide.shapes.title
    shapes = _reading_order(shape for shape in slide.shapes if shape != title)

    if title is not None:
        shapes.insert(0, title)

    blocks = [_shape_text(shape) for shape in shapes]
    notes = _notes(slide)

    if notes:
        blocks.append(f"Speaker notes:\n{notes}")

    body = "\n\n".join(filter(None, blocks))

    if not body:
        return ""

    heading = f"Slide {number}"
    # A title can run over several lines; a heading cannot.
    name = " ".join(title.text.split()) if title is not None else ""

    if name:
        heading = f"{heading}: {name}"

    # The title is in the body as well: a heading with nothing under it is not indexed.
    return f"## {heading}\n\n{_HEADING_LIKE.sub(' ', body)}"


def _notes(slide: Slide) -> str:
    # Reading notes_slide on a slide that has none would add one.
    if not slide.has_notes_slide:
        return ""

    frame = slide.notes_slide.notes_text_frame
    return _clean(frame.text) if frame is not None else ""


def _reading_order(shapes: Iterable[BaseShape]) -> list[BaseShape]:
    """Top to bottom, then left to right; the file's own order is the stacking order."""
    return sorted(shapes, key=lambda shape: (shape.top or 0, shape.left or 0))


def _clean(text: str) -> str:
    # python-pptx writes a line break within a paragraph as a vertical tab.
    return text.replace("\v", "\n").strip()


def _shape_text(shape: BaseShape) -> str:
    """What a shape says: its words, or for a picture or the like its alt text."""
    # PowerPoint fills the slide number in itself. It is not something said.
    if (
        shape.is_placeholder
        and shape.placeholder_format.type == PP_PLACEHOLDER.SLIDE_NUMBER
    ):
        return ""

    text = ""

    if isinstance(shape, GroupShape):
        members = map(_shape_text, _reading_order(shape.shapes))
        text = "\n\n".join(filter(None, members))
    elif isinstance(shape, Shape):
        text = _clean(shape.text_frame.text)
    elif isinstance(shape, GraphicFrame):
        if shape.has_table:
            rows = shape.table.rows
            text = _table([[cell.text for cell in row.cells] for row in rows])
        elif shape.has_chart:
            text = _chart(shape.chart)
        else:
            text = _diagram(shape)

    return text or " ".join(shape.element.xpath("./*[1]/p:cNvPr/@descr")).strip()


def _table(rows: list[list[str]]) -> str:
    """A Markdown table, the first row as its header."""
    if not any(cell.strip() for row in rows for cell in row):
        return ""

    lines = [
        "| "
        + " | ".join(" ".join(cell.split()).replace("|", "\\|") for cell in row)
        + " |"
        for row in rows
    ]
    lines.insert(1, "|" + " --- |" * len(rows[0]))
    return "\n".join(lines)


def _chart(chart: Chart) -> str:
    """The chart's title and the numbers behind it."""
    title = ""

    if chart.has_title and chart.chart_title.has_text_frame:
        title = _clean(chart.chart_title.text_frame.text)

    try:
        categories = chart.plots[0].categories
        series = list(chart.series)  # of every plot: a chart can mix two
        # Read once: python-pptx walks a series from the start on every access.
        columns = [one.values for one in series]
        rows = [["", *(one.name for one in series)]]

        for index, category in enumerate(categories):
            values = (
                column[index] if index < len(column) else None for column in columns
            )
            rows.append([str(category), *map(_number, values)])
    except (IndexError, KeyError, NotImplementedError, ValueError):
        # A kind of chart python-pptx does not read. Keep the rest of the deck.
        return title

    return "\n\n".join(filter(None, [title, _table(rows)]))


def _number(value: float | None) -> str:
    if value is None:
        return ""

    # is_integer() is False for inf and nan, which int() would choke on.
    return str(int(value)) if value.is_integer() else str(value)


def _diagram(frame: GraphicFrame) -> str:
    """The words of a SmartArt diagram, which live in a part of their own."""
    lines: list[str] = []

    for ids in frame.element.iter(f"{{{_DIAGRAM}}}relIds"):
        reference = ids.get(f"{{{_RELATIONSHIPS}}}dm", "")

        try:
            # python-pptx's parser: it does not resolve entities or fetch anything.
            root = parse_xml(frame.part.related_part(reference).blob)
        except (KeyError, SyntaxError):  # no such part, or not XML
            continue

        for paragraph in root.iter(f"{{{_DRAWING}}}p"):
            runs = paragraph.iter(f"{{{_DRAWING}}}t")
            lines.append("".join(run.text or "" for run in runs))

    return "\n".join(line for line in lines if line.strip())
