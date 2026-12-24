"""Writes the logo's SVG files, the wordmark's letters outlined to paths so they need no font ("make brand"),
the favicon's, which needs none, and the maskable app icon's, which app-icons.mjs rasterizes with the app's
other icons.

Not part of the build: its output is committed, and it runs again only when the logo changes.
"""
# The geometry is the look and feel's.

import hashlib
import io
import math
import re
import sys
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# The Makefile downloads it from google/fonts at commit f2b2c93db528b83e98aba39a5d17ca0decd5ca63.
FONT_SHA256 = "413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682"
AXES = {"wght": 800, "opsz": 64, "wdth": 100}

WORD = "shit"
SIZE = 64  # px; the wordmark's units are px at this font size
LETTER_SPACING = -1.5
STROKE_LEFT, STROKE_RIGHT, STROKE_TOP, STROKE_HEIGHT = 14, 18, 4, 58

UPPER_PASS = "M3 6 C50 2 120 2 172 5 C177 6 179 10 176 13 C178 17 177 22 173 24 C120 25 55 27 4 26 C0 22 2 17 1 14 C1 10 1 7 3 6 Z"
LOWER_PASS = "M26 17 C80 14 150 13 197 16 C201 19 200 24 198 27 C200 31 199 35 195 37 C150 38 85 39 28 38 C22 36 24 32 22 29 C23 24 21 19 26 17 Z"

INK, CHALK, MARKER = "#1B1A17", "#EDEAE0", "#FFE45C"
LIGHT_OPACITY = (0.7, 0.7)
DARK_OPACITY = (0.3, 0.25)

PAPER, PEN_COLLAR, OVERLAP = "#FBFAF7", "#5C5A52", "#E8A800"
FAVICON_BOX = 32
FAVICON_PASSES = (-1, 3, 34, 26)  # x, y, width, height of the passes' box
PASSES_TILT = -12  # degrees, about the centre of the view box
# The pen is drawn upright and placed by translate(16.5 15) rotate(40) scale(0.88) translate(-19.5 -14).
PEN_AT, PEN_TILT, PEN_SCALE, PEN_ORIGIN = (16.5, 15), 40, 0.88, (19.5, 14)
PEN_OUTLINE, PEN_TIP_OUTLINE = 3, 1.4
PEN_TIP = "M15.5 19 H23.5 V22.5 L16.5 26.5 H15.5 Z"
PEN_SHAPES = f"M15 1 H24 V16 H15 Z M15 16 H24 V19 H15 Z {PEN_TIP}"
# A maskable icon keeps the centred circle 80% as wide as the square, whatever shape the phone cuts.
MASKABLE_RADIUS = FAVICON_BOX * 0.4
# Past this much shrinking the mark is too small to read, so a change that needs it is rejected.
MASKABLE_MIN_SCALE = 0.5

WEB = Path(__file__).resolve().parent.parent


def num(v):
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def load_font(path):
    data = Path(path).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest != FONT_SHA256:
        sys.exit(f"font checksum {digest}, want {FONT_SHA256}")
    return instancer.instantiateVariableFont(TTFont(io.BytesIO(data)), AXES)


def outline(glyphs, name, scale, x, baseline):
    pen = SVGPathPen(glyphs, ntos=num)
    glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, baseline)))
    return pen.getCommands()


def bounds(glyphs, name):
    pen = BoundsPen(glyphs)
    glyphs[name].draw(pen)
    return pen.bounds


def passes(x, y, w, h, opacity, attrs):
    return (
        f'<g{attrs}><svg x="{num(x)}" y="{num(y)}" width="{num(w)}" height="{num(h)}" viewBox="0 0 200 40" '
        f'preserveAspectRatio="none">'
        f'<path class="upper" d="{UPPER_PASS}" fill="{MARKER}" opacity="{opacity[0]}"/>'
        f'<path class="lower" d="{LOWER_PASS}" fill="{MARKER}" opacity="{opacity[1]}"/></svg></g>'
    )


def wordmark(font):
    glyphs = font.getGlyphSet()
    cmap = font.getBestCmap()
    upm = font["head"].unitsPerEm
    scale = SIZE / upm
    # The line box is 1em high and the content area sits centred in it, as CSS lays out line-height: 1.
    hhea = font["hhea"]
    baseline = (SIZE - (hhea.ascent - hhea.descent) * scale) / 2 + hhea.ascent * scale

    x = STROKE_LEFT
    letters = []
    for i, ch in enumerate(WORD):
        name = cmap[ord(ch)]
        letters.append(outline(glyphs, name, scale, x, baseline))
        x += font["hmtx"][name][0] * scale + (LETTER_SPACING if i < len(WORD) - 1 else 0)
        top = baseline - bounds(glyphs, name)[3] * scale
        if top < 0:
            sys.exit(f"{ch!r} rises above the line box")
    width = x + STROKE_RIGHT
    word = x - STROKE_LEFT
    return width, letters, word


def wordmark_svg(width, letters, word, fill, opacity, blend):
    paths = "".join(f'<path d="{d}"/>' for d in letters)
    attrs = f' class="marker" style="mix-blend-mode:{blend}"' if blend else ' class="marker"'
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {num(width)} {SIZE}" '
        f'width="{num(width)}" height="{SIZE}">'
        f'<g fill="{fill}">{paths}</g>'
        f"{passes(0, STROKE_TOP, word + STROKE_LEFT + STROKE_RIGHT, STROKE_HEIGHT, opacity, attrs)}"
        "</svg>\n"
    )


def favicon_mark():
    # No tile, and opaque passes: they stay bright on a dark tab bar, where translucent ones turn olive.
    x, y, w, h = FAVICON_PASSES
    c = FAVICON_BOX / 2
    px, py = PEN_AT
    ox, oy = PEN_ORIGIN
    return (
        f'<g transform="rotate({PASSES_TILT} {num(c)} {num(c)})">'
        f'<svg x="{num(x)}" y="{num(y)}" width="{num(w)}" height="{num(h)}" viewBox="0 0 200 40" '
        f'preserveAspectRatio="none" overflow="visible">'
        f'<defs><clipPath id="up"><path d="{UPPER_PASS}"/></clipPath></defs>'
        f'<path d="{UPPER_PASS}" fill="{MARKER}"/>'
        f'<path d="{LOWER_PASS}" fill="{MARKER}"/>'
        f'<path d="{LOWER_PASS}" fill="{OVERLAP}" clip-path="url(#up)"/></svg></g>'
        f'<g transform="translate({num(px)} {num(py)}) rotate({PEN_TILT}) scale({PEN_SCALE}) translate(-{num(ox)} -{num(oy)})">'
        f'<path d="{PEN_SHAPES}" fill="none" stroke="{PAPER}" stroke-width="{num(PEN_OUTLINE)}" stroke-linejoin="round"/>'
        f'<rect x="15" y="1" width="9" height="15" rx="2" fill="{INK}"/>'
        f'<rect x="15" y="16" width="9" height="3" fill="{PEN_COLLAR}"/>'
        f'<path d="{PEN_TIP}" fill="{MARKER}" stroke="{INK}" stroke-width="{num(PEN_TIP_OUTLINE)}" stroke-linejoin="round"/></g>'
    )


def favicon_svg(mark):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {FAVICON_BOX} {FAVICON_BOX}">{mark}</svg>\n'


def curve_points(d, steps=200):
    """Points along the cubic Béziers of one of the passes' paths (an M, then C segments)."""
    v = [float(n) for n in re.findall(r"-?\d+(?:\.\d+)?", d)]
    prev = (v[0], v[1])
    points = [prev]
    for i in range(2, len(v), 6):
        p1, p2, p3 = (v[i], v[i + 1]), (v[i + 2], v[i + 3]), (v[i + 4], v[i + 5])
        for k in range(1, steps + 1):
            t = k / steps
            u = 1 - t
            points.append(tuple(
                u**3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t**3 * e
                for a, b, c, e in zip(prev, p1, p2, p3)
            ))
        prev = p3
    return points


def pen_corners():
    """The corners of PEN_SHAPES, which is made of absolute M, H, V and L commands."""
    x = y = 0.0
    corners = []
    for cmd, arg in re.findall(r"([MHVL])\s*([-\d.]+(?:\s+[-\d.]+)?)", PEN_SHAPES):
        v = [float(n) for n in arg.split()]
        if cmd == "H":
            x = v[0]
        elif cmd == "V":
            y = v[0]
        else:
            x, y = v
        corners.append((x, y))
    return corners


def mark_reach():
    """How far the mark reaches from the centre of the view box: the passes' curves, and the pen's
    corners with its paper outline, whose round joins reach half its width past them."""
    c = FAVICON_BOX / 2
    x, y, w, h = FAVICON_PASSES
    a = math.radians(PASSES_TILT)
    reach = 0.0
    for d in (UPPER_PASS, LOWER_PASS):
        for px, py in curve_points(d):
            px, py = x + px * w / 200 - c, y + py * h / 40 - c
            reach = max(reach, math.hypot(px * math.cos(a) - py * math.sin(a), px * math.sin(a) + py * math.cos(a)))
    a = math.radians(PEN_TILT)
    for px, py in pen_corners():
        px, py = (px - PEN_ORIGIN[0]) * PEN_SCALE, (py - PEN_ORIGIN[1]) * PEN_SCALE
        px, py = PEN_AT[0] + px * math.cos(a) - py * math.sin(a) - c, PEN_AT[1] + px * math.sin(a) + py * math.cos(a) - c
        reach = max(reach, math.hypot(px, py) + PEN_OUTLINE * PEN_SCALE / 2)
    return reach


def maskable_svg(mark):
    # The phone cuts the icon to a shape of its own, so the mark sits on a full square of paper, shrunk
    # about the centre until all of it is inside the circle every shape keeps.
    scale = math.floor(min(1, MASKABLE_RADIUS / mark_reach()) * 100) / 100
    if scale < MASKABLE_MIN_SCALE:
        sys.exit(f"the mark needs shrinking to {scale} to fit the maskable icon's circle, below {MASKABLE_MIN_SCALE}")
    c = num(FAVICON_BOX / 2)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {FAVICON_BOX} {FAVICON_BOX}">'
        f'<rect width="{FAVICON_BOX}" height="{FAVICON_BOX}" fill="{PAPER}"/>'
        f'<g transform="translate({c} {c}) scale({num(scale)}) translate(-{c} -{c})">{mark}</g></svg>\n'
    )


def main():
    font = load_font(sys.argv[1])
    width, letters, word = wordmark(font)
    brand = WEB / "src" / "brand"
    brand.mkdir(exist_ok=True)
    (brand / "wordmark-light.svg").write_text(wordmark_svg(width, letters, word, INK, LIGHT_OPACITY, "multiply"))
    (brand / "wordmark-dark.svg").write_text(wordmark_svg(width, letters, word, CHALK, DARK_OPACITY, None))
    mark = favicon_mark()
    favicon = favicon_svg(mark)
    (brand / "favicon.svg").write_text(favicon)
    (WEB / "public" / "favicon.svg").write_text(favicon)
    (brand / "icon-maskable.svg").write_text(maskable_svg(mark))


if __name__ == "__main__":
    main()
