"""Textures for the Nuerburgring level: a few small procedural tiles plus downsized pictures from the model's own texture folder.

The game tiles every texture with UVs outside 0..1 (BitmapMaterial fills with repeat on), so they must be seamless.
Set NURB_TEXTURES to the model's `textures` folder (the nurburgring-gp-2022-layout download). Without it, plain
procedural stand-ins are used for the grass, sand, concrete and asphalt tiles.
"""
import glob
import io
import os
import random

from PIL import Image, ImageDraw, ImageFilter


def _png(im):
    b = io.BytesIO()
    im.convert("RGB").save(b, "PNG", optimize=True)
    return b.getvalue()


def _noise(size, base, spread, seed):
    rnd = random.Random(seed)
    w, h = size
    im = Image.new("RGB", size)
    px = im.load()
    for y in range(h):
        for x in range(w):
            v = base + rnd.randint(-spread, spread)
            px[x, y] = (v, v, v + 2)
    return im


def road():
    """Across (x) 128 px = the whole road, along (y) 128 px = 12 m. White edge lines, darker racing line."""
    w, h = 128, 128
    im = _noise((w, h), 88, 7, 1)
    d = ImageDraw.Draw(im, "RGBA")
    for x0, x1 in ((24, 46), (82, 104)):                      # rubbered-in lines
        d.rectangle([x0, 0, x1, h], fill=(40, 40, 44, 55))
    d.rectangle([2, 0, 5, h], fill=(235, 235, 235, 255))       # edge lines
    d.rectangle([w - 6, 0, w - 3, h], fill=(235, 235, 235, 255))
    return _png(im)


def curb():
    """Across 32 px, along 64 px = 3 m: red then white."""
    im = Image.new("RGB", (32, 64))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 31, 31], fill=(196, 28, 28))
    d.rectangle([0, 32, 31, 63], fill=(232, 232, 232))
    return _png(im)


def barrier():
    """Along 128 px = 4 m (u), height 32 px (v): red/white concrete blocks."""
    im = Image.new("RGB", (128, 32), (200, 200, 200))
    d = ImageDraw.Draw(im)
    for i in range(4):
        d.rectangle([i * 32, 0, i * 32 + 31, 31], fill=(200, 30, 30) if i % 2 == 0 else (235, 235, 235))
    d.rectangle([0, 0, 127, 3], fill=(60, 60, 60))
    d.rectangle([0, 28, 127, 31], fill=(60, 60, 60))
    return _png(im)


def tyre():
    """Stacked tyres: dark rubber with lighter rims."""
    im = Image.new("RGB", (128, 32), (24, 24, 26))
    d = ImageDraw.Draw(im)
    for row in range(2):
        for i in range(8):
            cx = i * 16 + (8 if row else 0)
            cy = 8 + row * 16
            d.ellipse([cx - 7, cy - 7, cx + 7, cy + 7], fill=(14, 14, 16), outline=(70, 70, 76))
            d.ellipse([cx - 2, cy - 2, cx + 2, cy + 2], fill=(90, 90, 96))
    d.rectangle([0, 0, 127, 1], fill=(235, 235, 235))
    return _png(im)


def from_model(texdir, pattern, size, tint=None):
    if not texdir:
        return None
    files = sorted(glob.glob(os.path.join(texdir, pattern)))
    if not files:
        return None
    im = Image.open(files[0]).convert("RGB").resize(size, Image.LANCZOS)
    return _png(im)


def make_all(here):
    texdir = os.environ.get("NURB_TEXTURES")
    out = {
        "nb_road.png": road(),
        "nb_curb.png": curb(),
        "nb_barrier.png": barrier(),
        "nb_tyre.png": tyre(),
    }
    out["nb_grass.png"] = from_model(texdir, "grass_base2.png*", (128, 128)) or _png(_noise((128, 128), 70, 14, 2).convert("RGB").point(lambda v: v))
    out["nb_sand.png"] = from_model(texdir, "sand-detail2*", (128, 128)) or _png(Image.new("RGB", (128, 128), (200, 180, 120)))
    out["nb_conc.png"] = from_model(texdir, "concrete.png*", (128, 64)) or _png(_noise((128, 64), 150, 10, 3))
    out["nb_asph.png"] = from_model(texdir, "Scuffle_road3*", (128, 128)) or _png(_noise((128, 128), 100, 8, 4))
    return out
