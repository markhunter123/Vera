# Licensed to the Apache Software Foundation (ASF) under one
# or more contributor license agreements.  See the NOTICE file
# distributed with this work for additional information
# regarding copyright ownership.  The ASF licenses this file
# to you under the Apache License, Version 2.0 (the
# "License"); you may not use this file except in compliance
# with the License. You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing,
# software distributed under the License is distributed on an
# "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
# KIND, either express or implied.  See the License for the
# specific language governing permissions and limitations
# under the License.

"""Derive the shipped default app-icon assets from the official master artwork.

The official tile (`sky` in APP_ICONS) is a committed bitmap master — a
raster artwork, not geometry — so it cannot come out of
generate-app-icons.py. Its source of truth lives at
scripts/assets/app-icon-official.png (1536x1536 RGBA, full-bleed tile with
transparent corners, watermark-free), and every shipped default asset is
derived from it deterministically:

    python3 scripts/generate-official-icon-assets.py            # rewrite assets
    python3 scripts/generate-official-icon-assets.py --check    # verify, write nothing

Outputs:
  vera-desktop/assets/app-icons/sky.png   1024x1024, tile at 824px — the
        macOS grid shared with the geometric tiles (100px transparent margin),
        so the official tile sits the same size as every neighbour in a dock.
  vera-desktop/assets/icon.png            same 1024 canvas as the default
        window icon (`default` in APP_ICONS resolves here).
  vera-desktop/assets/vera-mark.ico       Windows multi-size icon; frames are
        scaled edge-to-edge from the master (no margin — taskbar frames are
        tiny and the tile's own rounded corners already read as padding).

`--check` re-derives every output and compares bytes, so an edited master or
a drifted asset fails instead of silently shipping.
"""

import io
import os
import sys

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
MASTER = os.path.join(HERE, "assets", "app-icon-official.png")
DESKTOP = os.path.join(HERE, "..", "vera-desktop", "assets")

CANVAS = 1024
TILE = 824  # macOS icon grid: 824/1024, matching generate-app-icons.py
ICO_SIZES = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16]


def derive(master):
    """Return {relative output path: encoded bytes} from the master bitmap."""
    out = {}
    tile = master.resize((TILE, TILE), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.paste(tile, ((CANVAS - TILE) // 2, (CANVAS - TILE) // 2), tile)
    for name in ("app-icons/sky.png", "icon.png"):
        buf = io.BytesIO()
        canvas.save(buf, format="PNG", optimize=True)
        out[name] = buf.getvalue()
    frames = []
    for size in ICO_SIZES:
        frames.append(master.resize((size, size), Image.LANCZOS))
    buf = io.BytesIO()
    frames[0].save(
        buf,
        format="ICO",
        sizes=[(s, s) for s in ICO_SIZES],
        append_images=frames[1:],
    )
    out["vera-mark.ico"] = buf.getvalue()
    return out


def main():
    check = "--check" in sys.argv
    master = Image.open(MASTER).convert("RGBA")
    if master.size != (1536, 1536):
        raise SystemExit(f"master must be 1536x1536, got {master.size}")
    derived = derive(master)
    failures = []
    for rel, expected in derived.items():
        path = os.path.normpath(os.path.join(DESKTOP, rel))
        if check:
            with open(path, "rb") as fh:
                if fh.read() != expected:
                    failures.append(rel)
        else:
            with open(path, "wb") as fh:
                fh.write(expected)
            print(f"wrote {path}")
    if failures:
        raise SystemExit("mismatched: " + ", ".join(failures))
    if check:
        print(f"all {len(derived)} official icon assets match")


if __name__ == "__main__":
    main()
