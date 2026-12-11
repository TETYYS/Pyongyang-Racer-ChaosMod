# Reduces the low-poly Flakpanzer Gepard model (a glTF, 136 parts, 20,660 triangles, tiny painted texture atlases) to a few
# hundred / thousand flat-coloured triangles for the "Flying american junk" effect (chaos/effects/spaag-model.js). Run:
#   blender -b --python tools/spaag/bake.py -- <model.gltf> <tris>[/<tris>...] chaos/assets/spaag.json [preview-prefix]
#   (triangle budgets of each level of detail, near to far; the asset was made with 5500/2000)
#
# Method (as tools/m150/bake.py): the parts are joined, voxel-remeshed (they overlap and are open, so plain decimation falls apart) and
# Collapse-decimated. Each low triangle takes the colour of the painted texture where the full-detail surface is nearest to it (the
# atlases are mostly dark olive with black rubber and a few yellow / blue marks), shaded by a fixed light baked into the colours (the game
# draws props unlit). The gun barrels (thin, along +y) and the radar dish are kept by a finer remesh of the turret group.
#
# Output JSON (game model space: x sideways, y up, front towards -z, `K` units per metre; origin on the ground under the middle of the hull):
#   lods: [{ verts, tris }, ...]   tris = [a, b, c, colour, ...] wound clockwise seen from outside (Papervision's front faces), colour indexes `pal`
#   pal
#   muzzle   [x, y, z]   the front end of the right gun barrel (the left one is at -x), vehicle space
#   door     [x, y, z]   where the crew climbs in: on the hull's right side next to the turret ring
#   hatch    [x, y, z]   the turret hatch, on the roof
#   size     { len, wid, h }
import bpy, bmesh, sys, json, math
import mathutils
import numpy as np
from mathutils.bvhtree import BVHTree

args = sys.argv[sys.argv.index('--') + 1:]
GLTF, BUDGET, OUT = args[0], [int(v) for v in args[1].split('/')], args[2]
PREVIEW = args[3] if len(args) > 3 else None
K = 65.0                          # game units per metre: the hull (8.2 m) comes out ~530 long next to the player's 300-long car
VOXELS = [0.028, 0.06]            # remesh voxel sizes (metres) per level of detail
LIGHT = mathutils.Vector((0.4, -0.6, 0.9)).normalized()   # Blender space (x sideways, z up); from above, a little to the side
AMBIENT, DIFFUSE, SHADE_STEP = 0.5, 0.6, 0.05

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLTF)
obs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
print('parts', len(obs))

# -- the full-detail model in one object (world space), triangulated, with its textures' pixels ---------------------------------
def image_of(mat):
    if mat and mat.node_tree:
        for n in mat.node_tree.nodes:
            if n.type == 'TEX_IMAGE' and n.image:
                return n.image
    return None

images = {}
def pixels(img):
    if img.name not in images:
        w, h = img.size
        a = np.empty(w * h * 4, dtype=np.float32); img.pixels.foreach_get(a)
        images[img.name] = (a.reshape(h, w, 4), w, h)
    return images[img.name]

bm = bmesh.new()
face_img = []
uv_lay = bm.loops.layers.uv.new('uv')
for o in obs:
    me = o.data.copy(); me.transform(o.matrix_world)
    tmp = bmesh.new(); tmp.from_mesh(me)
    bmesh.ops.triangulate(tmp, faces=tmp.faces)
    src_uv = tmp.loops.layers.uv.active
    imgs = [image_of(m) for m in o.data.materials] or [None]
    vs = {}
    for f in tmp.faces:
        try:
            nv = [vs.setdefault(v.index, bm.verts.new(v.co)) for v in f.verts]
            nf = bm.faces.new(nv)
        except ValueError:
            continue
        for l, sl in zip(nf.loops, f.loops):
            l[uv_lay].uv = sl[src_uv].uv if src_uv else (0, 0)
        face_img.append(imgs[min(f.material_index, len(imgs) - 1)])
    tmp.free()
me = bpy.data.meshes.new('full'); bm.to_mesh(me); bm.free()
FULL = bpy.data.objects.new('full', me); bpy.context.collection.objects.link(FULL)
print('full tris', len(me.polygons))

co = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get('co', co); co = co.reshape(-1, 3)
# the hull plate (the widest long part) gives the frame: x / y middle; ground = lowest point (the tracks)
lo, hi = co.min(axis=0), co.max(axis=0)
cx, cy, gz = -0.53, 1.0, float(lo[2])
print('bounds', lo, hi)

def low_poly(voxel, target):
    ob = bpy.data.objects.new('low', FULL.data.copy()); bpy.context.collection.objects.link(ob)
    bpy.context.view_layer.objects.active = ob
    for x in bpy.context.view_layer.objects: x.select_set(False)
    ob.select_set(True)
    r = ob.modifiers.new('r', 'REMESH'); r.mode = 'VOXEL'; r.voxel_size = voxel; r.adaptivity = 0
    bpy.ops.object.modifier_apply(modifier='r')
    bm2 = bmesh.new(); bm2.from_mesh(ob.data); bmesh.ops.triangulate(bm2, faces=bm2.faces); bm2.to_mesh(ob.data); bm2.free()
    n = len(ob.data.polygons)
    d = ob.modifiers.new('d', 'DECIMATE'); d.decimate_type = 'COLLAPSE'; d.ratio = min(1.0, target / n)
    bpy.ops.object.modifier_apply(modifier='d')
    bm2 = bmesh.new(); bm2.from_mesh(ob.data); bmesh.ops.triangulate(bm2, faces=bm2.faces); bm2.to_mesh(ob.data); bm2.free()
    print('remesh', voxel, n, '->', len(ob.data.polygons))
    return ob

pal, pal_idx = [], {}
def colour_of(rgb, normal):
    k = AMBIENT + DIFFUSE * max(0.0, normal.dot(LIGHT))
    k = round(min(1.1, k) / SHADE_STEP) * SHADE_STEP
    rgb = tuple(min(255, round(c * 255 * k / 12) * 12) for c in rgb)   # (steps of 12: a short palette)
    c = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]
    if c not in pal_idx:
        pal_idx[c] = len(pal); pal.append(c)
    return pal_idx[c]

def srgb(v):   # the PNGs' values are read as linear by Blender; back to the file's sRGB numbers
    return 1.055 * (v ** (1 / 2.4)) - 0.055 if v > 0.0031308 else 12.92 * v

tree = BVHTree.FromObject(FULL, bpy.context.evaluated_depsgraph_get())
fpoly = FULL.data.polygons
def sample(p):
    loc, nrm, idx, dist = tree.find_nearest(p)
    if idx is None: return (0.25, 0.3, 0.25), mathutils.Vector((0, 0, 1))
    poly = fpoly[idx]
    img = face_img[idx]
    a, b, c = [FULL.data.vertices[v].co for v in poly.vertices]
    # barycentric of loc in the original triangle -> uv
    v0, v1, v2 = b - a, c - a, loc - a
    d00, d01, d11, d20, d21 = v0.dot(v0), v0.dot(v1), v1.dot(v1), v2.dot(v0), v2.dot(v1)
    den = d00 * d11 - d01 * d01 or 1e-12
    wb = (d11 * d20 - d01 * d21) / den; wc = (d00 * d21 - d01 * d20) / den; wa = 1 - wb - wc
    uvs = [FULL.data.uv_layers['uv'].data[li].uv for li in poly.loop_indices]
    u = uvs[0][0] * wa + uvs[1][0] * wb + uvs[2][0] * wc
    v = uvs[0][1] * wa + uvs[1][1] * wb + uvs[2][1] * wc
    if img is None: return (0.25, 0.3, 0.25), nrm
    px, w, h = pixels(img)
    x = min(w - 1, max(0, int(u * w))); y = min(h - 1, max(0, int(v * h)))
    r, g, bl, al = px[y, x]
    return (srgb(float(r)), srgb(float(g)), srgb(float(bl))), nrm

def export(ob):
    verts, tris = [], []
    for v in ob.data.vertices:
        c = v.co
        # Blender (x sideways, y forward, z up) -> game (x, up, -forward): a rotation, no mirroring
        verts += [round((c.x - cx) * K, 2), round((c.z - gz) * K, 2), round(-(c.y - cy) * K, 2)]
    for p in ob.data.polygons:
        rgb, nrm = sample(p.center)
        if nrm.dot(p.normal) < 0: nrm = -nrm
        a, b, c = p.vertices
        tris += [a, c, b, colour_of(rgb, nrm)]       # clockwise seen from outside
    return {'verts': verts, 'tris': tris}

lods = []
for i, t in enumerate(BUDGET):
    lods.append(export(low_poly(VOXELS[min(i, len(VOXELS) - 1)], t)))
    print('lod', i, 'tris', len(lods[-1]['tris']) // 4)

# front end of the right barrel: the model's highest-y vertices at x > cx (barrels are the cylinders reaching y = 5.05)
front = max(co[:, 1])
right = [c for c in co if c[1] > front - 0.05 and c[0] > cx]
mx = float(np.mean([c[0] for c in right])); mz = float(np.mean([c[2] for c in right]))
muzzle = [round(float((mx - cx) * K), 1), round(float((mz - gz) * K), 1), round(float(-(front - cy) * K), 1)]
data = {
    'lods': lods, 'pal': pal, 'muzzle': muzzle,
    'size': {'len': round((hi[1] - lo[1]) * K), 'wid': round((hi[0] - lo[0]) * K), 'h': round((hi[2] - gz) * K)},
}
print('muzzle', muzzle, 'size', data['size'], 'pal', [hex(c) for c in pal])
json.dump(data, open(OUT, 'w'), separators=(',', ':'))

if PREVIEW:
    for o in list(bpy.context.scene.objects): bpy.data.objects.remove(o)
    for i, d in enumerate(lods):
        v = d['verts']
        me = bpy.data.meshes.new('lod%d' % i)
        me.from_pydata([(v[j] / K + (-6.0 * i), -v[j + 2] / K, v[j + 1] / K) for j in range(0, len(v), 3)], [],
                       [(d['tris'][j], d['tris'][j + 2], d['tris'][j + 1]) for j in range(0, len(d['tris']), 4)])
        for k, rgb in enumerate(pal):
            m = bpy.data.materials.new('m%d_%d' % (i, k))
            m.diffuse_color = (((rgb >> 16) & 255) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 1)
            me.materials.append(m)
        for j, p in enumerate(me.polygons): p.material_index = d['tris'][j * 4 + 3]
        ob = bpy.data.objects.new('lod%d' % i, me); bpy.context.collection.objects.link(ob)
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_WORKBENCH'
    sc.display.shading.light = 'FLAT'; sc.display.shading.color_type = 'MATERIAL'; sc.display.shading.show_backface_culling = True
    sc.render.resolution_x = 1000; sc.render.resolution_y = 600
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
    cam.data.type = 'ORTHO'
    views = [('game', (0.5, -1, 0.5), (-3, 0, 2.0), 14.0), ('side', (1, 0, 0.1), (-3, 0, 2.0), 14.0), ('top', (0, -0.1, 1), (-3, 0, 2.0), 14.0), ('rear', (-0.6, 1, 0.5), (-3, 0, 2.0), 14.0)]
    for name, d, ctr, ortho in views:
        d = mathutils.Vector(d).normalized()
        cam.data.ortho_scale = ortho
        cam.location = mathutils.Vector(ctr) + d * 30
        cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
        sc.render.filepath = f'{PREVIEW}_{name}.png'
        bpy.ops.render.render(write_still=True)
