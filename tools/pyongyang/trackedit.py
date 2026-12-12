"""Pyongyang track editor: export 1.dat's reset zone (the "mask") and waypoint path for editing, and write the edit back.

    python tools/pyongyang/trackedit.py export            # -> tools/pyongyang/track-editor.html (+ pyongyang-mask.png, pyongyang-path.json)
    python tools/pyongyang/trackedit.py apply [options]   # patch 1.dat from the editor's two downloads

Pure Python (no numpy). What the two files are, from the game's own code:

* The mask is the heightmap's per-cell terrain type (heightmap.hmp inside 1.dat: 600 x 600 cells of ~807 x 987 units). Pyongyang only
  uses two types: 2 = asphalt (drive on it) and 14 = OUT. As soon as the car's cell is OUT the game puts it back on the track
  (RCar: m_TerrainType == RTerrainType.OUT -> ReturnToTrack). The chaos effects read the same map (RTerrain.GetTerrainType) to tell
  where the road is (electric poles, ...). In mask.png white = road (type 2), black = OUT (type 14), north is up (row 0 = highest z).
* The waypoint path is path.dat (114 points, a closed loop): the centreline the game puts the car back on, that traffic follows and that
  the chaos effects measure from. info.txt's landmark numbers ("Ice rink" at 25, ...) are waypoint numbers, so apply renumbers them when
  waypoints are inserted before them (and PYracer_chaos.swf then has to be rebuilt with tools/patch.py).
"""
import argparse
import collections
import glob
import json
import math
import os
import re
import struct
import sys
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "tools", "nurburgring"))
import levelfile as LF  # noqa: E402

T_ROAD, T_OUT = 2, 14
MASK_NAME, PATH_NAME = "pyongyang-mask.png", "pyongyang-path.json"
EDITOR = os.path.join(HERE, "track-editor.html")
ORIG_DIR = os.path.join(HERE, "original")      # the unedited mask / path; `apply` never looks here, so an export can't shadow your edits
TEMPLATE = os.path.join(HERE, "track-editor.template.html")
DAT = os.path.join(ROOT, "1.dat")
INFO = os.path.join(ROOT, "info.txt")

# The policewoman's notices are carried by the waypoints' curve info (tools/guides.py): 1 turn right, 2 turn left, 5 go straight,
# 4 = "the notice stays up" (until the first following waypoint that is not 4). The shipped path has no 5s: its "go straight" notices
# were hard-coded to the target waypoints 5, 29, 36 and 54, i.e. they start after the waypoints 4, 28, 35 and 53.
KEEP, FORWARD = 4, 5
NOTICES = (1, 2, FORWARD)
CLASSIC_POINTS = 114
CLASSIC_FORWARD = (4, 28, 35, 53)

ROAD_TEX = ("aspalt", "newaspald", "cross_road", "crossroad", "normal_road", "undercross")   # textures of the drawn asphalt
CAR_TEX = re.compile(r"^(bus_|safari_|car\d+)", re.I)                                          # traffic car meshes parked in the maps


# ---- 1.dat pieces ------------------------------------------------------------------------------------------------
def read_dat(path):
    entries = LF.unpack_dat(open(path, "rb").read())
    return entries, {n: d for n, _, d in entries}


def read_hmp(h):
    _, _, sp, nf = struct.unpack_from("<4i", h, 0)
    bmax = struct.unpack_from("<3f", h, 16)
    bmin = struct.unpack_from("<3f", h, 28)
    planes = [struct.unpack_from("<5fi", h, 40 + 24 * i) for i in range(nf)]
    cells = list(struct.unpack_from("<%dH" % (sp * sp), h, 40 + 24 * nf))
    return sp, bmin, bmax, planes, cells


def read_path(d):
    n = struct.unpack_from("<i", d, 0)[0]
    return [list(struct.unpack_from("<ifff", d, 4 + 16 * i)) for i in range(n)]    # [curve, x, y, z]


def is_classic(path):
    """The shipped path (before anything wrote notices into it): 114 waypoints, no 4s / 5s."""
    return len(path) == CLASSIC_POINTS and not any(p[0] in (KEEP, FORWARD) for p in path)


def notice_codes(pts):
    """Curve info for waypoints `pts` (dicts with c, o in path order). A waypoint inserted right after a notice (or inside its stretch)
    gets KEEP, so the notice stays as long, in distance, as it was; a KEEP that no notice leads to is dropped."""
    out = []
    for p in pts:
        c = int(p.get("c", 0))
        lead = bool(out) and (out[-1] in NOTICES or out[-1] == KEEP)
        if p.get("o", -1) < 0:
            c = KEEP if lead else 0
        elif c == KEEP and not lead:
            c = 0
        out.append(c)
    return out


def texture_class(name):
    base = os.path.basename(name.replace("\\", "/")).lower()
    if CAR_TEX.match(base):
        return None
    if any(k in base for k in ROAD_TEX):
        return "road"
    if "grass" in base:
        return "grass"
    return "other"


def mesh_tris(map_bytes):
    """{class: [[(x, y, z) x 3], ...]} of a .map's triangles (car meshes left out)."""
    m = LF.read_map(map_bytes)
    out = collections.defaultdict(list)
    for name, tl in m["mats"]:
        c = texture_class(name)
        if c is None:
            continue
        for ti in tl:
            out[c].append([m["verts"][i] for i in m["tris"][ti]])
    return out


# ---- PNG (8 bit grey writer, general reader) ---------------------------------------------------------------------
def write_png(path, w, h, rows):
    """rows: h byte strings of w grey values."""
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    raw = b"".join(b"\0" + bytes(r) for r in rows)
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))
    open(path, "wb").write(png)


def read_png(path):
    """-> (w, h, rows) with rows[y][x] = brightness 0..255 (transparent pixels count as 0). Any non-interlaced PNG."""
    d = open(path, "rb").read()
    if d[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit("%s is not a PNG file" % path)
    p, idat, plte = 8, [], None
    w = h = depth = ctype = interlace = 0
    while p < len(d):
        ln, tag = struct.unpack_from(">I4s", d, p)
        body = d[p + 8:p + 8 + ln]
        if tag == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body)
        elif tag == b"PLTE":
            plte = body
        elif tag == b"IDAT":
            idat.append(body)
        p += 12 + ln
    if interlace:
        raise SystemExit("%s is an interlaced PNG; save it without interlacing" % path)
    chans = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = max(1, chans * depth // 8)
    stride = (w * chans * depth + 7) // 8
    raw = zlib.decompress(b"".join(idat))
    prev = bytearray(stride)
    lines = []
    for y in range(h):
        f = raw[y * (stride + 1)]
        cur = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = cur[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if f == 1:
                cur[i] = (cur[i] + a) & 255
            elif f == 2:
                cur[i] = (cur[i] + b) & 255
            elif f == 3:
                cur[i] = (cur[i] + ((a + b) >> 1)) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                cur[i] = (cur[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        lines.append(cur)
        prev = cur

    def samples(row):
        if depth == 8:
            return list(row)
        if depth == 16:
            return list(row[0::2])
        out = []
        for byte in row:
            for s in range(8 - depth, -1, -depth):
                out.append((byte >> s) & ((1 << depth) - 1))
        return out[:w * chans]

    rows = []
    for row in lines:
        s = samples(row)
        scale = 255 // ((1 << min(depth, 8)) - 1)
        line = []
        for x in range(w):
            if ctype == 0:
                v = s[x] * scale
            elif ctype == 3:
                i = s[x]
                r, g, b = (plte[3 * i], plte[3 * i + 1], plte[3 * i + 2]) if plte and 3 * i + 2 < len(plte) else (0, 0, 0)
                v = (r + g + b) // 3
            elif ctype == 2:
                v = (s[3 * x] + s[3 * x + 1] + s[3 * x + 2]) // 3
            elif ctype == 4:
                v = s[2 * x] if s[2 * x + 1] >= 128 else 0
            else:
                v = (s[4 * x] + s[4 * x + 1] + s[4 * x + 2]) // 3 if s[4 * x + 3] >= 128 else 0
            line.append(v)
        rows.append(line)
    return w, h, rows


# ---- height of the drawn floor (for the planes of cells that become road) ------------------------------------------
class Floor:
    """Highest drawn asphalt / grass at (x, z), from terrain.map: the heightmap's planes were fitted to it."""
    G = 2000.0

    def __init__(self, tris):
        self.tris = tris
        self.idx = collections.defaultdict(list)
        for k, t in enumerate(tris):
            xs, zs = [v[0] for v in t], [v[2] for v in t]
            for gx in range(int(min(xs) // self.G), int(max(xs) // self.G) + 1):
                for gz in range(int(min(zs) // self.G), int(max(zs) // self.G) + 1):
                    self.idx[(gx, gz)].append(k)

    def height(self, x, z):
        best = None
        for k in self.idx.get((int(x // self.G), int(z // self.G)), ()):
            A, B, C = self.tris[k]
            d = (B[2] - C[2]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[2] - C[2])
            if abs(d) < 1e-9:
                continue
            l1 = ((B[2] - C[2]) * (x - C[0]) + (C[0] - B[0]) * (z - C[2])) / d
            l2 = ((C[2] - A[2]) * (x - C[0]) + (A[0] - C[0]) * (z - C[2])) / d
            l3 = 1 - l1 - l2
            if min(l1, l2, l3) >= -1e-6:
                y = l1 * A[1] + l2 * B[1] + l3 * C[1]
                if best is None or y > best:
                    best = y
        return best


def fit_plane(floor, x0, z0, dx, dz, sub=4):
    """Plane (A, B, C, D) y = -(A x + C z + D) / B through the floor's height at sub x sub points of the cell; None if too few."""
    pts = []
    for i in range(sub):
        for j in range(sub):
            x, z = x0 + (i + 0.5) * dx / sub, z0 + (j + 0.5) * dz / sub
            y = floor.height(x, z)
            if y is not None:
                pts.append((x, z, y))
    if len(pts) < 3:
        return None
    n = len(pts)
    xm, zm, ym = (sum(p[k] for p in pts) / n for k in range(3))
    sxx = sum((p[0] - xm) ** 2 for p in pts)
    szz = sum((p[1] - zm) ** 2 for p in pts)
    sxz = sum((p[0] - xm) * (p[1] - zm) for p in pts)
    sxy = sum((p[0] - xm) * (p[2] - ym) for p in pts)
    szy = sum((p[1] - zm) * (p[2] - ym) for p in pts)
    det = sxx * szz - sxz * sxz
    if abs(det) < 1e-6 * max(sxx * szz, 1e-9):
        a = b = 0.0
    else:
        a = (sxy * szz - szy * sxz) / det
        b = (szy * sxx - sxy * sxz) / det
    c = ym - a * xm - b * zm
    nrm = math.sqrt(a * a + b * b + 1)
    return (-a / nrm, 1 / nrm, -b / nrm, -c / nrm)


# ---- export ----------------------------------------------------------------------------------------------------
def rle(values):
    """Run lengths of a 0/1 sequence, starting with a run of 0s (possibly empty)."""
    runs, cur, n = [], 0, 0
    for v in values:
        if v == cur:
            n += 1
        else:
            runs.append(n)
            cur, n = v, 1
    runs.append(n)
    return runs


def mask_rows(sp, mask):
    """PNG rows, north (highest z) first, 255 = road."""
    return [bytes(255 if mask[r * sp + c] else 0 for c in range(sp)) for r in range(sp - 1, -1, -1)]


def landmarks():
    raw = open(INFO, encoding="utf-8-sig").read()
    return {int(e[0]): e[1].strip() for e in json.loads(raw)}


def textured_tris(e):
    """The terrain's grass and road triangles with their pictures, for the editor's top view.
    -> (textures [{name, mime, b64}], flat list per triangle: tex, x1 z1 x2 z2 x3 z3, u1 v1 u2 v2 u3 v3), grass first so roads cover it."""
    import base64
    m = LF.read_map(e["terrain.map"])
    tex, tid, rows = [], {}, {"grass": [], "road": []}
    for name, tl in m["mats"]:
        c = texture_class(name)
        if c not in rows or name not in e:
            continue
        if name not in tid:
            tid[name] = len(tex)
            mime = "image/png" if name.lower().endswith(".png") else "image/jpeg"
            tex.append({"name": os.path.basename(name), "mime": mime, "b64": base64.b64encode(e[name]).decode()})
        for ti in tl:
            row = [tid[name]]
            for i in m["tris"][ti]:
                row += [int(round(m["verts"][i][0])), int(round(m["verts"][i][2]))]
            for i in m["tris"][ti]:
                row += [round(m["uvs"][i][0], 4), round(m["uvs"][i][1], 4)]
            rows[c].append(row)
    return tex, rows["grass"] + rows["road"]


def cmd_export(args):
    entries, e = read_dat(args.dat)
    sp, bmin, bmax, planes, cells = read_hmp(e["heightmap.hmp"])
    types = collections.Counter(planes[i][5] for i in cells)
    if set(types) - {T_ROAD, T_OUT}:
        raise SystemExit("1.dat has terrain types other than road/OUT: %s" % dict(types))
    mask = [1 if planes[i][5] == T_ROAD else 0 for i in cells]
    if args.split and args.split != sp:                    # a finer (or coarser) grid: every new cell takes its parent's value
        pm = parent_map(sp, args.split)
        mask = [mask[pm[r] * sp + pm[c]] for r in range(args.split) for c in range(args.split)]
        sp = args.split
    path = read_path(e["path.dat"])
    if is_classic(path):                                   # the shipped "go straight" notices (hard-coded numbers) become curve info
        for i in CLASSIC_FORWARD:
            path[i][0] = FORWARD

    mesh = {"sea": [], "grass": [], "other": [], "road": [], "bound": []}
    for name, key in (("terrain.map", None), ("sea.map", "sea"), ("boundary.map", "bound")):
        if name not in e:
            continue
        for cls, tris in mesh_tris(e[name]).items():
            k = key or cls
            for t in tris:
                mesh[k].extend(int(round(v)) for p in t for v in (p[0], p[2]))
    tex, ttris = textured_tris(e)
    data = {
        "tex": tex, "ttris": ttris,
        "split": sp, "bmin": [bmin[0], bmin[2]], "bmax": [bmax[0], bmax[2]],
        "rle": rle(mask),
        "path": [{"c": c, "x": x, "y": y, "z": z, "o": i} for i, (c, x, y, z) in enumerate(path)],
        "landmarks": landmarks(),
        "mesh": mesh,
    }
    html = open(TEMPLATE, encoding="utf-8").read()
    marker = "/*__TRACK_DATA__*/null"
    if marker not in html:
        raise SystemExit("template has no data marker")
    open(EDITOR, "w", encoding="utf-8").write(html.replace(marker, json.dumps(data, separators=(",", ":"))))
    os.makedirs(ORIG_DIR, exist_ok=True)
    write_png(os.path.join(ORIG_DIR, MASK_NAME), sp, sp, mask_rows(sp, mask))
    json.dump({"version": 1, "points": data["path"]}, open(os.path.join(ORIG_DIR, PATH_NAME), "w"), indent=1)
    print("%d road cells of %d (cells %.0f x %.0f units), %d waypoints" % (sum(mask), sp * sp, (bmax[0] - bmin[0]) / sp,
                                                                          (bmax[2] - bmin[2]) / sp, len(path)))
    print("wrote %s (open it in a browser); the unedited %s and %s are in %s" % (os.path.relpath(EDITOR, ROOT), MASK_NAME, PATH_NAME,
                                                                              os.path.relpath(ORIG_DIR, ROOT)))


# ---- apply -------------------------------------------------------------------------------------------------------
def newest(patterns):
    files = [f for p in patterns for f in glob.glob(p)]
    return max(files, key=os.path.getmtime) if files else None


def parent_map(old, new):
    """For each of `new` cells along an axis, the index of the `old` cell that holds its centre."""
    return [min(old - 1, (2 * i + 1) * old // (2 * new)) for i in range(new)]


def load_mask(path):
    """-> (n, mask): the PNG is the heightmap, n x n cells, 1 pixel per cell (row 0 = north)."""
    w, h, rows = read_png(path)
    if w != h:
        raise SystemExit("%s is %d x %d; the mask has to be square (1 pixel per cell)" % (path, w, h))
    mask = [0] * (w * w)
    for r in range(w):                           # heightmap row r (south = 0) is PNG row w - 1 - r
        mask[r * w:(r + 1) * w] = [1 if v >= 128 else 0 for v in rows[w - 1 - r]]
    return w, mask


def cmd_apply(args):
    dl = os.path.join(os.path.expanduser("~"), "Downloads")
    mask_file = args.mask or newest([os.path.join(p, "pyongyang-mask*.png") for p in (os.getcwd(), HERE, dl)])
    path_file = args.path or newest([os.path.join(p, "pyongyang-path*.json") for p in (os.getcwd(), HERE, dl)])
    if not mask_file and not path_file:
        raise SystemExit("no %s / %s found (looked in the current folder, tools/pyongyang and Downloads); pass --mask / --path" %
                         (MASK_NAME, PATH_NAME))
    entries, e = read_dat(args.dat)
    sp, bmin, bmax, planes, cells = read_hmp(e["heightmap.hmp"])
    out = {}

    # --- heightmap. The mask PNG is the new grid: n x n cells over the same area. A cell that keeps its old value keeps the plane
    # of the old cell it lies in (a plane is global, so the height there doesn't change); a cell that flips gets its own.
    if mask_file:
        print("mask:", mask_file, "(saved %s)" % time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(mask_file))))
        untouched = os.path.join(ORIG_DIR, MASK_NAME)
        if os.path.exists(untouched) and open(untouched, "rb").read() == open(mask_file, "rb").read():
            print("  note: this mask is identical to the unedited one in original/ - did you download your edited mask?")
        n, new = load_mask(mask_file)
        if n > args.max_split:
            raise SystemExit("%d x %d cells is more than the %d allowed (the game reads every cell when a race loads); --max-split to override"
                             % (n, n, args.max_split))
        dx, dz = (bmax[0] - bmin[0]) / n, (bmax[2] - bmin[2]) / n
        pm = parent_map(sp, n)
        was_road = [p[5] == T_ROAD for p in planes]
        floor = None
        n_planes = len(planes)
        planes = list(planes)
        index = {p: i for i, p in enumerate(planes)}

        def plane_no(p):
            i = index.get(p)
            if i is None:
                index[p] = i = len(planes)
                planes.append(p)
            return i

        added = removed = fitted = 0
        out_cells = []
        for r in range(n):
            prow = pm[r] * sp
            for c in range(n):
                pc = cells[prow + pm[c]]
                want = new[r * n + c]
                if want == was_road[pc]:
                    out_cells.append(pc)
                    continue
                A, B, C, D, fr, _ = planes[pc]
                if want:                                    # OUT -> road: the plane of the drawn floor if there is one
                    added += 1
                    if floor is None:
                        tris = mesh_tris(e["terrain.map"])
                        floor = Floor(tris["road"] + tris["grass"])
                    f = fit_plane(floor, bmin[0] + c * dx, bmin[2] + r * dz, dx, dz)
                    if f:
                        A, B, C, D = f
                        fitted += 1
                    out_cells.append(plane_no((A, B, C, D, fr, T_ROAD)))
                else:                                       # road -> OUT: same plane, the game puts the car back
                    removed += 1
                    out_cells.append(plane_no((A, B, C, D, fr, T_OUT)))
        if len(planes) >= 65535:
            raise SystemExit("too many heightmap planes (%d)" % len(planes))
        print("heightmap: %d x %d cells of %.0f x %.0f units (was %d x %d); %d cells became road (%d with a plane fitted to the drawn "
              "floor), %d became OUT; %d planes (was %d)" % (n, n, dx, dz, sp, sp, added, fitted, removed, len(planes), n_planes))
        out["heightmap.hmp"] = LF.write_heightmap(n, bmin, bmax, planes, out_cells)
        out["_mask"] = new

    # --- path
    renumber = {}
    if path_file:
        print("path:", path_file, "(saved %s)" % time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(path_file))))
        pts = json.load(open(path_file))["points"]
        if len(pts) < 4:
            raise SystemExit("a track needs at least 4 waypoints")
        oldpath = read_path(e["path.dat"])
        if is_classic(oldpath):                            # an older export has no "go straight" notices yet
            for p in pts:
                if p.get("o", -1) in CLASSIC_FORWARD:
                    p["c"] = FORWARD
        codes = notice_codes(pts)
        n = len(pts)
        res = []
        for i, p in enumerate(pts):
            y = p.get("y")
            if y is None:                                  # new waypoint: height halfway between its neighbours (it is not used for much)
                ys = [q.get("y") for q in (pts[i - 1], pts[(i + 1) % n]) if q.get("y") is not None]
                y = sum(ys) / len(ys) if ys else 0.0
            res.append((codes[i], float(p["x"]), float(y), float(p["z"])))
        out["path.dat"] = LF.write_path(res)
        out["_path"] = res
        for i, p in enumerate(pts):
            if p.get("o", -1) >= 0:
                renumber[p["o"]] = i
        moved = sum(1 for i, p in enumerate(pts) if 0 <= p.get("o", -1) < len(oldpath) and
                    (abs(oldpath[p["o"]][1] - p["x"]) > 0.5 or abs(oldpath[p["o"]][3] - p["z"]) > 0.5))
        print("path: %d waypoints (was %d), %d moved; policewoman notices: %d (+ %d waypoints where one stays up)" %
              (n, len(oldpath), moved, sum(1 for c in codes if c in NOTICES), codes.count(KEEP)))
        if any(c in (KEEP, FORWARD) for c in codes) and not args.dry_run and not args.out:
            print("  the notices need the patched game: run `python tools/patch.py` (tools/guides.py)")

    # --- landmark numbers in info.txt
    if renumber and any(a != b for a, b in renumber.items()):
        raw = open(INFO, "rb").read().decode("utf-8")
        missing = [k for k in landmarks() if k not in renumber]
        if missing:
            raise SystemExit("landmark waypoint(s) %s of info.txt were deleted; put them back in the editor" % missing)
        new_raw = re.sub(r"(?m)^\[(\d+),", lambda m: "[%d," % renumber[int(m.group(1))], raw)
        if new_raw != raw and (args.dry_run or args.out):
            print("info.txt: landmark numbers would be renumbered (not written with --dry-run / --out)")
        elif new_raw != raw:
            open(INFO, "wb").write(new_raw.encode("utf-8"))
            print("info.txt: landmark waypoint numbers renumbered -> run `python tools/patch.py` to rebuild PYracer_chaos.swf")

    if args.dry_run:
        print("dry run: nothing written")
        return
    new_entries = [(n, t, out.get(n, d)) for n, t, d in entries]
    target = args.out or args.dat
    tmp = target + ".tmp"
    open(tmp, "wb").write(LF.pack_dat(new_entries))
    # read it back the way the game will
    chk_entries, chk = read_dat(tmp)
    csp, _, _, cplanes, ccells = read_hmp(chk["heightmap.hmp"])
    if "_mask" in out and [1 if cplanes[i][5] == T_ROAD else 0 for i in ccells] != out["_mask"]:
        raise SystemExit("check failed: the written heightmap does not match the mask")
    if "_path" in out and len(read_path(chk["path.dat"])) != len(out["_path"]):
        raise SystemExit("check failed: the written path has the wrong length")
    os.replace(tmp, target)
    print("wrote", target, "(undo with `git checkout 1.dat`)")


def cmd_hints(args):
    """Repair the policewoman's notices of a path that was edited before the notices were carried by the waypoints: needs the path
    JSON that was applied (its `o` numbers say which waypoint is which of the original ones) and the unedited 1.dat."""
    dl = os.path.join(os.path.expanduser("~"), "Downloads")
    path_file = args.path or newest([os.path.join(p, "pyongyang-path*.json") for p in (os.getcwd(), HERE, dl)])
    if not path_file:
        raise SystemExit("no %s found; pass --path (the file `apply` used)" % PATH_NAME)
    print("path:", path_file, "(saved %s)" % time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(path_file))))
    pts = json.load(open(path_file))["points"]
    entries, e = read_dat(args.dat)
    cur = read_path(e["path.dat"])
    if len(cur) != len(pts) or any(abs(c[1] - p["x"]) > 1 or abs(c[3] - p["z"]) > 1 for c, p in zip(cur, pts)):
        raise SystemExit("%s is not the path 1.dat was built from (%d vs %d waypoints, or they differ): use the file you gave `apply`" %
                         (os.path.basename(path_file), len(pts), len(cur)))
    if args.original:
        raw = open(args.original, "rb").read()
    else:
        import subprocess
        try:
            raw = subprocess.run(["git", "show", "HEAD:1.dat"], cwd=ROOT, check=True, capture_output=True).stdout
        except (OSError, subprocess.CalledProcessError):
            raise SystemExit("couldn't read the unedited 1.dat from git; pass --original")
    orig = read_path({n: d for n, _, d in LF.unpack_dat(raw)}["path.dat"])
    if not is_classic(orig):
        raise SystemExit("the 'original' 1.dat doesn't have the shipped path (%d waypoints)" % len(orig))
    for i in CLASSIC_FORWARD:
        orig[i][0] = FORWARD
    base = [{"c": orig[p["o"]][0] if p.get("o", -1) >= 0 and orig[p["o"]][0] in NOTICES else 0, "o": p.get("o", -1)} for p in pts]
    codes = notice_codes(base)
    print("policewoman notices: %d, plus %d waypoints where one stays up (%d changed)" %
          (sum(1 for c in codes if c in NOTICES), codes.count(KEEP), sum(1 for c, q in zip(codes, cur) if c != q[0])))
    if args.dry_run:
        print("dry run: nothing written")
        return
    new = LF.write_path([(codes[i], c[1], c[2], c[3]) for i, c in enumerate(cur)])
    tmp = args.dat + ".tmp"
    open(tmp, "wb").write(LF.pack_dat([(n, t, new if n == "path.dat" else d) for n, t, d in entries]))
    chk = read_dat(tmp)[1]
    if [c[0] for c in read_path(chk["path.dat"])] != codes or chk["heightmap.hmp"] != e["heightmap.hmp"]:
        raise SystemExit("check failed")
    os.replace(tmp, args.dat)
    print("wrote", args.dat, "- now run `python tools/patch.py` (tools/guides.py reads these)")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("export", help="write the editor page and the starting mask / path files")
    a.add_argument("--dat", default=DAT)
    a.add_argument("--split", type=int, help="edit on a grid of N x N cells instead of 1.dat's own (a finer grid is just the old one cut up; "
                   "`apply` then writes the grid the mask PNG has)")
    a.set_defaults(fn=cmd_export)
    b = sub.add_parser("apply", help="patch 1.dat from the editor's downloads")
    b.add_argument("--mask", help="mask PNG (default: newest %s in the cwd, tools/pyongyang or Downloads)" % MASK_NAME)
    b.add_argument("--path", help="path JSON (default: newest %s ...)" % PATH_NAME)
    b.add_argument("--dat", default=DAT)
    b.add_argument("--out", help="write here instead of over 1.dat")
    b.add_argument("--max-split", type=int, default=2000, help="refuse a grid with more cells per side than this (default 2000)")
    b.add_argument("--dry-run", action="store_true")
    b.set_defaults(fn=cmd_apply)
    c = sub.add_parser("hints", help="one-off: rebuild the policewoman's notices of a path edited before they were stored in the waypoints")
    c.add_argument("--path", help="the path JSON `apply` used (default: newest %s ...)" % PATH_NAME)
    c.add_argument("--original", help="the unedited 1.dat (default: `git show HEAD:1.dat`)")
    c.add_argument("--dat", default=DAT)
    c.add_argument("--dry-run", action="store_true")
    c.set_defaults(fn=cmd_hints)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
