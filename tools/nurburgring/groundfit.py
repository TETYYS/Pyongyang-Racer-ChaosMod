"""Heightmap planes fitted to the drawn ground, so the car stands on exactly what you see.

The game keeps the car (and everything the chaos effects place) on the heightmap, never on the drawn triangles. If the heightmap is
made from the real terrain but the drawn ground is a coarser triangulation of it, the two drift apart: on the Nuerburgring's run-off the
car floated up to 3 m above the grass or sank 5 m into it. Here the heightmap is made from the drawn floor itself (road, curbs, ground;
not the barriers): every cell gets the plane that best fits the top-most drawn surface at 3 x 3 points inside it.

    python tools/nurburgring/groundfit.py <2.dat> [out.dat]     # refit the heightmap of an existing level (cell types are kept)

build.py uses fit_heightmap() directly.
"""
import math
import os
import struct
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import levelfile as LF  # noqa: E402

NOT_FLOOR = ("barrier", "tyre")   # texture names of upright faces the car never stands on
T_OUT = 14
SUB = 2                           # lattice steps per cell: 3 x 3 sample points per cell


def floor_tris(tris, tri_mat_names):
    return [t for t, m in zip(tris, tri_mat_names) if not any(k in m for k in NOT_FLOOR)]


def surface_heights(verts, tris, x0, z0, dx, dz, nx, nz):
    """Top-most drawn height on the lattice x0 + i dx, z0 + j dz (game units, verts as (x, y, z)); NaN where nothing is drawn.
    Returns an (nz, nx) array."""
    V = np.asarray(verts, float)
    out = np.full((nz, nx), -np.inf)
    eps = 1e-7
    for t in tris:
        a, b, c = V[t[0]], V[t[1]], V[t[2]]
        d = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2])
        if abs(d) < 1e-6:            # upright or degenerate
            continue
        lo_x, hi_x = min(a[0], b[0], c[0]), max(a[0], b[0], c[0])
        lo_z, hi_z = min(a[2], b[2], c[2]), max(a[2], b[2], c[2])
        i0, i1 = max(int(math.ceil((lo_x - x0) / dx)), 0), min(int(math.floor((hi_x - x0) / dx)), nx - 1)
        j0, j1 = max(int(math.ceil((lo_z - z0) / dz)), 0), min(int(math.floor((hi_z - z0) / dz)), nz - 1)
        if i1 < i0 or j1 < j0:
            continue
        px = x0 + np.arange(i0, i1 + 1) * dx
        pz = z0 + np.arange(j0, j1 + 1) * dz
        PX, PZ = np.meshgrid(px, pz)
        l1 = ((b[2] - c[2]) * (PX - c[0]) + (c[0] - b[0]) * (PZ - c[2])) / d
        l2 = ((c[2] - a[2]) * (PX - c[0]) + (a[0] - c[0]) * (PZ - c[2])) / d
        l3 = 1 - l1 - l2
        inside = (l1 >= -eps) & (l2 >= -eps) & (l3 >= -eps)
        if not inside.any():
            continue
        y = l1 * a[1] + l2 * b[1] + l3 * c[1]
        blk = out[j0:j1 + 1, i0:i1 + 1]
        np.maximum(blk, np.where(inside, y, -np.inf), out=blk)
    out[np.isinf(out)] = np.nan
    return out


def fit_heightmap(verts, tris, split, gmin, gmax, types, fallback=None, keep=None):
    """Planes for a split x split heightmap over gmin..gmax ((x, z) game units).
    types: per cell (row-major, z rows) terrain type. fallback(r, c) -> plane tuple for a cell with no drawn floor in it.
    keep: optional per-cell plane tuple (or None) to use as is (e.g. the far-away OUT cells).
    Returns (plane list, cell plane numbers, stats)."""
    sp = split
    dx = (gmax[0] - gmin[0]) / sp
    dz = (gmax[1] - gmin[1]) / sp
    n = sp * SUB + 1
    H = surface_heights(verts, tris, gmin[0], gmin[1], dx / SUB, dz / SUB, n, n)
    offs = np.arange(SUB + 1)
    oi, oj = np.tile(offs, SUB + 1), np.repeat(offs, SUB + 1)     # sample order of H[rows, cols].ravel()
    planes, plist = {}, []
    cells = np.zeros(sp * sp, np.int64)
    worst = 0.0
    nfall = 0

    def add(p):
        key = (round(p[0], 4), round(p[2], 4), round(p[3] / 2.0), int(p[5]))
        i = planes.get(key)
        if i is None:
            i = len(plist)
            planes[key] = i
            plist.append(p)
        return i

    for r in range(sp):
        for c in range(sp):
            k = r * sp + c
            t = int(types[k])
            if keep is not None and keep[k] is not None:
                cells[k] = add(tuple(keep[k]))
                continue
            ys = H[r * SUB + offs[:, None], c * SUB + offs[None, :]].ravel()
            ok = ~np.isnan(ys)
            if ok.sum() < 3:
                nfall += 1
                cells[k] = add(tuple(fallback(r, c)) if fallback else (0.0, -1.0, 0.0, 0.0, 1.0, t))
                continue
            gx = gmin[0] + (c * SUB + oi) * (dx / SUB)
            gz = gmin[1] + (r * SUB + oj) * (dz / SUB)
            gx, gz, ys = gx[ok], gz[ok], ys[ok]
            xm, zm = gx.mean(), gz.mean()
            A = np.stack([gx - xm, gz - zm, np.ones_like(gx)], 1)
            (a_, b_, c_), *_ = np.linalg.lstsq(A, ys, rcond=None)
            # plane A x + B y + C z + D = 0 with B < 0 (as in 1.dat): y = -(A x + C z + D) / B. Round the normal so flat areas share
            # planes, then take D from the rounded normal so the plane still passes through the fitted centre height.
            nrm = math.sqrt(a_ * a_ + 1 + b_ * b_)
            qa, qc = round(a_ / nrm, 4), round(b_ / nrm, 4)
            bq = -math.sqrt(max(1 - qa * qa - qc * qc, 1e-4))
            qd = -(qa * xm + bq * c_ + qc * zm)
            p = (qa, bq, qc, qd, 1.0, t)
            cells[k] = add(p)
            q = plist[cells[k]]
            fit = -(q[0] * gx + q[2] * gz + q[3]) / q[1]
            worst = max(worst, float(np.abs(fit - ys).max()))
    if len(plist) >= 65535:
        raise ValueError("too many heightmap planes: %d" % len(plist))
    return plist, [int(x) for x in cells], dict(planes=len(plist), fallback=nfall, worst=worst)


def read_heightmap(h):
    ident, ver, sp, nf = struct.unpack_from("<4i", h, 0)
    bmax = struct.unpack_from("<3f", h, 16)
    bmin = struct.unpack_from("<3f", h, 28)
    planes = [struct.unpack_from("<5fi", h, 40 + 24 * i) for i in range(nf)]
    cells = list(struct.unpack_from("<%dH" % (sp * sp), h, 40 + 24 * nf))
    return sp, bmin, bmax, planes, cells


def refit_dat(src, dst):
    entries = LF.unpack_dat(open(src, "rb").read())
    ent = {n: d for n, t, d in entries}
    m = LF.read_map(ent["terrain.map"])
    names = [""] * len(m["tris"])
    for name, tl in m["mats"]:
        for ti in tl:
            names[ti] = name
    tris = floor_tris(m["tris"], names)
    sp, bmin, bmax, old_planes, old_cells = read_heightmap(ent["heightmap.hmp"])
    types = [old_planes[i][5] for i in old_cells]
    # the flat planes build.py gives OUT cells far from the track (A = C = 0) stay: nothing drives there
    keep = [old_planes[i] if (old_planes[i][5] == T_OUT and old_planes[i][0] == 0 and old_planes[i][2] == 0) else None
            for i in old_cells]
    plist, cells, st = fit_heightmap(m["verts"], tris, sp, (bmin[0], bmin[2]), (bmax[0], bmax[2]), types,
                                     fallback=lambda r, c: old_planes[old_cells[r * sp + c]], keep=keep)
    hm = LF.write_heightmap(sp, bmin, bmax, plist, cells)
    out = [(n, t, hm if n == "heightmap.hmp" else d) for n, t, d in entries]
    open(dst, "wb").write(LF.pack_dat(out))
    print("heightmap refit: %d planes (was %d), %d cells without drawn floor kept their old plane, worst fit %.2f m -> %s"
          % (st["planes"], len(old_planes), st["fallback"], st["worst"] / (250.0 / 1.5), dst))


if __name__ == "__main__":
    refit_dat(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else sys.argv[1])
