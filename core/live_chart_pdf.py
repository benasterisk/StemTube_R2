"""
PDF of a live chart (core/live_chart.build_live_chart): one A4 page whatever the song.

Each part is a coloured band on the left (name, bars, ×N) and rows of eight white cells,
one per bar, with the chord in large bold type; a heavier line after the fourth bar.
Two chords in a bar share the cell on either side of a diagonal. When the song has many
rows they get lower, never a second page.
"""

import io
import re
from typing import Dict, List

from reportlab.lib.colors import HexColor, black, white
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfgen import canvas

from core.chord_chart_pdf import _fonts_for_text

# One colour per kind of part, far apart from each other.
COLOURS = {
    'intro': '#222222', 'verse': '#0a45d6', 'chorus': '#9c27b0',
    'bridge': '#e8690b', 'solo': '#0a8f2f', 'outro': '#d3001b',
}
HIGHLIGHT = '#ffe600'
_ACCIDENTAL = re.compile(r'(^|/)([A-G])([#b])')
_FRENCH_ACCIDENTAL = re.compile(r'^(Do|Ré|Mi|Fa|Sol|La|Si)([#b])')


def _has_glyph(font: str, char: str) -> bool:
    face = getattr(pdfmetrics.getFont(font), 'face', None)
    table = getattr(face, 'charToGlyph', None)
    return bool(table) and ord(char) in table


def _fit(c, text: str, font: str, size: float, max_width: float, smallest: float = 5.0) -> float:
    while size > smallest and c.stringWidth(text, font, size) > max_width:
        size -= 0.5
    return size


def render_live_pdf(chart: Dict) -> bytes:
    regular, bold = _fonts_for_text()
    flat = '♭' if _has_glyph(bold, '♭') else 'b'
    sharp = '♯' if _has_glyph(bold, '♯') else '#'
    arrow = '◄ ' if _has_glyph(bold, '◄') else '< '

    def pretty(name: str) -> str:
        name = _ACCIDENTAL.sub(lambda m: m.group(1) + m.group(2) + (flat if m.group(3) == 'b' else sharp), name or '')
        return _FRENCH_ACCIDENTAL.sub(lambda m: m.group(1) + (flat if m.group(2) == 'b' else sharp), name)

    buf = io.BytesIO()
    page_w, page_h = A4
    c = canvas.Canvas(buf, pagesize=A4)
    c.setTitle(f"{chart.get('title', '')} - grille live")
    margin = 31.0

    # ── Header ──
    facts = ' · '.join(p for p in [pretty(chart.get('key') or ''),
                                   f"{chart['bpm']} BPM" if chart.get('bpm') else '',
                                   chart.get('signature') or ''] if p)
    c.setFillColor(black)
    c.setFont(bold, 13)
    c.drawRightString(page_w - margin, page_h - 53, facts)
    c.setFont(regular, 10)
    c.drawRightString(page_w - margin, page_h - 71, '1 case = 1 mesure')
    title = (chart.get('title') or '').upper()
    room = page_w - 2 * margin - c.stringWidth(facts, bold, 13) - 18
    c.setFont(bold, _fit(c, title, bold, 25, room, 11))
    c.drawString(margin, page_h - 56, title)
    subtitle = chart.get('subtitle') or ''
    c.setFont(regular, _fit(c, subtitle, regular, 11, page_w - 2 * margin - 110, 7))
    c.drawString(margin, page_h - 73, subtitle)
    c.setLineWidth(1.4)
    c.line(margin, page_h - 83, page_w - margin, page_h - 83)

    # ── Body: every row of every part must fit between the header and the footer ──
    sections: List[Dict] = chart.get('sections') or []
    top, bottom = page_h - 97, 58.0
    rows_total = max(1, sum(len(s['rows']) for s in sections))
    gap = 12.0
    row_h = min(56.0, (top - bottom - gap * max(0, len(sections) - 1)) / rows_total)
    if row_h < 24:
        gap = 5.0
        row_h = (top - bottom - gap * max(0, len(sections) - 1)) / rows_total
    row_h = max(row_h, 8.0)
    band_w = 71.0
    grid_x = margin + band_w + 6
    cell_w = (page_w - margin - grid_x) / 8

    y = top
    for section in sections:
        colour = HexColor(COLOURS.get(section['type'], '#222222'))
        rows = section['rows']
        height = len(rows) * row_h

        # Band: name, bars, ×N.
        c.setFillColor(colour)
        c.rect(margin, y - height, band_w, height, stroke=0, fill=1)
        c.setFillColor(white)
        name = section['name'].upper()
        count = 'boucle' if section.get('loop') else f"{section['bars']} mes."
        detail = section.get('detail') or ''
        times = f"×{section['repeat']}" if section.get('repeat', 1) > 1 else ''
        centre = margin + band_w / 2
        if height >= 50:
            c.setFont(bold, _fit(c, name, bold, 10.5, band_w - 6))
            c.drawCentredString(centre, y - 19, name)
            c.setFont(regular, 8.5)
            c.drawCentredString(centre, y - 31, count)
            if detail:
                c.drawCentredString(centre, y - 42, detail)
            if times:
                c.setFont(bold, 22)
                c.drawCentredString(centre, y - height + 14, times)
        elif height >= 24:
            size = _fit(c, name, bold, min(9.5, height * 0.34), band_w - 6)
            c.setFont(bold, size)
            c.drawCentredString(centre, y - height / 2 + 1.5, name)
            small = ' '.join(p for p in [count, detail, times] if p)
            c.setFont(regular, _fit(c, small, regular, min(7.5, height * 0.26), band_w - 4, 4))
            c.drawCentredString(centre, y - height / 2 - min(8.5, height * 0.3), small)
        else:
            line = ' '.join(p for p in [name, times] if p)
            c.setFont(bold, _fit(c, line, bold, max(5.0, height * 0.55), band_w - 4, 4))
            c.drawCentredString(centre, y - height / 2 - height * 0.18, line)

        for r, row in enumerate(rows):
            row_top = y - r * row_h
            for k, cell in enumerate(row):
                x = grid_x + k * cell_w
                c.setFillColor(HexColor(HIGHLIGHT) if cell.get('diff') else white)
                c.setStrokeColor(colour)
                c.setLineWidth(1.6)
                c.rect(x, row_top - row_h, cell_w, row_h, stroke=1, fill=1)
                c.setFillColor(black)
                middle = row_top - row_h / 2
                if cell.get('split'):
                    left, right = (pretty(p) for p in cell['split'])
                    size = min(row_h * 0.38, 21.0)
                    size = min(_fit(c, left, bold, size, cell_w * 0.5 - 6), _fit(c, right, bold, size, cell_w * 0.5 - 6))
                    c.setFont(bold, size)
                    c.drawCentredString(x + cell_w * 0.26, middle - size * 0.36, left)
                    c.drawCentredString(x + cell_w * 0.74, middle - size * 0.36, right)
                    c.setStrokeColor(black)
                    c.setLineWidth(0.8)
                    c.line(x + cell_w * 0.43, row_top - row_h * 0.2, x + cell_w * 0.57, row_top - row_h * 0.8)
                else:
                    text = pretty(cell.get('text') or '')
                    size = _fit(c, text, bold, min(row_h * 0.5, 28.0), cell_w - 7)
                    c.setFont(bold, size)
                    c.drawCentredString(x + cell_w / 2, middle - size * 0.36, text)
                if cell.get('doubt'):
                    size = max(5.5, min(10.0, row_h * 0.2))
                    c.setFillColor(HexColor(COLOURS['outro']))
                    c.setFont(bold, size)
                    c.drawRightString(x + cell_w - 3.5, row_top - size - 1.5, '?')
            if len(row) > 4:
                c.setStrokeColor(colour)
                c.setLineWidth(3.4)
                c.line(grid_x + 4 * cell_w, row_top, grid_x + 4 * cell_w, row_top - row_h)
            note = (section.get('notes') or {}).get(r)
            if note and len(row) <= 5:
                loop_note = note.startswith('tourner')
                c.setFillColor(colour if loop_note else black)
                size = min(14.0 if loop_note else 12.0, row_h * 0.34)
                room = page_w - margin - (grid_x + len(row) * cell_w + 12)
                c.setFont(bold, _fit(c, arrow + pretty(note), bold, size, room))
                c.drawString(grid_x + len(row) * cell_w + 12, row_top - row_h / 2 - size * 0.35, arrow + pretty(note))
        y -= height + gap

    # ── Footer: what the yellow cells and the "?" mean, and the form on one line ──
    c.setFillColor(black)
    x = margin
    legends = [pretty_legend for pretty_legend in (chart.get('legend') or [])]
    if legends:
        c.setFillColor(HexColor(HIGHLIGHT))
        c.setStrokeColor(black)
        c.setLineWidth(0.6)
        c.rect(x, 27, 15, 11, stroke=1, fill=1)
        c.setFillColor(black)
        x += 21
    left = ' ; '.join(legends)
    if chart.get('doubts'):
        left = (left + '   ' if left else '') + '? = à vérifier à l\'oreille'
    form = chart.get('form') or ''
    left_size = _fit(c, left, regular, 9.5, (page_w - 2 * margin) * 0.55, 6)
    c.setFont(regular, left_size)
    c.drawString(x, 29, left)
    used = (x - margin) + c.stringWidth(left, regular, left_size)
    c.setFont(regular, _fit(c, form, regular, 9.5, page_w - 2 * margin - used - 14, 5))
    c.drawRightString(page_w - margin, 29, form)

    c.showPage()
    c.save()
    return buf.getvalue()
