"""Writers for the game's level formats (the inverse of resourcemgr.RResourceMap / RResourceHeightmap / RResourcePath /
RResourceFile in the original SWF; see dump/PYracer/resourcemgr.*.txt).

All numbers are little endian.

N.dat   raw-DEFLATE( int count | count x [ byte len, name, byte type ] | count x [ int size, data ] )
        type 10 texture (name keeps its extension), 2 map, 3 heightmap, 4 path, 1 obj;
        the game strips the last 4 characters of non-texture names ("terrain.map" -> "terrain").
*.map   120 byte header, geometry (vertices xyz float, triangles 3 x ushort, uv float pair per vertex), a 116 byte record per
        material (int offset, int face count, int 0, char[100] texture name, 2 ushort) followed by the ushort triangle indices of
        each material, game object positions (x y z angle float, type int), a table of square-grid cells (24 bytes each) and per
        cell its visible cells, triangles and vertices (int indices).
*.hmp   header (ident, version, split, face count, max xyz, min xyz), 24 byte planes (A B C D friction, int type),
        then split*split ushort plane numbers (index = z cell * split + x cell, x cell = |x - min.x| / dx).
path.dat int count, count x (int curve info, x, y, z float)
"""
import struct
import zlib

MAP_IDENT = 1245859584
MAP_VERSION = 16777216
HMP_IDENT = 0x4A424F00
HMP_VERSION = 16777216

TEXTURE, OBJ, MAP, HEIGHTMAP, PATH = 10, 1, 2, 3, 4   # entry types in a .dat (values seen in 1.dat)


def pack_dat(entries):
    """entries: list of (name, type, bytes) -> bytes of the .dat file."""
    out = bytearray(struct.pack("<i", len(entries)))
    for name, typ, _ in entries:
        nb = name.encode("latin1")
        out += bytes([len(nb)]) + nb + bytes([typ])
    for _, _, data in entries:
        out += struct.pack("<i", len(data)) + data
    comp = zlib.compressobj(9, zlib.DEFLATED, -15)
    return comp.compress(bytes(out)) + comp.flush()


def unpack_dat(raw):
    d = zlib.decompress(raw, -15)
    n = struct.unpack_from("<i", d, 0)[0]
    p = 4
    infos = []
    for _ in range(n):
        ln = d[p]
        name = d[p + 1:p + 1 + ln].decode("latin1")
        typ = d[p + 1 + ln]
        infos.append((name, typ))
        p += 2 + ln
    entries = []
    for name, typ in infos:
        sz = struct.unpack_from("<i", d, p)[0]
        entries.append((name, typ, d[p + 4:p + 4 + sz]))
        p += 4 + sz
    return entries


def write_map(verts, uvs, tris, tri_mat, mat_names, objs, grid_min, grid_max, division, cells, split=8):
    """verts: [(x,y,z)], uvs: [(u,v)] (v as stored: the game uses 1 - v), tris: [(a,b,c)], tri_mat: material index per triangle,
    mat_names: texture names, objs: [(x,y,z,angle,type)], grid_min/max: (x, z) of the cell grid, division: cells per side,
    cells: per cell (row-major, z rows) a dict {pvs: [cell ids], tris: [tri ids], verts: [vertex ids]}."""
    assert len(verts) == len(uvs) and len(verts) < 65536, len(verts)
    assert len(cells) == division * division
    nv, nt, nm = len(verts), len(tris), len(mat_names)
    xs = [v[0] for v in verts] or [0.0]
    ys = [v[1] for v in verts] or [0.0]
    zs = [v[2] for v in verts] or [0.0]
    geom = bytearray()
    for v in verts:
        geom += struct.pack("<3f", *v)
    for t in tris:
        geom += struct.pack("<3H", *t)
    for u in uvs:
        geom += struct.pack("<2f", *u)
    geom_ofs = 120
    mtl_ofs = geom_ofs + len(geom)
    poly_ofs = mtl_ofs + nm * 116
    per_mat = [[] for _ in range(nm)]
    for ti, m in enumerate(tri_mat):
        per_mat[m].append(ti)
    mtl = bytearray()
    poly = bytearray()
    for m in range(nm):
        mtl += struct.pack("<3i", poly_ofs + len(poly), len(per_mat[m]), 0)
        mtl += mat_names[m].encode("latin1")[:99].ljust(100, b"\0")
        mtl += struct.pack("<2H", 0, 0)
        poly += struct.pack("<%dH" % len(per_mat[m]), *per_mat[m])
    obj_ofs = poly_ofs + len(poly)
    objb = bytearray()
    for o in objs:
        objb += struct.pack("<4fi", *o)
    cell_ofs = obj_ofs + len(objb)
    table = bytearray()
    data = bytearray()
    data_base = cell_ofs + len(cells) * 24
    for c in cells:
        pvs, tl, vl = c["pvs"], c["tris"], c["verts"]
        co = data_base + len(data)
        data += struct.pack("<%di" % len(pvs), *pvs)
        to = data_base + len(data)
        data += struct.pack("<%di" % len(tl), *tl)
        uo = data_base + len(data)
        data += struct.pack("<%di" % len(vl), *vl)
        table += struct.pack("<6i", len(pvs), len(tl), len(vl), to, uo, co)
    end = data_base + len(data)
    head = struct.pack("<ii", MAP_IDENT, MAP_VERSION)
    head += struct.pack("<5i", geom_ofs, split, nv, nv, nt)
    head += struct.pack("<3f", max(xs), max(ys), max(zs)) + struct.pack("<3f", min(xs), min(ys), min(zs))
    head += struct.pack("<7i", nm, mtl_ofs, 0, len(objs), obj_ofs, len(cells), cell_ofs)
    head += struct.pack("<3f", grid_max[0], 0.0, grid_max[1]) + struct.pack("<3f", grid_min[0], 0.0, grid_min[1])
    head += struct.pack("<4i", 0, 0, end, end)
    assert len(head) == 120
    return bytes(head + geom + mtl + poly + objb + table + data)


def write_heightmap(split, bmin, bmax, planes, cells):
    """planes: [(A, B, C, D, friction, type)] (plane A x + B y + C z + D = 0), cells: split*split plane numbers."""
    assert len(cells) == split * split and len(planes) < 65536
    out = struct.pack("<4i", HMP_IDENT, HMP_VERSION, split, len(planes))
    out += struct.pack("<3f", *bmax) + struct.pack("<3f", *bmin)
    for p in planes:
        out += struct.pack("<5fi", *p)
    out += struct.pack("<%dH" % len(cells), *cells)
    return out


def write_path(points):
    """points: [(curve, x, y, z)] (the game appends the first point again to close the loop)."""
    out = struct.pack("<i", len(points))
    for p in points:
        out += struct.pack("<ifff", *p)
    return out


def read_map(d):
    """Parse a .map the way the game does (used to check what we write)."""
    ident, ver = struct.unpack_from("<ii", d, 0)
    geom_ofs, split, nv, nu, nt = struct.unpack_from("<5i", d, 8)
    nm, mtl_ofs, hei, nobj, obj_ofs, ncell, cell_ofs = struct.unpack_from("<7i", d, 52)
    p = geom_ofs
    verts = [struct.unpack_from("<3f", d, p + 12 * i) for i in range(nv)]
    p += 12 * nv
    tris = [struct.unpack_from("<3H", d, p + 6 * i) for i in range(nt)]
    p += 6 * nt
    uvs = [struct.unpack_from("<2f", d, p + 8 * i) for i in range(nu)]
    mats = []
    for i in range(nm):
        q = mtl_ofs + i * 116
        a, b, _ = struct.unpack_from("<3i", d, q)
        mats.append((d[q + 12:q + 112].split(b"\0")[0].decode(), list(struct.unpack_from("<%dH" % b, d, a))))
    cells = []
    for i in range(ncell):
        nc, ntr, nuv, to, uo, co = struct.unpack_from("<6i", d, cell_ofs + 24 * i)
        cells.append(dict(pvs=list(struct.unpack_from("<%di" % nc, d, co)), tris=list(struct.unpack_from("<%di" % ntr, d, to)),
                          verts=list(struct.unpack_from("<%di" % nuv, d, uo))))
    objs = [struct.unpack_from("<4fi", d, obj_ofs + 20 * i) for i in range(nobj)]
    return dict(verts=verts, tris=tris, uvs=uvs, mats=mats, cells=cells, objs=objs, ncell=ncell, split=split,
                gmax=struct.unpack_from("<3f", d, 80), gmin=struct.unpack_from("<3f", d, 92))
