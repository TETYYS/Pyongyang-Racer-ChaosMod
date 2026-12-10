"""Step 5: build 2.dat (the Nuerburgring level) for Pyongyang Racer.

    python tools/nurburgring/build.py <rasters.npz> <centerline.json> <1.dat> <out 2.dat> [preview dir]

The level is rebuilt from the measured circuit (track.py) instead of decimating the 1.8 million triangle model:
a road ribbon, curbs, a ground mesh, barriers and collision walls, all with a few hundred procedural texels.
Scale: 250 / 1.5 = 166.7 game units per metre (the course was 250 at first, like Pyongyang's road width, and was too big;
the committed 2.dat was shrunk with rescale.py, K here gives the same result when rebuilding).

Needs numpy, scipy and PIL (see rasters.py).
"""
import io
import json
import math
import os
import struct
import sys

import numpy as np
from scipy.spatial import Delaunay, cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import groundfit  # noqa: E402
import levelfile as LF  # noqa: E402
import textures  # noqa: E402
from track import Rasters, Track  # noqa: E402

K = 250.0 / 1.5           # game units per metre
DIV = 16                  # map cells per side
PVS_MARGIN_M = 110.0      # a cell draws everything this close to it (metres)
HM_SPLIT = 400            # heightmap cells per side

T_ASPHALT, T_GRASS, T_SAND, T_OUT = 2, 4, 6, 14   # Const.RTerrainType


class Frame:
    """Blender world metres <-> game units."""

    def __init__(self, rasters, track):
        pts = []
        for i in range(track.n):
            for side in (1, -1):
                pts.append(track.at(i, side * 60.0))
        pts = np.array(pts)
        self.minx, self.miny = pts.min(0)
        self.maxx, self.maxy = pts.max(0)
        self.cx = (self.minx + self.maxx) / 2
        self.cy = (self.miny + self.maxy) / 2
        self.z0 = float(track.z.min() - 3.0)
        self.half_x = (self.maxx - self.minx) / 2 + 20
        self.half_y = (self.maxy - self.miny) / 2 + 20

    def g(self, x, y, z):
        return ((x - self.cx) * K, (z - self.z0) * K, (y - self.cy) * K)

    def gv(self, xyz):
        xyz = np.asarray(xyz, float)
        return np.stack([(xyz[:, 0] - self.cx) * K, (xyz[:, 2] - self.z0) * K, (xyz[:, 1] - self.cy) * K], 1)

    def bounds_game(self):
        return (-self.half_x * K, -self.half_y * K), (self.half_x * K, self.half_y * K)


class Mesh:
    """Triangle soup with shared vertices per material; positions in Blender metres (x, y, z up)."""

    def __init__(self):
        self.verts = []      # (x, y, z)
        self.uvs = []        # (u, v_flash)
        self.tris = []       # (a, b, c)
        self.mat = []        # material name per triangle
        self.ref = []        # None: the face looks up; (x, y): looks towards that point (a barrier facing the track)
        self._key = {}

    def vert(self, p, uv, share=False):
        if share:
            k = (round(p[0], 3), round(p[1], 3), round(p[2], 3), round(uv[0], 4), round(uv[1], 4))
            i = self._key.get(k)
            if i is not None:
                return i
        self.verts.append(tuple(map(float, p)))
        self.uvs.append((float(uv[0]), float(uv[1])))
        if share:
            self._key[k] = len(self.verts) - 1
        return len(self.verts) - 1

    def tri(self, a, b, c, mat, ref=None):
        self.tris.append((a, b, c))
        self.mat.append(mat)
        self.ref.append(ref)


def adaptive_stations(T, R, max_len=30.0, tol_xy=0.35, tol_z=0.12, tol_w=0.35):
    """Indices of the stations to build geometry at: as few as possible while the chord between kept stations stays within
    tolerance of the skipped ones (position, height, road width, curb, barrier)."""
    n = T.n
    chan = np.stack([T.hw["L"], T.hw["R"], T.curb["L"], T.curb["R"], T.wall["L"], T.wall["R"]], 1)
    z = T.z
    # start at a station where nothing is going on: station 0 is the start line anyway
    keep = [0]
    a = 0
    while a < n:
        best = a + 1
        for b in range(a + 1, min(a + int(max_len / T.step) + 1, n + 1)):
            bb = b % n
            ok = True
            pa, pb = T.p[a], T.p[bb] if b < n else T.p[0]
            ch = pb - pa
            cl = np.hypot(*ch)
            for k in range(a + 1, b):
                f = (k - a) / (b - a)
                if cl > 1e-6:
                    d = abs((T.p[k][0] - pa[0]) * ch[1] - (T.p[k][1] - pa[1]) * ch[0]) / cl
                    if d > tol_xy:
                        ok = False
                        break
                zb = z[bb] if b < n else z[0]
                if abs(z[k] - (z[a] + (zb - z[a]) * f)) > tol_z:
                    ok = False
                    break
                cb = chan[bb] if b < n else chan[0]
                if np.max(np.abs(chan[k] - (chan[a] + (cb - chan[a]) * f))) > tol_w:
                    ok = False
                    break
            if not ok:
                break
            best = b
        if best >= n:
            break
        keep.append(best)
        a = best
    return keep


def build_ribbons(T, R, F, mesh, ks):
    """Road, curbs and barrier faces along the stations."""
    n = T.n
    L12 = 12.0
    for a in range(len(ks)):
        i = ks[a]
        j = ks[(a + 1) % len(ks)]
        seg = ((j - i) % n) * T.step or T.length
        row = []
        for k in (i, j):
            sk = T.s[i] if k == i else T.s[i] + seg
            pl = T.at(k, T.hw["L"][k])
            pr = T.at(k, -T.hw["R"][k])
            zl, zr = R.height(*pl) + 0.02, R.height(*pr) + 0.02
            row.append((pl, zl, pr, zr, sk))
        (pl0, zl0, pr0, zr0, s0), (pl1, zl1, pr1, zr1, s1) = row
        v0, v1 = s0 / L12, s1 / L12
        a = mesh.vert((*pl0, zl0), (0.0, v0))
        b = mesh.vert((*pr0, zr0), (1.0, v0))
        c = mesh.vert((*pl1, zl1), (0.0, v1))
        d = mesh.vert((*pr1, zr1), (1.0, v1))
        mesh.tri(a, b, c, "nb_road")
        mesh.tri(b, d, c, "nb_road")
        # curbs
        for name, side in (("L", 1), ("R", -1)):
            cw0, cw1 = T.curb[name][i], T.curb[name][j]
            if cw0 <= 0 and cw1 <= 0:
                continue
            q = []
            for k, cw, sk in ((i, cw0, s0), (j, cw1, s1)):
                inner = T.at(k, side * T.hw[name][k])
                outer = T.at(k, side * (T.hw[name][k] + max(cw, 0.4)))
                q.append(((*inner, R.height(*inner) + 0.05), (*outer, R.height(*outer) + 0.05), sk))
            (i0, o0, sa), (i1, o1, sb) = q
            a = mesh.vert(i0, (0.0, sa / 3.0))
            b = mesh.vert(o0, (1.0, sa / 3.0))
            c = mesh.vert(i1, (0.0, sb / 3.0))
            d = mesh.vert(o1, (1.0, sb / 3.0))
            mesh.tri(a, b, c, "nb_curb")
            mesh.tri(b, d, c, "nb_curb")


def build_barriers(T, R, mesh, walls, ks):
    """Visible barrier faces (1.3 m high) and collision quads (6 m long, game collision wants the normal to face the track)."""
    n = T.n
    H = 1.3
    for name, side in (("L", 1), ("R", -1)):
        for a in range(len(ks)):
            i = ks[a]
            j = ks[(a + 1) % len(ks)]
            seg = ((j - i) % n) * T.step or T.length
            lat0, lat1 = T.wall[name][i], T.wall[name][j]
            p0, p1 = T.at(i, side * lat0), T.at(j, side * lat1)
            z0, z1 = R.height(*p0), R.height(*p1)
            s0 = T.s[i]
            s1 = s0 + seg
            tyre = lat0 < 15.0
            mat = "nb_tyre" if tyre else "nb_barrier"
            u0, u1 = s0 / 4.0, s1 / 4.0
            a = mesh.vert((*p0, z0), (u0, 1.0))
            b = mesh.vert((*p0, z0 + H), (u0, 0.0))
            c = mesh.vert((*p1, z1), (u1, 1.0))
            d = mesh.vert((*p1, z1 + H), (u1, 0.0))
            ref = tuple(T.p[i])
            mesh.tri(a, b, c, mat, ref)
            mesh.tri(b, d, c, mat, ref)
            walls.append((p0, z0, p1, z1, side, T.p[i]))


def build_ground(T, R, F, mesh, ks):
    """Delaunay triangulation of ladder points around the circuit plus a coarse far grid; faces covered by the ribbon are dropped."""
    n = T.n
    pts = []
    for a in range(0, len(ks), 2):
        i = ks[a]
        for name, side in (("L", 1), ("R", -1)):
            e = T.hw[name][i] + T.curb[name][i]
            w = T.wall[name][i]
            offs = [e + 3.0, e + 9.0, (e + w) / 2, w - 1.0, w + 3.0, w + 14.0, w + 50.0]
            for o in offs:
                pts.append(T.at(i, side * o))
    # the ribbon edge itself at every kept station so triangles hug it
    for i in ks:
        for name, side in (("L", 1), ("R", -1)):
            pts.append(T.at(i, side * (T.hw[name][i] + T.curb[name][i] + 0.05)))
    pts = np.array(pts)
    tree = cKDTree(T.p)
    gx = np.arange(F.minx - 40, F.maxx + 41, 70.0)
    gy = np.arange(F.miny - 40, F.maxy + 41, 70.0)
    far = np.array([(x, y) for x in gx for y in gy])
    d, _ = tree.query(far)
    far = far[d > 150.0]
    pts = np.vstack([pts, far])
    # drop near duplicates
    key = np.round(pts / 0.5).astype(np.int64)
    _, keep = np.unique(key, axis=0, return_index=True)
    pts = pts[np.sort(keep)]
    tri = Delaunay(pts)
    cen = pts[tri.simplices].mean(1)
    dist, idx = tree.query(cen)
    rel = cen - T.p[idx]
    lat = rel[:, 0] * T.nrm[idx, 0] + rel[:, 1] * T.nrm[idx, 1]
    edge_l = T.hw["L"][idx] + T.curb["L"][idx]
    edge_r = T.hw["R"][idx] + T.curb["R"][idx]
    covered = (lat < edge_l) & (lat > -edge_r) & (dist < 20.0)
    cls = R.sample(R.cls, cen[:, 0], cen[:, 1])
    z = R.height(pts[:, 0], pts[:, 1]) - 0.0
    count = 0
    for k, s in enumerate(tri.simplices):
        if covered[k]:
            continue
        c = cls[k]
        if c == 2:
            mat, tile = "nb_sand", 12.0
        elif c in (3, 7):
            mat, tile = "nb_asph", 10.0
        elif c in (5, 4, 6):
            mat, tile = "nb_conc", 8.0
        else:
            mat, tile = "nb_grass", 24.0
        vs = [mesh.vert((pts[v, 0], pts[v, 1], z[v]), (pts[v, 0] / tile, pts[v, 1] / tile), share=True) for v in s]
        mesh.tri(vs[0], vs[1], vs[2], mat)
        count += 1
    return count


def cell_lists(verts_g, tris, div, gmin, gmax, margin):
    """Per cell: tris touching the cell grown by `margin` game units (PVS-like), their vertices, and the neighbouring cells."""
    gx, gz = gmax[0] - gmin[0], gmax[1] - gmin[1]
    cw, ch = gx / div, gz / div
    v = np.asarray(verts_g)
    t = np.asarray(tris)
    tx = v[t][:, :, 0]
    tz = v[t][:, :, 2]
    lo_x, hi_x, lo_z, hi_z = tx.min(1), tx.max(1), tz.min(1), tz.max(1)
    cells = []
    mc = int(math.ceil(margin / min(cw, ch)))
    for r in range(div):
        for c in range(div):
            x0, x1 = gmin[0] + c * cw - margin, gmin[0] + (c + 1) * cw + margin
            z0, z1 = gmin[1] + r * ch - margin, gmin[1] + (r + 1) * ch + margin
            sel = np.nonzero((hi_x >= x0) & (lo_x <= x1) & (hi_z >= z0) & (lo_z <= z1))[0]
            vs = np.unique(t[sel].ravel()) if len(sel) else np.array([], int)
            pvs = [rr * div + cc for rr in range(max(r - mc, 0), min(r + mc, div - 1) + 1)
                   for cc in range(max(c - mc, 0), min(c + mc, div - 1) + 1)]
            cells.append(dict(pvs=pvs, tris=[int(x) for x in sel], verts=[int(x) for x in vs]))
    return cells


def exact_cell_lists(verts_g, tris, div, gmin, gmax):
    """Collision cells: each triangle only in the cells its bounding box touches."""
    gx, gz = gmax[0] - gmin[0], gmax[1] - gmin[1]
    cw, ch = gx / div, gz / div
    v = np.asarray(verts_g)
    cells = [dict(pvs=[], tris=[], verts=[]) for _ in range(div * div)]
    for ti, tr in enumerate(tris):
        p = v[list(tr)]
        c0 = int((p[:, 0].min() - gmin[0]) // cw)
        c1 = int((p[:, 0].max() - gmin[0]) // cw)
        r0 = int((p[:, 2].min() - gmin[1]) // ch)
        r1 = int((p[:, 2].max() - gmin[1]) // ch)
        for r in range(max(r0, 0), min(r1, div - 1) + 1):
            for c in range(max(c0, 0), min(c1, div - 1) + 1):
                cells[r * div + c]["tris"].append(ti)
    for cell in cells:
        cell["verts"] = sorted({int(x) for ti in cell["tris"] for x in tris[ti]})
    return cells


WIND = int(os.environ.get("NB_WIND", "1"))   # which winding the game draws (single-sided materials): see orient()


def orient(mesh, verts_g, F):
    """Every face must be wound so that cross(b - a, c - a) (game axes) points at the viewer: up for ground, towards the track for barriers."""
    tris = []
    for t, ref in zip(mesh.tris, mesh.ref):
        a, b, c = (np.array(verts_g[i]) for i in t)
        n = np.cross(b - a, c - a)
        if ref is None:
            want = np.array([0.0, 1.0, 0.0])
        else:
            r = np.array(F.g(ref[0], ref[1], 0.0))
            m = (a + b + c) / 3
            want = np.array([r[0] - m[0], 0.0, r[2] - m[2]])
        if np.dot(n, want) * WIND < 0:
            t = (t[0], t[2], t[1])
        tris.append(t)
    return tris


def make_map(mesh, F, objs=(), name_prefix="Resource/texture/"):
    mats = sorted(set(mesh.mat))
    mi = {m: i for i, m in enumerate(mats)}
    verts_g = F.gv(mesh.verts)
    mesh.tris = orient(mesh, verts_g, F)
    gmin, gmax = F.bounds_game()
    cells = cell_lists(verts_g, mesh.tris, DIV, gmin, gmax, PVS_MARGIN_M * K)
    data = LF.write_map([tuple(v) for v in verts_g], [(u, 1.0 - v) for u, v in mesh.uvs], mesh.tris,
                        [mi[m] for m in mesh.mat], [name_prefix + m + ".png" for m in mats], list(objs), gmin, gmax, DIV, cells)
    return data, cells, mats


def empty_map(F, tex_name):
    gmin, gmax = F.bounds_game()
    cells = [dict(pvs=[], tris=[], verts=[]) for _ in range(DIV * DIV)]
    return LF.write_map([], [], [], [], [tex_name], [], gmin, gmax, DIV, cells)


def collision_map(walls, F):
    verts, tris = [], []
    gmin, gmax = F.bounds_game()
    for p0, z0, p1, z1, side, centre in walls:
        a = F.g(p0[0], p0[1], z0 - 1.6)
        b = F.g(p0[0], p0[1], z0 + 2.0)
        c = F.g(p1[0], p1[1], z1 - 1.6)
        d = F.g(p1[0], p1[1], z1 + 2.0)
        mid = F.g(*((np.array(p0) + np.array(p1)) / 2), (z0 + z1) / 2)
        cen = F.g(centre[0], centre[1], (z0 + z1) / 2)
        base = len(verts)
        verts += [a, b, c, d]
        for t in ((0, 1, 2), (1, 3, 2)):
            tr = [base + t[0], base + t[1], base + t[2]]
            va, vb, vc = (np.array(verts[i]) for i in tr)
            nrm = np.cross(vb - va, vc - va)
            toward = np.array(cen) - np.array(mid)
            if np.dot(nrm, toward) < 0:
                tr = [tr[0], tr[2], tr[1]]
            tris.append(tuple(tr))
    cells = exact_cell_lists(verts, tris, DIV, gmin, gmax)
    return LF.write_map([tuple(v) for v in verts], [(0.0, 0.0)] * len(verts), tris, [0] * len(tris),
                        ["Resource/texture/nb_conc.png"], [], gmin, gmax, DIV, cells), len(tris)


def build_heightmap(T, R, F, mesh):
    """Planes per cell: asphalt on the road, grass / sand run-off up to the barrier, OUT beyond. The heights come from the drawn floor
    (groundfit.py), so the car stands on what is drawn; the measured terrain is only used where nothing is drawn."""
    gmin, gmax = F.bounds_game()
    sp = HM_SPLIT
    dx = (gmax[0] - gmin[0]) / sp
    dz = (gmax[1] - gmin[1]) / sp
    # sample ground heights on a (sp+1)^2 lattice of cell corners, metres
    xs = F.cx + (gmin[0] + np.arange(sp + 1) * dx) / K
    ys = F.cy + (gmin[1] + np.arange(sp + 1) * dz) / K
    XX, YY = np.meshgrid(xs, ys)
    Z = R.height(XX, YY)
    cxs = (XX[:-1, :-1] + XX[1:, 1:]) / 2
    cys = (YY[:-1, :-1] + YY[1:, 1:]) / 2
    cz = (Z[:-1, :-1] + Z[1:, 1:] + Z[:-1, 1:] + Z[1:, :-1]) / 4
    # fine centre line (2 m) to measure lateral offsets
    fine = np.array([T.at(i, 0.0) for i in range(T.n)])
    tree = cKDTree(fine)
    d, idx = tree.query(np.stack([cxs.ravel(), cys.ravel()], 1))
    rel = np.stack([cxs.ravel(), cys.ravel()], 1) - fine[idx]
    lat = rel[:, 0] * T.nrm[idx, 0] + rel[:, 1] * T.nrm[idx, 1]
    left = lat >= 0
    edge = np.where(left, T.hw["L"][idx] + T.curb["L"][idx], T.hw["R"][idx] + T.curb["R"][idx])
    wall = np.where(left, T.wall["L"][idx], T.wall["R"][idx])
    al = np.abs(lat)
    cls = R.sample(R.cls, cxs.ravel(), cys.ravel())
    typ = np.full(len(al), T_OUT, int)
    inside = (al < wall + 3.0) & (d < 60.0)     # the wall stops the car first; OUT only well beyond it
    typ[inside] = T_GRASS
    typ[inside & (cls == 2)] = T_SAND
    typ[inside & (al < edge + 0.4)] = T_ASPHALT
    # plane fit: y = a x + b z + c over the four corners and centre (game units)
    gx = (XX - F.cx) * K
    gz = (YY - F.cy) * K
    gy = (Z - F.z0) * K
    keep = [None] * (sp * sp)
    for r in range(sp):
        for c in range(sp):
            if typ[r * sp + c] == T_OUT and d[r * sp + c] > 90.0:
                # far outside: one flat plane per 64 units of height keeps the plane count down (A = C = 0 marks it for groundfit)
                keep[r * sp + c] = (0.0, -1.0, 0.0, float(int(gy[r, c] // 640) * 640 + 320), 1.0, T_OUT)

    def terrain_plane(r, c):
        """Fallback for a cell with no drawn floor: the plane through the measured ground at its corners."""
        t = typ[r * sp + c]
        x4 = [gx[r, c], gx[r, c + 1], gx[r + 1, c], gx[r + 1, c + 1]]
        z4 = [gz[r, c], gz[r, c + 1], gz[r + 1, c], gz[r + 1, c + 1]]
        y4 = [gy[r, c], gy[r, c + 1], gy[r + 1, c], gy[r + 1, c + 1]]
        xm, zm = np.mean(x4), np.mean(z4)
        Am = np.array([[xx - xm, zz - zm, 1.0] for xx, zz in zip(x4, z4)])
        sol, *_ = np.linalg.lstsq(Am, np.array(y4), rcond=None)
        a_, b_, c_ = sol
        # y = a (x - xm) + b (z - zm) + c. Round the slopes (so flat areas share planes) and then take D from the rounded normal so
        # the plane still passes through the cell centre: rounding D separately from the slopes shifts the height by
        # (slope error x distance from the origin), which made the road step by up to 1 m between cells.
        nrm = math.sqrt(a_ * a_ + 1 + b_ * b_)
        qa, qc = round(a_ / nrm, 4), round(b_ / nrm, 4)
        bq = -math.sqrt(max(1 - qa * qa - qc * qc, 1e-4))
        qd = -(qa * xm + bq * c_ + qc * zm)
        return (qa, bq, qc, qd, 1.0, int(t))

    verts_g = F.gv(mesh.verts)
    floor = groundfit.floor_tris(mesh.tris, mesh.mat)
    plist, cells, st = groundfit.fit_heightmap(verts_g, floor, sp, gmin, gmax, typ, fallback=terrain_plane, keep=keep)
    print("heightmap planes: %d (fitted to the drawn floor, worst %.2f m, %d cells from the terrain), asphalt cells %d, grass %d, "
          "sand %d, out %d" % (len(plist), st["worst"] / K, st["fallback"], (typ == T_ASPHALT).sum(), (typ == T_GRASS).sum(),
                               (typ == T_SAND).sum(), (typ == T_OUT).sum()))
    return LF.write_heightmap(sp, (gmin[0], float(gy.min()), gmin[1]), (gmax[0], float(gy.max()), gmax[1]), plist, cells)


TURN_HINTS = False         # True: the policewoman points left / right before sharp corners (off: no turn notifications)
PICKUPS = 20               # petrol drums (map object type 3) around the lap


def build_path(T, R, F):
    """Waypoints: spacing follows the curvature (the game steers at the next one). The curve info of a waypoint makes the policewoman
    point left (2) / right (1) when the car has passed it, so it is put ~90 m before each sharp corner; 3 = nothing."""
    n = T.n
    th = np.unwrap(np.arctan2(T.t[:, 1], T.t[:, 0]))
    ahead = 20                                              # stations (120 m)
    turn = np.array([th[(i + ahead) % n] - th[i] + (2 * np.pi * ((i + ahead) // n)) for i in range(n)])
    turn = np.angle(np.exp(1j * turn))
    dth = np.abs(np.angle(np.exp(1j * (np.roll(th, -1) - np.roll(th, 1))))) / (2 * T.step)
    curv = np.convolve(np.concatenate([dth[-10:], dth, dth[:10]]), np.ones(7) / 7, mode="same")[10:-10]
    idx = [0]
    s = 0.0
    i = 0
    while True:
        r = 1.0 / max(curv[i], 1e-3)
        s += float(np.clip(r * 0.7, 18.0, 60.0))
        i = int(round(s / T.step))
        if i >= n - 3:
            break
        idx.append(i)
    curve = [3] * len(idx)
    last = -10 ** 6
    for i in range(n):
        if abs(turn[i]) >= math.radians(55) and abs(turn[i - 1]) < math.radians(55) and i - last >= 25:
            want = (i - 14) % n
            k = max((w for w, st in enumerate(idx) if st <= want), default=0)
            if curve[k] == 3 and k > 0 and TURN_HINTS:
                curve[k] = 2 if turn[i] > 0 else 1
                last = i
    pts = []
    for w, i in enumerate(idx):
        x, y = T.p[i]
        g = F.g(x, y, T.z[i])
        pts.append((curve[w], g[0], g[1], g[2]))
    return LF.write_path(pts), idx, curve


def build_objects(T, R, F):
    """Petrol drums: evenly along the lap, a little off the middle of the road."""
    rnd = np.random.RandomState(7)
    out = []
    for k in range(PICKUPS):
        i = int(((k + 0.5) / PICKUPS) * T.n) % T.n
        lat = rnd.uniform(-0.45, 0.45) * (T.hw["L"][i] + T.hw["R"][i]) / 2
        x, y = T.at(i, lat)
        g = F.g(x, y, T.z[i])
        out.append((g[0], g[1], g[2], 0.0, 3))
    return out


def main():
    rasters_npz, center_json, dat1, out_dat = sys.argv[1:5]
    preview = sys.argv[5] if len(sys.argv) > 5 else None
    R = Rasters(rasters_npz)
    T = Track(R, center_json, 6.0)
    F = Frame(R, T)
    print("stations %d, lap %.0f m, game bounds %s" % (T.n, T.length, F.bounds_game()))

    mesh = Mesh()
    walls = []
    ks = adaptive_stations(T, R)
    print("kept stations: %d of %d" % (len(ks), T.n))
    build_ribbons(T, R, F, mesh, ks)
    nr = len(mesh.tris)
    build_barriers(T, R, mesh, walls, ks)
    nb = len(mesh.tris) - nr
    ng = build_ground(T, R, F, mesh, ks)
    print("triangles: ribbon %d, barriers %d, ground %d, vertices %d" % (nr, nb, ng, len(mesh.verts)))

    terrain, cells, mats = make_map(mesh, F, build_objects(T, R, F))
    counts = [len(c["tris"]) for c in cells]
    print("per-cell triangles: max %d mean %.0f nonempty %d" % (max(counts), np.mean([c for c in counts if c]), sum(1 for c in counts if c)))
    collision, nwall = collision_map(walls, F)
    heightmap = build_heightmap(T, R, F, mesh)
    path, widx, curve = build_path(T, R, F)
    print("waypoints: %d (turn hints %d), collision triangles: %d" % (len(widx), sum(1 for c in curve if c != 3), nwall))

    old = {name: (typ, data) for name, typ, data in LF.unpack_dat(open(dat1, "rb").read())}
    entries = []
    for name, data in textures.make_all(os.path.dirname(os.path.abspath(__file__))).items():
        entries.append(("Resource/texture/" + name, LF.TEXTURE, data))
    for name in ("Resource/texture/sky.jpg", "Resource/texture/minimap.png", "Resource/texture/01.png"):
        entries.append((name, LF.TEXTURE, old[name][1]))
    entries += [
        ("terrain.map", LF.MAP, terrain),
        ("boundary.map", LF.MAP, empty_map(F, "Resource/texture/nb_grass.png")),
        ("collision.map", LF.MAP, collision),
        ("heightmap.hmp", LF.HEIGHTMAP, heightmap),
        ("path.dat", LF.PATH, path),
        ("sea.map", LF.MAP, empty_map(F, "Resource/texture/nb_grass.png")),
        ("sky.obj", LF.OBJ, old["sky.obj"][1]),
    ]
    raw = LF.pack_dat(entries)
    open(out_dat, "wb").write(raw)
    print("wrote %s (%d KB)" % (out_dat, len(raw) // 1024))
    # the circuit's outline for the loading screen picture (tools/tracks.py), normalised to 0..1, y up
    pts = np.array([F.g(x, y, 0)[::2] for x, y in T.p[::10]])
    lo, hi = pts.min(0), pts.max(0)
    sc = (hi - lo).max()
    off = (lo + hi) / 2
    norm = (pts - off) / sc + 0.5
    json.dump({"aspect": float((hi[0] - lo[0]) / (hi[1] - lo[1])), "points": [[round(float(a), 4), round(float(b), 4)] for a, b in norm],
               "length_km": round(T.length / 1000.0, 2)},
              open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "outline.json"), "w"))
    if preview:
        os.makedirs(preview, exist_ok=True)
        json.dump(dict(stations=T.p.tolist(), waypoints=[T.p[i].tolist() for i in widx]), open(os.path.join(preview, "track.json"), "w"))


if __name__ == "__main__":
    main()
