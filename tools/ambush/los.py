"""Line-of-sight data for the Ambush effect (chaos/effects/ambush.js, chaos/los.js).

    python tools/ambush/los.py 1.dat chaos/assets/los-1.json      (Pyongyang)
    python tools/ambush/los.py 2.dat chaos/assets/los-2.json      (Nurburgring)

The M150 may park anywhere on any road of the level (also roads the race doesn't use, or that you have already driven) as long as
it can see your car, and it parks as far away as it can. The page needs two things for that, made here from the level's drawn
meshes (terrain.map: ground, roads, hills, landmarks; boundary.map: building facades):

  occluders  every triangle of both meshes, bucketed in a square grid in x / z (cell CELL units), so the page can test a line
             against only the triangles of the cells it crosses (chaos/los.js)
  spots      places to park: points sampled over every road triangle (ROAD materials, horizontal), about SPOT_STEP apart, each with
             the point it drives in from: the nearest grass point (GRASS materials) APPROACH_MIN..APPROACH_MAX away with a clear
             line to it at the vehicle's height, else a point of the road itself that far away (it drives along the road)

Output JSON: { cell, ox, oz, nx, nz, tris: [x0, y0, z0, x1, y1, z1, x2, y2, z2, ...] (rounded), cells: { "ix,iz": [triangle, ...] },
spots: [x, y, z, ax, az, ...] (5 numbers a spot) }. Pure Python (numpy is not needed); takes ~a minute.
"""
import json
import math
import os
import struct
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "nurburgring"))
import levelfile  # noqa: E402

CELL = 4000
SPOT_STEP = 2000            # road spots about this far apart
GRASS_STEP = 500
APPROACH_MIN, APPROACH_MAX = 700, 2600
APPROACH_H = 120            # the drive-in line is checked at this height above the ground
ROAD = {"newaspald.jpg", "newaspald_speed.jpg", "aspalt_tile.jpg", "center_crossroad.jpg", "nb_road.png", "nb_asph.png"}
GRASS = {"grass.JPG", "nb_grass.png"}
EPS = 1e-9


def load(dat):
    e = {n: d for n, t, d in levelfile.unpack_dat(open(dat, "rb").read())}
    meshes = []
    for name in ("terrain.map", "boundary.map"):
        if name not in e:
            continue
        m = levelfile.read_map(e[name])
        if not m["verts"]:
            continue
        mat_of = {}
        for mname, idx in m["mats"]:
            for k in idx:
                mat_of[k] = mname.split("/")[-1]
        meshes.append((m, mat_of))
    return meshes


def tri_list(meshes):
    """[(a, b, c, material)] in world space."""
    out = []
    for m, mat_of in meshes:
        v = m["verts"]
        for k, (i, j, l) in enumerate(m["tris"]):
            out.append((v[i], v[j], v[l], mat_of.get(k, "")))
    return out


def normal(a, b, c):
    ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
    wx, wy, wz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
    nx, ny, nz = uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx
    n = math.sqrt(nx * nx + ny * ny + nz * nz)
    return (nx / n, ny / n, nz / n, n / 2) if n > 0 else (0, 0, 0, 0)


def grid_of(tris):
    xs = [p[0] for t in tris for p in t[:3]]
    zs = [p[2] for t in tris for p in t[:3]]
    ox, oz = math.floor(min(xs) / CELL) * CELL, math.floor(min(zs) / CELL) * CELL
    nx, nz = int((max(xs) - ox) // CELL) + 1, int((max(zs) - oz) // CELL) + 1
    cells = {}
    for k, (a, b, c, _) in enumerate(tris):
        x0, x1 = min(a[0], b[0], c[0]), max(a[0], b[0], c[0])
        z0, z1 = min(a[2], b[2], c[2]), max(a[2], b[2], c[2])
        for ix in range(int((x0 - ox) // CELL), int((x1 - ox) // CELL) + 1):
            for iz in range(int((z0 - oz) // CELL), int((z1 - oz) // CELL) + 1):
                cells.setdefault((ix, iz), []).append(k)
    return ox, oz, nx, nz, cells


def seg_hits(tris, grid, p, q):
    """True if the segment p-q passes through a triangle (ends excluded by a little)."""
    ox, oz, _, _, cells = grid
    dx, dy, dz = q[0] - p[0], q[1] - p[1], q[2] - p[2]
    length = math.sqrt(dx * dx + dy * dy + dz * dz)
    if length < 1:
        return False
    seen = set()
    steps = int(length / (CELL / 3)) + 2
    for s in range(steps + 1):
        f = s / steps
        key = (int((p[0] + dx * f - ox) // CELL), int((p[2] + dz * f - oz) // CELL))
        for k in cells.get(key, ()):
            if k in seen:
                continue
            seen.add(k)
            a, b, c, _ = tris[k]
            if ray_tri(p, (dx, dy, dz), a, b, c, 20 / length):
                return True
    return False


def ray_tri(o, d, a, b, c, margin):
    """Moller-Trumbore: does o + t d (margin < t < 1 - margin) hit triangle abc?"""
    e1 = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
    e2 = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
    px, py, pz = d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]
    det = e1[0] * px + e1[1] * py + e1[2] * pz
    if -EPS < det < EPS:
        return False
    inv = 1 / det
    tx, ty, tz = o[0] - a[0], o[1] - a[1], o[2] - a[2]
    u = (tx * px + ty * py + tz * pz) * inv
    if u < 0 or u > 1:
        return False
    qx, qy, qz = ty * e1[2] - tz * e1[1], tz * e1[0] - tx * e1[2], tx * e1[1] - ty * e1[0]
    v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv
    if v < 0 or u + v > 1:
        return False
    t = (e2[0] * qx + e2[1] * qy + e2[2] * qz) * inv
    return margin < t < 1 - margin


def samples(tris, mats, step):
    """Points about `step` apart on the horizontal triangles of the given materials: [(x, y, z)]."""
    taken = {}
    for a, b, c, m in tris:
        if m not in mats:
            continue
        nx, ny, nz, area = normal(a, b, c)
        if area <= 0 or abs(ny) < 0.9:
            continue
        x0, x1 = min(a[0], b[0], c[0]), max(a[0], b[0], c[0])
        z0, z1 = min(a[2], b[2], c[2]), max(a[2], b[2], c[2])
        # lattice points inside the triangle (and its centroid, for small ones)
        pts = [((a[0] + b[0] + c[0]) / 3, (a[2] + b[2] + c[2]) / 3)]
        x = math.ceil(x0 / step) * step
        while x <= x1:
            z = math.ceil(z0 / step) * step
            while z <= z1:
                pts.append((x, z))
                z += step
            x += step
        for x, z in pts:
            # inside (barycentric in x / z) -> height on the triangle
            d = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2])
            if abs(d) < EPS:
                continue
            l1 = ((b[2] - c[2]) * (x - c[0]) + (c[0] - b[0]) * (z - c[2])) / d
            l2 = ((c[2] - a[2]) * (x - c[0]) + (a[0] - c[0]) * (z - c[2])) / d
            l3 = 1 - l1 - l2
            if min(l1, l2, l3) < -1e-6:
                continue
            key = (round(x / step), round(z / step))
            if key not in taken:
                taken[key] = (x, l1 * a[1] + l2 * b[1] + l3 * c[1], z)
    return list(taken.values())


def main(dat, out):
    meshes = load(dat)
    tris = tri_list(meshes)
    grid = grid_of(tris)
    ox, oz, nx, nz, cells = grid
    roads = samples(tris, ROAD, SPOT_STEP)
    grass = samples(tris, GRASS, GRASS_STEP)
    print("%s: %d triangles, %d cells used of %dx%d, %d road spots, %d grass points" % (dat, len(tris), len(cells), nx, nz, len(roads), len(grass)))
    # grass points bucketed for the nearby search
    gb = {}
    for g in grass:
        gb.setdefault((int(g[0] // APPROACH_MAX), int(g[2] // APPROACH_MAX)), []).append(g)
    rb = {}
    for r in roads:
        rb.setdefault((int(r[0] // APPROACH_MAX), int(r[2] // APPROACH_MAX)), []).append(r)

    def near(buckets, p):
        bx, bz = int(p[0] // APPROACH_MAX), int(p[2] // APPROACH_MAX)
        found = []
        for ix in (bx - 1, bx, bx + 1):
            for iz in (bz - 1, bz, bz + 1):
                for g in buckets.get((ix, iz), ()):
                    d = math.hypot(g[0] - p[0], g[2] - p[2])
                    if APPROACH_MIN <= d <= APPROACH_MAX:
                        found.append((d, g))
        found.sort()
        return [g for _, g in found]

    spots, from_grass = [], 0
    for r in roads:
        start = None
        for kind, cands in (("grass", near(gb, r)), ("road", near(rb, r))):
            for g in cands[:12]:
                if not seg_hits(tris, grid, (g[0], g[1] + APPROACH_H, g[2]), (r[0], r[1] + APPROACH_H, r[2])):
                    start = g
                    break
            if start:
                from_grass += kind == "grass"
                break
        if not start:
            continue          # boxed in: no way to drive in
        spots += [round(r[0]), round(r[1]), round(r[2]), round(start[0]), round(start[2])]
    print("  %d spots kept (%d driven into from grass)" % (len(spots) // 5, from_grass))

    flat = []
    for a, b, c, _ in tris:
        for p in (a, b, c):
            flat += [round(p[0]), round(p[1]), round(p[2])]
    data = {"cell": CELL, "ox": ox, "oz": oz, "nx": nx, "nz": nz, "tris": flat,
            "cells": {"%d,%d" % k: v for k, v in cells.items()}, "spots": spots}
    with open(out, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    print("  wrote %s (%d KB)" % (out, os.path.getsize(out) // 1024))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
