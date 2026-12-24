"""Writes the look and feel's bundled fonts, latin subsets as woff2, and their licences ("make fonts").

The app gets the upstream variable fonts, so optical size follows the font size; the doc's frame, which
can only take fonts inlined as data URLs, gets static instances of the faces the doc uses. Not part of the
build: its output is committed, and it runs again only when a font changes.
"""

import hashlib
import io
import subprocess
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

UPSTREAM = "https://raw.githubusercontent.com/google/fonts/f2b2c93db528b83e98aba39a5d17ca0decd5ca63/ofl"

# name: (font path, its sha256, licence's sha256)
FONTS = {
    "BricolageGrotesque": (
        "bricolagegrotesque/BricolageGrotesque%5Bopsz,wdth,wght%5D.ttf",
        "413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682",
        "4b5a7d8f37f5602621c8a8d7358a6a2e71317e6c231c661e15aef0275d3e07ba",
    ),
    "Inter": (
        "inter/Inter%5Bopsz,wght%5D.ttf",
        "29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031",
        "5b9321a4298cfeb6b34354164a1c3afc3db114569984c502b9b35d988fd58c57",
    ),
    "JetBrainsMono": (
        "jetbrainsmono/JetBrainsMono%5Bwght%5D.ttf",
        "48715a42ec242c21e9f02692891e147d022299a52e48d5e413e1a942193ffeda",
        "b2fe5e8987594e9ffd1d2ca52a2f5d73eb8335243893c5d6254b5ad69269591d",
    ),
}

# The frame's faces. A static instance has one optical size, so each takes the size it's mostly set at
# in the doc: Inter its body (15px), Bricolage Grotesque its h2 (24px, between h3's 19 and h1's 32).
FRAME_INSTANCES = {
    "Inter-400": ("Inter", {"wght": 400, "opsz": 15}),
    "Inter-600": ("Inter", {"wght": 600, "opsz": 15}),
    "BricolageGrotesque-800": ("BricolageGrotesque", {"wght": 800, "opsz": 24, "wdth": 100}),
    "JetBrainsMono-400": ("JetBrainsMono", {"wght": 400}),
}

# Google Fonts' latin subset.
LATIN = (
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,"
    "U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"
)

OUT = Path(__file__).resolve().parent.parent / "src" / "fonts"


# With curl rather than urllib, which doesn't fall back to IPv4 where IPv6 doesn't get through.
def download(path, sha256):
    data = subprocess.run(
        ["curl", "-sSfL", f"{UPSTREAM}/{path}"], stdin=subprocess.DEVNULL, capture_output=True, check=True
    ).stdout
    digest = hashlib.sha256(data).hexdigest()
    if digest != sha256:
        sys.exit(f"{path}: checksum {digest}, want {sha256}")
    return data


def write_subset(font, path):
    options = subset.Options()
    options.flavor = "woff2"
    options.unicodes = subset.parse_unicodes(LATIN)
    # Tabular figures: counts and zoom levels are set with them.
    options.layout_features = [*options.layout_features, "tnum"]
    # Keeps the copyright and the licence in the font itself, as the OFL asks of every copy.
    options.name_IDs = ["*"]
    options.hinting = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=options.unicodes)
    subsetter.subset(font)
    subset.save_font(font, path, options)
    print(f"{path.relative_to(OUT.parent.parent)}: {path.stat().st_size} bytes")


def load(data):
    # Keeps the upstream modification time, so a rerun writes the same bytes.
    return TTFont(io.BytesIO(data), recalcTimestamp=False)


def main():
    (OUT / "frame").mkdir(parents=True, exist_ok=True)
    fonts = {}
    for name, (path, font_sha, licence_sha) in FONTS.items():
        fonts[name] = download(path, font_sha)
        licence = download(path.rsplit("/", 1)[0] + "/OFL.txt", licence_sha)
        (OUT / f"{name}-OFL.txt").write_bytes(licence)
        write_subset(load(fonts[name]), OUT / f"{name}.woff2")
    for out, (name, axes) in FRAME_INSTANCES.items():
        font = instancer.instantiateVariableFont(load(fonts[name]), axes)
        write_subset(font, OUT / "frame" / f"{out}.woff2")


if __name__ == "__main__":
    main()
