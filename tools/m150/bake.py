# Reduces the M150A1 (M113 + TOW) model (a SketchUp OBJ export: ~1900 parts, 152,000 triangles, flat material colours) to a few hundred
# flat-coloured triangles for the Ambush effect (chaos/effects/ambush-model.js), plus the TOW missile on its own. Run:
#   blender -b --python tools/m150/bake.py -- <model>.obj <hull>,<top>[/<hull>,<top>...] <missile tris> chaos/assets/m150.json [preview-prefix]
#   (triangle budgets of each level of detail, near to far; the asset was made with 1500,1300/500,450/140,90 120; the running gear is extra)
# (the .mtl must sit next to the .obj under the name its `mtllib` line gives; the original archive's file names are Chinese, rename both
# and fix that line if Blender says it can't read the MTL). With a preview prefix it also renders <prefix>_side.png etc. of the result.
#
# Method: the parts are sorted into three groups (hull, running gear, roof with the launcher) with their own triangle budgets. Hull and
# running gear are voxel-remeshed (the parts overlap and are open, so plain decimation falls apart; as tools/statue/bake.py), the roof
# parts are welded and their coplanar faces merged instead (remeshing loses the thin launcher). Each loose piece is then Collapse-
# decimated on its own, with a share of the budget by its area (crumbs are dropped). Each low triangle takes the colour of the full-detail
# surface seen from outside along its normal. The far version uses a coarser remesh.
# Left out: the four whip antennas (thin, 2 m tall), the spare missile lying next to the vehicle, and the missile inside the launch tube,
# which becomes the separate `missile` mesh.
#
# Output JSON (game model space: x sideways, y up, front towards -z; metres * K, see below):
#   lods: [{ verts, tris }, ...]  the vehicle, detailed to simple (Papervision draws every triangle in AS3, so far away it gets fewer);
#                origin on the ground under the middle of the hull; tris = [a, b, c, colour, ...], colour indexes `pal` (a fixed light
#                is baked into the colours: the game draws props unlit)
#   missile: { verts, tris }     origin in the middle of the missile on its axis, nose towards -z
#   pal
#   muzzle   [x, y, z] the front end of the launch tube (on the missile's axis), in the vehicle's space
#   nozzles  [x, y, z] of the right flight-motor nozzle in the missile's space (the left one is at -x): the TOW's two side nozzles
#   size     { len, wid, h } of the vehicle (its bounding box); missileLen
import bpy, bmesh, sys, json, math
import mathutils
from mathutils.bvhtree import BVHTree

args = sys.argv[sys.argv.index('--') + 1:]
OBJ, BUDGET, MTRIS, OUT = args[0], args[1], int(args[2]), args[3]
PREVIEW = args[4] if len(args) > 4 else None
LODS = [dict(zip(('hull', 'top'), (int(v) for v in b.split(',')))) for b in BUDGET.split('/')]
K = 100.0                         # game units per metre: the stick man is ~175 tall, so this M113 comes out ~490 long (the player's car is ~300)
# remesh voxel sizes (metres; None = no remesh) per level of detail, near to far: the decimator can't go far below a few hundred
# triangles on a fine remesh (thin features it won't collapse), so the simpler versions start from a coarser one
VOXELS = [{'hull': 0.02, 'top': 0.008}, {'hull': 0.035, 'top': 0.015}, {'hull': 0.09, 'top': 0.06}]
VOXEL_MISSILE = 0.006
# The game draws props unlit (flat colour per triangle, PV3D BitmapMaterial), so a fixed light is baked into the colours: without it
# every sand-coloured face is the same colour and only the outline shows. Blender space (x sideways, -y = front, z up): from above,
# in front, a little to the side. shade = AMBIENT + DIFFUSE * max(0, n . LIGHT), in steps of SHADE_STEP.
LIGHT = mathutils.Vector((0.4, -0.6, 0.9)).normalized()
AMBIENT, DIFFUSE, SHADE_STEP = 0.48, 0.62, 0.05
MIN_PART = {'top': 0.08}          # roof parts smaller than this (bounding box diagonal, metres) are left out
MIN_PIECE = 8                     # a loose piece whose share of its group's triangles (by area) is below half this is dropped, the others keep at least this

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.wm.obj_import(filepath=OBJ, use_split_groups=True)
obs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
print('parts', len(obs), 'faces', sum(len(o.data.polygons) for o in obs))

def bounds(o):
    w = [o.matrix_world @ mathutils.Vector(c) for c in o.bound_box]
    return [min(v[i] for v in w) for i in range(3)], [max(v[i] for v in w) for i in range(3)]

# Blender (after the OBJ import): x sideways, y = towards the back of the vehicle (its front is at -y), z up
# The vehicle is reduced in three groups with their own triangle budgets (one global decimation flattened the thin launcher to a sliver):
#   top   - everything on the roof (min z above ROOF_Z, or reaching above PEDESTAL_Z): the TOW launcher on its pedestal, the machine gun cupola, the hatches
#   gear  - the running gear (low and at the sides): tracks, road wheels, sprockets
#   hull  - the rest
ROOF_Z = 1.74
PEDESTAL_Z = 2.0                  # parts reaching above this are on the roof too (the launcher's pedestal starts inside the hull)
groups = {'hull': [], 'top': []}
# The running gear is drawn from scratch instead (decimated, the ~140 track links and the spoked wheels became a tangle of spikes):
# a smooth track band through the links' centres and plain wheel discs where the model's wheels are (running_gear()).
gear = {'links': [], 'wheels': []}
def is_link(lo, hi):
    return 0.3 < hi[0] - lo[0] < 0.45 and hi[1] - lo[1] < 0.25 and hi[2] - lo[2] < 0.25 and hi[2] < 0.9
missile, dropped = [], 0
for o in obs:
    lo, hi = bounds(o)
    if 'antenna' in o.name or ' Group14 ' in o.name + ' ' or lo[0] > 3.2:   # the whip antennas; the spare missile beside the vehicle and its stand
        dropped += 1
    elif 'bone_rock0_1 ' in o.name + ' ':                   # the missile in the launch tube
        missile.append(o)
    elif math.dist(lo, hi) < MIN_PART.get('top' if lo[2] > ROOF_Z or hi[2] > PEDESTAL_Z else 'hull', 0):
        dropped += 1
    elif lo[2] > ROOF_Z or hi[2] > PEDESTAL_Z:
        groups['top'].append(o)
    elif is_link(lo, hi):                                   # a track link: measured (track_loop), not drawn as it is
        gear['links'].append((lo, hi))
    elif 'wheel_' in o.name or ' Group384 ' in o.name + ' ':  # sprockets, idlers, road wheels: measured (wheel_discs)
        gear['wheels'].append(o)
    elif 'suspens' in o.name:                               # the suspension arms, hidden behind the road wheels
        dropped += 1
    else:
        groups['hull'].append(o)
print({k: len(v) for k, v in groups.items()}, 'links', len(gear['links']), 'wheel parts', len(gear['wheels']), 'missile parts', len(missile), 'dropped', dropped)

def joined(parts, name):
    """One mesh object (world space) holding all `parts`, keeping each face's material name in a parallel list."""
    bm = bmesh.new()
    mats = []
    for o in parts:
        me = o.data.copy(); me.transform(o.matrix_world)
        names = [m.name if m else '' for m in me.materials] or ['']
        tmp = bmesh.new(); tmp.from_mesh(me)
        bmesh.ops.triangulate(tmp, faces=tmp.faces)
        off = len(bm.verts)
        vs = [bm.verts.new(v.co) for v in tmp.verts]
        for f in tmp.faces:
            try:
                bm.faces.new([vs[v.index] for v in f.verts]); mats.append(names[min(f.material_index, len(names) - 1)])
            except ValueError:
                pass                                         # a duplicate face
        tmp.free()
    me = bpy.data.meshes.new(name); bm.to_mesh(me); bm.free()
    ob = bpy.data.objects.new(name, me); bpy.context.collection.objects.link(ob)
    return ob, mats

def low_poly(src, voxel, target):
    """Remeshes (voxel) or welds + merges coplanar faces (voxel None), then decimates each loose piece on its own, with a share of `target`
    by its area (one decimation of the whole group starved some pieces: the launcher's pedestal became a pyramid). Pieces whose share
    would be under MIN_PIECE triangles are dropped (bolts, handles), except the biggest few."""
    ob = bpy.data.objects.new(src.name + '_low', src.data.copy()); bpy.context.collection.objects.link(ob)
    bpy.context.view_layer.objects.active = ob
    for x in bpy.context.view_layer.objects: x.select_set(False)
    ob.select_set(True)
    if voxel:
        r = ob.modifiers.new('r', 'REMESH'); r.mode = 'VOXEL'; r.voxel_size = voxel; r.adaptivity = 0
        bpy.ops.object.modifier_apply(modifier='r')
        bm = bmesh.new(); bm.from_mesh(ob.data); bmesh.ops.triangulate(bm, faces=bm.faces); bm.to_mesh(ob.data); bm.free()   # (the ratio counts triangles)
    else:                                                    # no remesh: weld the parts' seams so the decimator can work across them
        bm = bmesh.new(); bm.from_mesh(ob.data); bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.004)
        # SketchUp's flat panels come as fans of slivers: merge coplanar faces first, so the triangles go to the shape, not the panels
        bmesh.ops.dissolve_limit(bm, angle_limit=math.radians(2), verts=bm.verts, edges=bm.edges)
        bmesh.ops.triangulate(bm, faces=bm.faces)
        bm.to_mesh(ob.data); bm.free()
    mid = len(ob.data.polygons)
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT'); bpy.ops.mesh.separate(type='LOOSE')
    bpy.ops.object.mode_set(mode='OBJECT')
    pieces = [o for o in bpy.context.selected_objects]
    area = {o.name: sum(p.area for p in o.data.polygons) for o in pieces}
    total = sum(area.values()) or 1
    pieces.sort(key=lambda o: -area[o.name])
    keep, dropped = [], 0
    for i, o in enumerate(pieces):
        share = target * area[o.name] / total
        if share < MIN_PIECE / 2 and i >= 3:
            bpy.data.objects.remove(o); dropped += 1; continue
        n = len(o.data.polygons)
        if n > share:
            for x in bpy.context.view_layer.objects: x.select_set(False)
            o.select_set(True); bpy.context.view_layer.objects.active = o
            d = o.modifiers.new('d', 'DECIMATE'); d.decimate_type = 'COLLAPSE'; d.ratio = max(MIN_PIECE, share) / n
            bpy.ops.object.modifier_apply(modifier='d')
        keep.append(o)
    for x in bpy.context.view_layer.objects: x.select_set(False)
    for o in keep: o.select_set(True)
    bpy.context.view_layer.objects.active = keep[0]
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    bm = bmesh.new(); bm.from_mesh(ob.data); bmesh.ops.triangulate(bm, faces=bm.faces); bm.to_mesh(ob.data); bm.free()
    print(src.name, len(src.data.polygons), '->', mid, '(%d pieces, %d dropped) ->' % (len(pieces), dropped), len(ob.data.polygons))
    return ob

# flat colours: the materials' diffuse colours (SketchUp writes them as sRGB)
mtl = {}
for m in bpy.data.materials:
    c = m.diffuse_color
    mtl[m.name] = (round(c[0] * 255) << 16) | (round(c[1] * 255) << 8) | round(c[2] * 255)
# Blender's importer turns the Kd values into linear colours; read the .mtl itself to keep the sRGB numbers
try:
    import os
    with open(os.path.join(os.path.dirname(OBJ), [l.split(None, 1)[1].strip() for l in open(OBJ, encoding='utf-8', errors='replace') if l.startswith('mtllib')][0]), encoding='utf-8', errors='replace') as f:
        cur = None
        for l in f:
            if l.startswith('newmtl'): cur = l.split(None, 1)[1].strip()
            elif l.startswith('Kd') and cur:
                r, g, b = (float(v) for v in l.split()[1:4])
                mtl[cur] = (round(r * 255) << 16) | (round(g * 255) << 8) | round(b * 255)
except Exception as e:
    print('mtl read failed, using Blender colours:', e)

pal, pal_idx = [], {}
def colour_of(rgb, normal=None):
    if normal is not None:                               # baked light
        k = AMBIENT + DIFFUSE * max(0.0, normal.dot(LIGHT))
        k = round(min(1.08, k) / SHADE_STEP) * SHADE_STEP
        rgb = tuple(min(255, round(((rgb >> sh) & 255) * k)) for sh in (16, 8, 0))
        rgb = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]
    if rgb not in pal_idx:
        pal_idx[rgb] = len(pal); pal.append(rgb)
    return pal_idx[rgb]

def export(lows, to_game, shade=True):
    """lows: [(low-poly object, full-detail object, its face materials)] -> one mesh. Each low triangle takes the colour of the full-detail
    surface seen from outside along its normal (the nearest face can be an inside one: the hull's interior is a different colour),
    shaded by the baked light. Triangles are wound CLOCKWISE seen from outside (Blender's are counter-clockwise; Papervision culls the
    other way, checked in the game), consistently (remeshed: closed), so the game can draw them single-sided."""
    verts, tris = [], []
    for low, src, mats in lows:
        base = len(verts) // 3
        for v in low.data.vertices:
            verts += [round(c, 2) for c in to_game(v.co)]
        if src is None:                                  # a generated mesh: `mats` = its faces' colours
            for p in low.data.polygons:
                a, b, c = p.vertices
                tris += [base + a, base + c, base + b, colour_of(mats[p.index], p.normal if shade else None)]
            continue
        tree = BVHTree.FromObject(src, bpy.context.evaluated_depsgraph_get())
        for p in low.data.polygons:
            idx, nrm = None, None
            for back in (0.25, 0.08):
                hit = tree.ray_cast(p.center + p.normal * back, -p.normal, back * 2)
                if hit[2] is not None: idx, nrm = hit[2], hit[1]; break
            if idx is None:
                hit = tree.find_nearest(p.center)
                idx, nrm = hit[2], hit[1]
            rgb = mtl.get(mats[idx], 0x808080) if idx is not None else 0x808080
            # shaded by the full-detail surface's normal (turned outwards like the triangle): the decimated triangles of a flat panel
            # all lean a little differently, and shading each by its own normal speckled the panel with tones
            if nrm is None: nrm = p.normal
            elif nrm.dot(p.normal) < 0: nrm = -nrm
            a, b, c = p.vertices
            tris += [base + a, base + c, base + b, colour_of(rgb, nrm if shade else None)]
    return {'verts': verts, 'tris': tris}

TRACK_C, RUBBER_C, SAND_C, HUB_C = 0x3a3a3a, 0x262626, mtl.get('_3', 0xd7c5a7), 0x8e8e8e

def loose_boxes(objs):
    """Bounding boxes [lo, hi] (world) of every loose piece of `objs`."""
    out = []
    for o in objs:
        me = o.data.copy(); me.transform(o.matrix_world)
        bm = bmesh.new(); bm.from_mesh(me)
        seen = set()
        for v0 in bm.verts:
            if v0 in seen: continue
            stack, pts = [v0], []
            seen.add(v0)
            while stack:
                v = stack.pop(); pts.append(v.co.copy())
                for e in v.link_edges:
                    w = e.other_vert(v)
                    if w not in seen: seen.add(w); stack.append(w)
            out.append(([min(q[i] for q in pts) for i in range(3)], [max(q[i] for q in pts) for i in range(3)]))
        bm.free()
    return out

def measure_gear():
    """Per side (0 = low x, 1 = high x): the track links' centre line (y, z) in order round the loop and its x span, and the wheels
    [(y, z, r, x0, x1, kind)] (kind: 'sprocket' at the front, 'idler' at the back, 'road')."""
    sides = []
    boxes = loose_boxes(gear['wheels'])
    for side in (0, 1):
        on = (lambda lo, hi: (lo[0] + hi[0]) / 2 < 1.2) if side == 0 else (lambda lo, hi: (lo[0] + hi[0]) / 2 >= 1.2)
        links = [(lo, hi) for lo, hi in gear['links'] if on(lo, hi)]
        pts = [((lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2) for lo, hi in links]
        cy, cz = sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
        pts.sort(key=lambda p: math.atan2(p[1] - cz, p[0] - cy))
        x0, x1 = min(lo[0] for lo, hi in links), max(hi[0] for lo, hi in links)
        # wheel discs: round pieces (as tall as long), at least 0.3 m across; the pieces of one wheel are merged by their centre
        discs = []
        for lo, hi in boxes:
            if not on(lo, hi): continue
            dy, dz = hi[1] - lo[1], hi[2] - lo[2]
            if dy < 0.3 or abs(dy - dz) > 0.12: continue
            c = ((lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2)
            for d in discs:
                if math.hypot(d['y'] - c[0], d['z'] - c[1]) < 0.12:
                    d['r'] = max(d['r'], max(dy, dz) / 2); d['x0'] = min(d['x0'], lo[0]); d['x1'] = max(d['x1'], hi[0]); break
            else:
                discs.append({'y': c[0], 'z': c[1], 'r': max(dy, dz) / 2, 'x0': lo[0], 'x1': hi[0]})
        discs.sort(key=lambda d: d['y'])
        for d in discs: d['kind'] = 'road'
        if discs: discs[0]['kind'] = 'sprocket'; discs[-1]['kind'] = 'idler'
        sides.append({'loop': pts, 'x0': x0, 'x1': x1, 'discs': discs, 'outer': x0 if side == 0 else x1})
        print('side', side, 'links', len(pts), 'x', round(x0, 2), round(x1, 2), 'wheels', [(d['kind'][0], round(d['y'], 2), round(d['z'], 2), round(d['r'], 2)) for d in discs])
    return sides

def running_gear(sides, seg, wseg):
    """The running gear as a generated mesh (Blender space) and its faces' colours: per side a track band through the links' centre
    line (resampled to `seg` points round the loop; outer and inner surface, both edges) and a disc for each wheel (`wseg`-gon: a
    rubber rim band, a face on the outer side, a hub; the sprocket has teeth)."""
    bm = bmesh.new()
    lpal = []                                             # the colours, by material index (kept through triangulation)
    def face(vs, col, out):
        """A face with its normal turned towards `out` (a direction)."""
        f = bm.faces.new(vs)
        f.normal_update()
        if f.normal.dot(out) < 0:
            f.normal_flip()
        if col not in lpal: lpal.append(col)
        f.material_index = lpal.index(col)
    for sd in sides:
        o = -1 if sd['outer'] == sd['x0'] else 1           # +x or -x is outwards on this side
        # the loop, resampled evenly by length
        pts = sd['loop'] + sd['loop'][:1]
        L = [0]
        for a, b in zip(pts, pts[1:]): L.append(L[-1] + math.dist(a, b))
        rs = []
        for i in range(seg):
            t = L[-1] * i / seg
            k = next(j for j in range(1, len(L)) if L[j] >= t)
            u = (t - L[k - 1]) / ((L[k] - L[k - 1]) or 1)
            rs.append((pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * u, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * u))
        cy = sum(p[0] for p in rs) / seg; cz = sum(p[1] for p in rs) / seg
        half = 0.055                                          # half the band's thickness
        outer, inner = [], []
        for i, (y, z) in enumerate(rs):
            a, b = rs[i - 1], rs[(i + 1) % seg]
            ty, tz = b[0] - a[0], b[1] - a[1]
            n = math.hypot(ty, tz) or 1
            ny, nz = tz / n, -ty / n                          # across the band; turned away from the loop's middle
            if ny * (y - cy) + nz * (z - cz) < 0: ny, nz = -ny, -nz
            outer.append([bm.verts.new((x, y + ny * half, z + nz * half)) for x in (sd['x0'], sd['x1'])])
            inner.append([bm.verts.new((x, y - ny * half, z - nz * half)) for x in (sd['x0'], sd['x1'])])
        for i in range(seg):
            j = (i + 1) % seg
            my, mz = (rs[i][0] + rs[j][0]) / 2 - cy, (rs[i][1] + rs[j][1]) / 2 - cz
            away = mathutils.Vector((0, my, mz))
            face([outer[i][0], outer[i][1], outer[j][1], outer[j][0]], TRACK_C, away)
            # (no inner surface: it faces into the wheels and the hull, never seen; Papervision draws every triangle it is given)
            face([outer[i][0], outer[j][0], inner[j][0], inner[i][0]], TRACK_C, mathutils.Vector((-1, 0, 0)))
            face([outer[i][1], outer[j][1], inner[j][1], inner[i][1]], TRACK_C, mathutils.Vector((1, 0, 0)))
        # the wheels, inside the band; the outer face a little in from the band's outer edge
        for d in sd['discs']:
            r = d['r'] * (0.97 if d['kind'] == 'road' else 1.0)
            xo = d['x1'] if o > 0 else d['x0']
            xi = d['x0'] if o > 0 else d['x1']
            n = wseg + (wseg if d['kind'] == 'sprocket' else 0)
            def ring(x, rad, teeth=False):
                return [bm.verts.new((x, d['y'] + math.cos(2 * math.pi * i / n) * rad * (0.86 if teeth and i % 2 else 1),
                                      d['z'] + math.sin(2 * math.pi * i / n) * rad * (0.86 if teeth and i % 2 else 1))) for i in range(n)]
            ro, ri = ring(xo, r, d['kind'] == 'sprocket'), ring(xi, r, d['kind'] == 'sprocket')
            for i in range(n):
                j = (i + 1) % n
                a = 2 * math.pi * (i + 0.5) / n
                face([ro[i], ro[j], ri[j], ri[i]], RUBBER_C if d['kind'] == 'road' else TRACK_C, mathutils.Vector((0, math.cos(a), math.sin(a))))
            # outer face: a sand ring round a grey hub cap standing a little out of it
            hub = ring(xo + o * 0.03, r * 0.38)
            hc = bm.verts.new((xo + o * 0.04, d['y'], d['z']))
            for i in range(n):
                j = (i + 1) % n
                face([ro[i], ro[j], hub[j], hub[i]], SAND_C if d['kind'] != 'sprocket' else HUB_C, mathutils.Vector((o, 0, 0)))
                face([hub[i], hub[j], hc], HUB_C, mathutils.Vector((o, 0, 0)))
    bmesh.ops.triangulate(bm, faces=bm.faces)
    cols = [lpal[f.material_index] for f in bm.faces]
    me = bpy.data.meshes.new('gear'); bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new('gear', me); bpy.context.collection.objects.link(ob)
    return ob, cols

GEAR_SIDES = measure_gear()
GEAR_DETAIL = [(40, 10), (24, 8), (12, 6)]             # per level of detail: track points round the loop, wheel polygon sides

parts = {k: joined(v, k) for k, v in groups.items()}
V, _ = joined([o for v in groups.values() for o in v], 'vehicle')
M, mmats = joined(missile, 'missile')

# the vehicle's frame: middle of its bounding box, ground = lowest point
co = [v.co for v in V.data.vertices]
# (with the track links, which are not in V: they are drawn by running_gear)
vx0, vx1 = min(min(c.x for c in co), min(lo[0] for lo, hi in gear['links'])), max(max(c.x for c in co), max(hi[0] for lo, hi in gear['links']))
vy0, vy1 = min(min(c.y for c in co), min(lo[1] for lo, hi in gear['links'])), max(max(c.y for c in co), max(hi[1] for lo, hi in gear['links']))
vz0 = min(min(c.z for c in co), min(lo[2] for lo, hi in gear['links']))
cx, cy = (vx0 + vx1) / 2, (vy0 + vy1) / 2
# Blender -> game: (x, y, z) -> (-x, z, y): up is +y, the front (Blender -y) is -z, and it is a rotation (no mirroring)
veh_game = lambda c: ((-(c.x - cx)) * K, (c.z - vz0) * K, (c.y - cy) * K)

# the missile's frame: its axis (it lies along y), the middle of its length
mco = [v.co for v in M.data.vertices]
my0, my1 = min(c.y for c in mco), max(c.y for c in mco)
ax = (min(c.x for c in mco) + max(c.x for c in mco)) / 2
az = (min(c.z for c in mco) + max(c.z for c in mco)) / 2
my = (my0 + my1) / 2
mis_game = lambda c: ((-(c.x - ax)) * K, (c.z - az) * K, (c.y - my) * K)

# the launch tube's front end: the front-most vertex of the vehicle within the tube's radius of the missile's axis, ahead of the missile
front = my0
for c in co:
    if c.y < front and math.hypot(c.x - ax, c.z - az) < 0.11 and c.y > my0 - 1.2:
        front = c.y
muzzle = veh_game(mathutils.Vector((ax, front, az)))
# the flight motor's two side nozzles (the side bulges half-way along the missile, see the model): 0.57 m behind the nose, 0.06 m off the axis
nozzle = mis_game(mathutils.Vector((ax - 0.06, my0 + 0.57, az)))

lods = []
for i, budget in enumerate(LODS):
    lod = [(low_poly(src, VOXELS[min(i, len(VOXELS) - 1)][k], budget[k]), src, mats) for k, (src, mats) in parts.items()]
    gob, gcols = running_gear(GEAR_SIDES, *GEAR_DETAIL[min(i, len(GEAR_DETAIL) - 1)])
    lods.append(lod + [(gob, None, gcols)])
ML = low_poly(M, VOXEL_MISSILE, MTRIS)
data = {
    'lods': [export(l, veh_game) for l in lods],
    'missile': export([(ML, M, mmats)], mis_game),
    'pal': pal,
    'muzzle': [round(v, 1) for v in muzzle],
    'nozzles': [round(v, 1) for v in nozzle],
    'size': {'len': round((vy1 - vy0) * K), 'wid': round((vx1 - vx0) * K), 'h': round((max(c.z for c in co) - vz0) * K)},
    'missileLen': round((my1 - my0) * K, 1),
}
for i, l in enumerate(data['lods']):
    print('vehicle lod', i, 'tris', len(l['tris']) // 4)
print('missile tris', len(data['missile']['tris']) // 4)
print('muzzle', data['muzzle'], 'nozzle', data['nozzles'], 'size', data['size'], 'missileLen', data['missileLen'], 'pal', [hex(c) for c in pal])
json.dump(data, open(OUT, 'w'), separators=(',', ':'))

if PREVIEW:
    # the result as the game would draw it: flat colours, from a few sides
    for o in list(bpy.context.scene.objects): bpy.data.objects.remove(o)
    def build(d, name, dx):
        v = d['verts']
        me = bpy.data.meshes.new(name)
        # game -> Blender for viewing: (x, y, z) -> (-x, z, y)
        me.from_pydata([(-v[i] / K + dx, v[i + 2] / K, v[i + 1] / K) for i in range(0, len(v), 3)], [],
                       [(d['tris'][i], d['tris'][i + 2], d['tris'][i + 1]) for i in range(0, len(d['tris']), 4)])   # (back to Blender's winding)
        for i, rgb in enumerate(pal):
            m = bpy.data.materials.new(f'{name}{i}')
            m.diffuse_color = (((rgb >> 16) & 255) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 1)
            me.materials.append(m)
        for j, p in enumerate(me.polygons): p.material_index = d['tris'][j * 4 + 3]
        ob = bpy.data.objects.new(name, me); bpy.context.collection.objects.link(ob)
    for i, l in enumerate(data['lods']):
        build(l, 'lod%d' % i, -3.5 * i)
    build(data['missile'], 'mis', 3.5)
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_WORKBENCH'
    # unlit, back faces culled: as the game draws it (the light is in the colours)
    sc.display.shading.light = 'FLAT'; sc.display.shading.color_type = 'MATERIAL'; sc.display.shading.show_backface_culling = True
    sc.render.resolution_x = 900; sc.render.resolution_y = 600
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
    cam.data.type = 'ORTHO'; cam.data.ortho_scale = 6.5
    views = [('game', (0.25, -1, 0.35), (0, 0, 1.0), 6.0), ('game2', (-1, -0.5, 0.25), (0, 0, 1.0), 6.0), ('side', (1, 0, 0), (1.2, 0, 1.2), 6.5), ('front', (0, -1, 0), (1.2, 0, 1.2), 6.5), ('persp', (1, -1, 0.6), (1.2, 0, 1.2), 6.5),
             ('persp2', (-1, 1, 0.5), (1.2, 0, 1.2), 6.5), ('roof', (1, -0.8, 0.5), (0, 0.2, 2.1), 2.6)]
    for name, d, ctr, ortho in views:
        d = mathutils.Vector(d).normalized()
        cam.data.ortho_scale = ortho
        cam.location = mathutils.Vector(ctr) + d * 20
        cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
        sc.render.filepath = f'{PREVIEW}_{name}.png'
        bpy.ops.render.render(write_still=True)
