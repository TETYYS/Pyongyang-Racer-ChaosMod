"""Step 2: rasterise the dumped GLB (extract.py output) into two top-down grids, 2 px per metre.

    python tools/nurburgring/rasters.py <dump_dir> <out.npz>

  cls    uint8   surface class: 0 none, 1 grass, 2 sand/gravel, 3 asphalt, 4 curb, 5 other paving,
                 4 red/white curb, 6 painted line (the racing circuit's edge lines), 7 racing asphalt (asph_new)
  hgt    float32 height of the driving surface in metres (Blender Z; holes filled from the nearest known pixel)
  wall   uint8   1 where a barrier stands (tyre wall, guard rail, concrete wall, sound barrier)

Needs numpy (and scipy for the hole filling): the python of a Blender install with `pip install --target pylib scipy pillow numpy`.
"""
import array
import json
import os
import sys

import numpy as np
from scipy import ndimage as ndi

X0, Y0, X1, Y1 = -1830.0, -4040.0, -410.0, -2250.0   # Blender world metres (x, y)
S = 2.0                                                # pixels per metre
W, H = int((X1 - X0) * S), int((Y1 - Y0) * S)

# (substring of the material name, class) - first match wins; order = what is drawn later wins
CLASSES = [
    ("asph_mid", 0),                                     # the public road bridge crossing the circuit: not driving surface
    ("asph_new", 7), ("asph_ext", 3), ("asph_old", 3), ("asph.", 3),
    ("redline", 6), ("lines.003", 6), ("lines_yellow", 6),
    ("curb", 4),
    ("sandbrd", 2), ("sand.", 2), ("gravel", 2),
    ("grass", 1), ("travert", 1),
    ("conc_", 5), ("concrete", 5), ("pits", 5), ("pavement", 5),
]
PAINT_ORDER = {1: 0, 2: 1, 5: 2, 3: 3, 7: 4, 4: 5, 6: 6}
WALLS = ("tyrewall", "grail_tess", "sound_barriers", "walls_new", "wall_ringwerk", "wall_pitlane", "wall_dorint", "metal_wall")
HEIGHT_PRIORITY = {1: 0, 2: 1, 5: 2, 3: 3, 7: 3, 4: 3}   # which classes give the driving-surface height (higher wins)


def classify(name):
    for key, c in CLASSES:
        if key in name:
            return c
    return None


def load(dump, base):
    a = array.array("f")
    with open(os.path.join(dump, base + ".pos"), "rb") as f:
        a.frombytes(f.read())
    return np.frombuffer(a, dtype=np.float32).reshape(-1, 3, 3)


def raster_tris(tris, fn, band=None):
    """Calls fn(ys, xs, z) for every pixel centre inside each triangle (tris: n x 3 x 3, world metres)."""
    px = (tris[:, :, 0] - X0) * S
    py = (H - 1) - (tris[:, :, 1] - Y0) * S
    for t in range(len(tris)):
        ax, bx, cx = px[t]
        ay, by, cy = py[t]
        x0 = max(int(np.floor(min(ax, bx, cx))), 0)
        x1 = min(int(np.ceil(max(ax, bx, cx))), W - 1)
        y0 = max(int(np.floor(min(ay, by, cy))), 0)
        y1 = min(int(np.ceil(max(ay, by, cy))), H - 1)
        if x1 < x0 or y1 < y0:
            continue
        d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(d) < 1e-9:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1) + 0.5, np.arange(y0, y1 + 1) + 0.5)
        l1 = ((by - cy) * (gx - cx) + (cx - bx) * (gy - cy)) / d
        l2 = ((cy - ay) * (gx - cx) + (ax - cx) * (gy - cy)) / d
        l3 = 1 - l1 - l2
        eps = -0.02
        ins = (l1 >= eps) & (l2 >= eps) & (l3 >= eps)
        if not ins.any():
            continue
        z = l1 * tris[t, 0, 2] + l2 * tris[t, 1, 2] + l3 * tris[t, 2, 2]
        yy, xx = np.nonzero(ins)
        fn(yy + y0, xx + x0, z[ins])


def main():
    dump, out = sys.argv[1:3]
    index = json.load(open(os.path.join(dump, "index.json")))
    cls = np.zeros((H, W), np.uint8)
    wall = np.zeros((H, W), np.uint8)
    hgt = np.full((H, W), -1e9, np.float32)
    hprio = np.full((H, W), -1, np.int8)
    items = []
    for base, v in index.items():
        name = v["material"]
        c = classify(name)
        if c is not None and c != 0:
            items.append((PAINT_ORDER[c], c, base))
        if any(w in name for w in WALLS):
            items.append((99, -1, base))
    items.sort()
    for _, c, base in items:
        tris = load(dump, base)
        if c == -1:
            def f(yy, xx, z):
                wall[yy, xx] = 1
            raster_tris(tris, f)
            print("wall", base, len(tris), flush=True)
            continue

        def paint(yy, xx, z, c=c):
            cls[yy, xx] = c
            p = HEIGHT_PRIORITY.get(c)
            if p is not None:
                better = (hprio[yy, xx] < p) | ((hprio[yy, xx] == p) & (hgt[yy, xx] < z))
                yy2, xx2, z2 = yy[better], xx[better], z[better]
                hgt[yy2, xx2] = z2
                hprio[yy2, xx2] = p
        raster_tris(tris, paint)
        print("class", c, base, len(tris), flush=True)
    known = hgt > -1e8
    idx = ndi.distance_transform_edt(~known, return_distances=False, return_indices=True)
    hgt = hgt[idx[0], idx[1]]
    np.savez_compressed(out, cls=cls, hgt=hgt, wall=wall, meta=np.array([X0, Y0, S, W, H], dtype=np.float64))
    print("saved", out, cls.shape)


if __name__ == "__main__":
    main()
