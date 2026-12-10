"""Scale an existing 2.dat uniformly (the rasters / model that build.py needs are not kept with the repo).

    python tools/nurburgring/rescale.py <in 2.dat> <out 2.dat> <factor>      # factor < 1 shrinks, e.g. 0.6666667 = 1.5x smaller

Everything is scaled about the origin (the level is centred on it): map vertices, game objects, cell grid bounds, collision walls,
heightmap bounds and plane offsets, waypoints. Texture coordinates are kept, so textures shrink with the world. A heightmap plane
A x + B y + C z + D = 0 only changes its D (D' = D * factor); the normal stays.
Note the road gets narrower by the same factor while the car keeps its size.
"""
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import levelfile as LF  # noqa: E402


def scale_map(d, s):
    b = bytearray(d)
    geom_ofs, split, nv, nu, nt = struct.unpack_from("<5i", b, 8)
    nm, mtl_ofs, hei, nobj, obj_ofs, ncell, cell_ofs = struct.unpack_from("<7i", b, 52)

    def mul(ofs, n):
        for i in range(n):
            struct.pack_into("<f", b, ofs + 4 * i, struct.unpack_from("<f", b, ofs + 4 * i)[0] * s)

    mul(geom_ofs, nv * 3)           # vertices
    mul(28, 6)                       # bounding box max / min
    mul(80, 6)                       # grid max / min
    for i in range(nobj):            # objects: x y z angle type
        mul(obj_ofs + 20 * i, 3)
    return bytes(b)


def scale_hmp(d, s):
    b = bytearray(d)
    nf = struct.unpack_from("<i", b, 12)[0]
    for o in range(16, 40, 4):
        struct.pack_into("<f", b, o, struct.unpack_from("<f", b, o)[0] * s)
    for i in range(nf):
        o = 40 + 24 * i + 12          # A B C D friction type -> D
        struct.pack_into("<f", b, o, struct.unpack_from("<f", b, o)[0] * s)
    return bytes(b)


def scale_path(d, s):
    b = bytearray(d)
    n = struct.unpack_from("<i", b, 0)[0]
    for i in range(n):
        o = 4 + 16 * i + 4
        for k in range(3):
            struct.pack_into("<f", b, o + 4 * k, struct.unpack_from("<f", b, o + 4 * k)[0] * s)
    return bytes(b)


def main(src, dst, s):
    entries = LF.unpack_dat(open(src, "rb").read())
    out = []
    for name, typ, data in entries:
        if name.endswith(".map"):
            data = scale_map(data, s)
        elif name.endswith(".hmp"):
            data = scale_hmp(data, s)
        elif name == "path.dat":
            data = scale_path(data, s)
        out.append((name, typ, data))
    open(dst, "wb").write(LF.pack_dat(out))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], float(sys.argv[3]))
